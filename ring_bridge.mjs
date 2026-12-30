import fs from "fs";
import http from "http";
import dgram from "dgram";
import { RingApi } from "./node_modules/ring-client-api/lib/index.js";

const HTTP_PORT = 5058;
const DISCOVER_PORT = 5059;
const MAX_REQUEST_BYTES = 16 * 1024;
const SECRETS_PATH = "/home/pi/ring-bridge/ring_secrets.json";
const CONFIG_PATH = "/home/pi/ring-bridge/ring_config.json";

function readJsonBody(req, res, callback) {
  let body = "";
  let rejected = false;
  req.on("data", (chunk) => {
    if (rejected) return;
    body += chunk;
    if (Buffer.byteLength(body, "utf8") > MAX_REQUEST_BYTES) {
      rejected = true;
      res.writeHead(413);
      res.end(JSON.stringify({ ok: false, error: "Request body too large" }));
    }
  });
  req.on("error", () => {
    if (rejected || res.writableEnded) return;
    rejected = true;
    res.writeHead(400);
    res.end(JSON.stringify({ ok: false, error: "Request failed" }));
  });
  req.on("end", () => {
    if (rejected) return;
    let parsed;
    try {
      parsed = JSON.parse(body || "{}");
    } catch (err) {
      res.writeHead(400);
      res.end(JSON.stringify({ ok: false, error: "Invalid JSON" }));
      return;
    }
    callback(parsed);
  });
}

function loadFilterConfig() {
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
    }
  } catch (e) {
    console.error("Invalid ring_config.json, ignoring filter:", e.message);
  }
  return {};
}

function isDiscoverable(item, cfg) {
  if (!item) return false;
  if (item.kind === "panel") return true;
  if (Array.isArray(cfg.includeKinds) && cfg.includeKinds.length > 0) {
    if (!cfg.includeKinds.includes(item.kind)) return false;
  }
  const nameLower = (item.name || "").toLowerCase();
  if (Array.isArray(cfg.excludeNames) && cfg.excludeNames.length > 0) {
    for (const ex of cfg.excludeNames) {
      if (ex && nameLower.includes(String(ex).toLowerCase())) return false;
    }
  }
  if (Array.isArray(cfg.includeNames) && cfg.includeNames.length > 0) {
    let matched = false;
    for (const inc of cfg.includeNames) {
      if (inc && nameLower.includes(String(inc).toLowerCase())) {
        matched = true;
        break;
      }
    }
    if (!matched) return false;
  }
  return true;
}

const state = {
  ready: false,
  locationName: "",
  devices: new Map(),
  cameras: new Map(),
  panelZid: null,
  location: null,
  pendingMode: null,
  pendingUntil: 0,
};

function mapCamera(cam, overrideData = null, motionActive = null) {
  const data = overrideData || cam.data || {};
  const zid = String(cam.id);
  const isDoorbell = Boolean(cam.isDoorbot) || /doorbell|doorbot/i.test(`${cam.model || ""} ${cam.deviceType || ""}`);
  const kind = cam.hasLight ? "spotlight" : (isDoorbell ? "doorbell" : "camera");
  const prev = state.cameras.get(zid);
  const motion = motionActive !== null
    ? (motionActive ? "active" : "inactive")
    : (prev ? prev.motion : "inactive");
  const light = data.led_status === "on" ? "on" : "off";
  const sirenRem = data.siren_status && typeof data.siren_status.seconds_remaining === "number"
    ? data.siren_status.seconds_remaining
    : 0;
  const siren = sirenRem > 0 ? "siren" : "off";
  const battery = typeof cam.batteryLevel === "number" ? cam.batteryLevel : null;
  const person = prev ? prev.person : "clear";
  const pkg = prev ? prev.pkg : "clear";
  const doorbellCount = prev ? prev.doorbellCount : 0;
  return {
    zid,
    name: cam.name || (cam.hasLight ? "Ring Spotlight" : "Ring Camera"),
    kind,
    hasLight: Boolean(cam.hasLight),
    hasSiren: Boolean(cam.hasSiren),
    isDoorbot: Boolean(cam.isDoorbot),
    online: true,
    light,
    motion,
    person,
    pkg,
    doorbellCount,
    siren,
    battery,
  };
}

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
      const cfg = loadFilterConfig();
      if (!isDiscoverable(mapped, cfg)) return;
      const updated = mapDevice(d, newData);
      if (updated) {
        state.devices.set(d.zid, updated);
        if (updated.kind === "contact" || updated.kind === "motion") {
          console.log(`[Event] ${updated.name}: ${updated.contact || updated.motion}`);
        }
      }
    });
  }
  const cameras = hubLoc.cameras || [];
  for (const cam of cameras) {
    const mapped = mapCamera(cam);
    state.cameras.set(mapped.zid, mapped);
    cam.onData.subscribe((newData) => {
      const updated = mapCamera(cam, newData);
      state.cameras.set(updated.zid, updated);
    });
    if (cam.onMotionDetected) {
      cam.onMotionDetected.subscribe((active) => {
        const updated = mapCamera(cam, null, Boolean(active));
        state.cameras.set(updated.zid, updated);
        console.log(`[Motion] ${updated.name}: ${updated.motion}`);
      });
    }
    if (cam.onActiveNotifications) {
      cam.onActiveNotifications.subscribe((notes) => {
        const hasPerson = (notes || []).some((n) => {
          const ding = n?.data?.event?.ding || {};
          const dt = String(ding.detection_type || ding.subtype || "").toLowerCase();
          return dt === "human" || dt === "person";
        });
        const hasPackage = (notes || []).some((n) => {
          const ev = n?.data?.event || {};
          const ding = ev.ding || {};
          const cv = ev.cv_properties || ding.cv_properties || {};
          const fields = [
            ding.detection_type,
            ding.subtype,
            cv.detection_type,
            ...(Array.isArray(cv.detection_types) ? cv.detection_types.map((x) => typeof x === "string" ? x : x?.type || x?.name || "") : [])
          ].map((v) => String(v || "").toLowerCase());
          return fields.some((f) => f === "package" || f === "package_delivery" || f.includes("package"));
        });
        const cur = state.cameras.get(mapped.zid);
        if (cur) {
          const nextPerson = hasPerson ? "detected" : "clear";
          const nextPkg = hasPackage ? "detected" : "clear";
          if (cur.person !== nextPerson || cur.pkg !== nextPkg) {
            state.cameras.set(mapped.zid, { ...cur, person: nextPerson, pkg: nextPkg });
            if (cur.person !== nextPerson) console.log(`[Person] ${cur.name}: ${nextPerson}`);
            if (cur.pkg !== nextPkg) console.log(`[Package] ${cur.name}: ${nextPkg}`);
          }
        }
      });
    }
    if (cam.onDoorbellPressed) {
      cam.onDoorbellPressed.subscribe(() => {
        const cur = state.cameras.get(mapped.zid);
        if (cur) {
          state.cameras.set(mapped.zid, { ...cur, doorbellCount: (cur.doorbellCount || 0) + 1 });
          console.log(`[Doorbell] ${cur.name}: pressed`);
        }
      });
    }
  }
  state.ready = true;
  console.log(`Ring Bridge ready (${state.locationName}): ${state.devices.size} alarm devices, ${state.cameras.size} cameras`);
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
    const cfg = loadFilterConfig();
    const includeAll = req.url.includes("all=1");
    const allItems = [
      ...Array.from(state.devices.values()),
      ...Array.from(state.cameras.values()),
    ];
    const list = allItems
      .map((d) => ({ ...d, discoverable: isDiscoverable(d, cfg) }))
      .filter((d) => includeAll || d.discoverable);
    res.writeHead(200);
    res.end(JSON.stringify({
      ready: state.ready,
      location: state.locationName,
      devices: list,
    }));
    return;
  }
  if (req.method === "POST" && req.url === "/api/light") {
    readJsonBody(req, res, async (parsed) => {
      try {
        const zid = String(parsed.zid || "");
        const on = String(parsed.state || "").toLowerCase() === "on";
        const cam = (state.location && state.location.cameras || []).find((c) => String(c.id) === zid);
        if (!cam) {
          res.writeHead(404);
          res.end(JSON.stringify({ ok: false, error: "Camera not found" }));
          return;
        }
        console.log(`Setting spotlight ${cam.name} -> ${on ? "ON" : "OFF"}`);
        await cam.setLight(on);
        const cur = state.cameras.get(zid);
        if (cur) state.cameras.set(zid, { ...cur, light: on ? "on" : "off" });
        res.writeHead(200);
        res.end(JSON.stringify({ ok: true, zid, light: on ? "on" : "off" }));
      } catch (err) {
        res.writeHead(500);
        res.end(JSON.stringify({ ok: false, error: String(err) }));
      }
    });
    return;
  }
  if (req.method === "POST" && req.url === "/api/camera-siren") {
    readJsonBody(req, res, async (parsed) => {
      try {
        const zid = String(parsed.zid || "");
        const action = String(parsed.action || "").toLowerCase();
        const on = action === "on" || action === "siren" || action === "both";
        const cam = (state.location && state.location.cameras || []).find((c) => String(c.id) === zid);
        if (!cam) {
          res.writeHead(404);
          res.end(JSON.stringify({ ok: false, error: "Camera not found" }));
          return;
        }
        console.log(`Setting camera siren ${cam.name} -> ${on ? "ON" : "OFF"}`);
        await cam.setSiren(on);
        const cur = state.cameras.get(zid);
        if (cur) state.cameras.set(zid, { ...cur, siren: on ? "siren" : "off" });
        res.writeHead(200);
        res.end(JSON.stringify({ ok: true, zid, siren: on ? "siren" : "off" }));
      } catch (err) {
        res.writeHead(500);
        res.end(JSON.stringify({ ok: false, error: String(err) }));
      }
    });
    return;
  }
  if (req.method === "POST" && req.url === "/api/siren") {
    readJsonBody(req, res, async (parsed) => {
      try {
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
  if (req.method === "POST" && req.url === "/api/mode") {
    readJsonBody(req, res, async (parsed) => {
      try {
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
