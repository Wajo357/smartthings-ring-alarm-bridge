import fs from "fs";
import http from "http";
import dgram from "dgram";
import { RingApi } from "./node_modules/ring-client-api/lib/index.js";

const HTTP_PORT = 5058;
const DISCOVER_PORT = 5059;
const SECRETS_PATH = "/home/pi/ring-bridge/ring_secrets.json";

const state = {
  ready: false,
  locationName: "",
  devices: new Map(),
  panelZid: null,
  location: null,
  pendingMode: null,
  pendingUntil: 0,
};

function loadSecrets() {
  return JSON.parse(fs.readFileSync(SECRETS_PATH, "utf8"));
}

function saveSecrets(newRefreshToken) {
  fs.writeFileSync(SECRETS_PATH, JSON.stringify({ refreshToken: newRefreshToken }, null, 2), { mode: 0o600 });
}

function mapDevice(d, overrideData = null) {
  const data = overrideData || d.data || {};
  const zid = d.zid;
  const type = d.deviceType || "";
  const battery = typeof data.batteryLevel === "number" ? data.batteryLevel : null;
  const online = data.commStatus !== "error";

  if (type === "security-panel") {
    state.panelZid = zid;
    const modeMap = { none: "disarmed", some: "armedHome", all: "armedAway" };
    let mode = modeMap[data.mode] || "disarmed";
    if (state.pendingMode && Date.now() < state.pendingUntil && mode === "disarmed") {
      mode = state.pendingMode;
    } else if (mode !== "disarmed") {
      state.pendingMode = null;
    }
    const alarmState = data.alarmInfo?.state || "none";
    const siren = alarmState !== "none" && alarmState !== "entry-delay" ? "siren" : "off";
    return {
      zid,
      name: d.name || "Ring Alarm",
      kind: "panel",
      online,
      mode,
      rawMode: data.mode || "none",
      alarmState,
      siren,
      battery,
    };
  }
  if (type === "sensor.contact") {
    return {
      zid,
      name: d.name || "Ring Contact Sensor",
      kind: "contact",
      online,
      contact: data.faulted ? "open" : "closed",
      needsBypass: Boolean(data.faulted || (data.commStatus && data.commStatus !== "ok") || (data.tamperStatus && data.tamperStatus !== "ok")),
      battery,
    };
  }
  if (type === "sensor.motion") {
    return {
      zid,
      name: d.name || "Ring Motion Sensor",
      kind: "motion",
      online,
      motion: data.faulted ? "active" : "inactive",
      needsBypass: Boolean(data.faulted || (data.commStatus && data.commStatus !== "ok") || (data.tamperStatus && data.tamperStatus !== "ok")),
      battery,
    };
  }
  if (type === "alarm.smoke") {
    return {
      zid,
      name: d.name || "Ring Smoke Alarm",
      kind: "smoke",
      online,
      smoke: data.alarmStatus === "active" || data.faulted ? "detected" : "clear",
      battery,
    };
  }
  if (type === "alarm.co") {
    return {
      zid,
      name: d.name || "Ring CO Alarm",
      kind: "co",
      online,
      co: data.alarmStatus === "active" || data.faulted ? "detected" : "clear",
      battery,
    };
  }
  return null;
}

async function initRing() {
  const secrets = loadSecrets();
  const ringApi = new RingApi({ refreshToken: secrets.refreshToken });
  ringApi.onRefreshTokenUpdated.subscribe(({ newRefreshToken }) => saveSecrets(newRefreshToken));

  const locations = await ringApi.getLocations();
  const hubLoc = locations.find((l) => l.hasHubs) || locations[0];
  if (!hubLoc) throw new Error("No Ring location found");

  state.location = hubLoc;
  state.locationName = hubLoc.name;

  const devices = await hubLoc.getDevices();
  for (const d of devices) {
    const mapped = mapDevice(d);
    if (!mapped) continue;
    state.devices.set(d.zid, mapped);
    d.onData.subscribe((newData) => {
      const updated = mapDevice(d, newData);
      if (updated) {
        state.devices.set(d.zid, updated);
        if (updated.kind === "contact" || updated.kind === "motion") {
          console.log(`[Event] ${updated.name}: ${updated.contact || updated.motion}`);
        }
      }
    });
  }
  state.ready = true;
  console.log(`Ring Bridge ready (${state.locationName}): ${state.devices.size} exposed devices`);
}

const udp = dgram.createSocket("udp4");
udp.on("message", (msg, rinfo) => {
  if (msg.toString().includes("RING_RELAY_DISCOVER")) {
    const reply = Buffer.from("RING_RELAY_HERE");
    udp.send(reply, rinfo.port, rinfo.address);
  }
});
udp.bind(DISCOVER_PORT);

const server = http.createServer(async (req, res) => {
  res.setHeader("Content-Type", "application/json");
  if (req.method === "GET" && req.url.startsWith("/api/devices")) {
    res.writeHead(200);
    res.end(JSON.stringify({
      ready: state.ready,
      location: state.locationName,
      devices: Array.from(state.devices.values()),
    }));
    return;
  }
  if (req.method === "POST" && req.url.startsWith("/api/siren")) {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
      try {
        const parsed = JSON.parse(body || "{}");
        const action = String(parsed.action || "").toLowerCase();
        if (!state.location) throw new Error("Location not ready");
        if (action === "on" || action === "siren" || action === "both") {
          console.log("Triggering Ring Base Station Siren...");
          await state.location.soundSiren();
        } else {
          console.log("Silencing Ring Base Station Siren...");
          await state.location.silenceSiren();
        }
        res.writeHead(200);
        res.end(JSON.stringify({ ok: true, action }));
      } catch (err) {
        res.writeHead(500);
        res.end(JSON.stringify({ ok: false, error: String(err) }));
      }
    });
    return;
  }
  if (req.method === "POST" && req.url.startsWith("/api/mode")) {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
      try {
        const parsed = JSON.parse(body || "{}");
        const target = String(parsed.mode || "").toLowerCase();
        if (!state.location) throw new Error("Location not ready");
        const faultedZids = Array.from(state.devices.values())
          .filter((d) => d.needsBypass)
          .map((d) => d.zid);
        if (target === "disarmed" || target === "none") {
          state.pendingMode = null;
          await state.location.sendCommandToSecurityPanel("security-panel.switch-mode", { mode: "none", bypass: [] });
        } else if (target === "armedhome" || target === "home" || target === "some") {
          state.pendingMode = "armedHome";
          state.pendingUntil = Date.now() + 75000;
          await state.location.sendCommandToSecurityPanel("security-panel.switch-mode", { mode: "some", bypass: faultedZids });
        } else if (target === "armedaway" || target === "away" || target === "all") {
          const panel = state.devices.get(state.panelZid);
          if (panel && panel.rawMode && panel.rawMode !== "none" && panel.rawMode !== "all") {
            await state.location.sendCommandToSecurityPanel("security-panel.switch-mode", { mode: "none", bypass: [] });
            await new Promise((r) => setTimeout(r, 1500));
          }
          state.pendingMode = "armedAway";
          state.pendingUntil = Date.now() + 90000;
          console.log("Sending switch-mode=all (bypassing:", faultedZids, ")");
          await state.location.sendCommandToSecurityPanel("security-panel.switch-mode", { mode: "all", bypass: faultedZids });
        } else {
          res.writeHead(400);
          res.end(JSON.stringify({ ok: false, error: "Invalid mode" }));
          return;
        }
        res.writeHead(200);
        res.end(JSON.stringify({ ok: true, mode: target }));
      } catch (err) {
        res.writeHead(500);
        res.end(JSON.stringify({ ok: false, error: String(err) }));
      }
    });
    return;
  }
  res.writeHead(404);
  res.end(JSON.stringify({ error: "Not found" }));
});

server.listen(HTTP_PORT, "0.0.0.0", () => {
  console.log(`Ring HTTP API listening on :${HTTP_PORT}, UDP discovery on :${DISCOVER_PORT}`);
  initRing().catch((e) => {
    console.error("Ring init failed:", e);
    process.exit(1);
  });
});
