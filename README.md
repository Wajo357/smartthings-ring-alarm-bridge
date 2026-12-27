# Unofficial LAN Bridge for Ring Alarm & SmartThings

Community-built bridge running on a Raspberry Pi or always-on Linux machine (`ring_bridge.mjs`, HTTP `:5058` / UDP `:5059`) paired with a SmartThings Edge LAN driver (`edge-driver/`) for Ring Alarm Base Stations, Contact Sensors, Motion Detectors, Smoke Alarms, and CO Alarms.

> **Disclaimer:** This is an unofficial, independent project and is not affiliated with, endorsed by, or supported by Ring, Amazon, or Samsung SmartThings.

---

## Features
- **Alarm Panel Control & Status:** Switch between **Disarmed**, **Armed Home**, and **Armed Away** directly from the SmartThings app or SmartThings Routines.
- **Automatic Sensor Bypass:** Automatically bypasses open, faulted, or offline (`commStatus: error`) sensors when arming so SmartThings automations never fail silently.
- **Physical Siren Control:** Trigger (`Siren` / `Siren and strobe`) or silence (`Off`) the physical Ring Base Station siren from SmartThings.
- **Real-Time Sensors (<1s Push Updates):** Exposes Ring Door/Window Contact Sensors (`contactSensor`), Motion Detectors (`motionSensor`), Smoke Alarms (`smokeDetector`), and CO Alarms (`carbonMonoxideDetector`) with live `battery` percentage.
- **Automatic Online/Offline Sync:** Marks sensors as `Offline` in SmartThings whenever Ring reports a communication error, and restores `Online` automatically when they reconnect.
- **Selective Scan Filtering:** Choose which device categories or specific sensor names are created on scan via in-app toggles or an optional `ring_config.json` file.
- **Zero-Config LAN Discovery:** SmartThings Edge driver auto-discovers the Raspberry Pi bridge via UDP broadcast on port `5059` (with an optional static IP override in device settings).

---

## Prerequisites
1. **SmartThings Hub** (V2, V3, Aeotec Smart Home Hub, or Station) on the same local network as your Raspberry Pi.
2. **Ring Location Owner Account:** You **must** authenticate with the primary Ring Location Owner account. Ring's API restricts Alarm Base Station socket access for Shared Users.
3. **Raspberry Pi or Linux Host** running Node.js 18+ (the included `install.sh` script automatically installs a standalone Node 18 runtime on ARMv7 Raspberry Pi boards if needed).

---

## Quick Setup Guide

### Step 1: Install the SmartThings Edge Driver
1. Enroll your SmartThings Hub in the [**Wajo357 SmartThings Edge Drivers**](https://bestow-regional.api.smartthings.com/invite/o3jVLzv53R2V) channel and install **Unofficial LAN Bridge for Ring Alarm** onto your hub.
   *(Developers can also package and install `edge-driver/` directly using the SmartThings CLI.)*

### Step 2: Set Up the Raspberry Pi Bridge
Clone this repository on your Raspberry Pi and run the interactive installer:

```bash
git clone https://github.com/Wajo357/smartthings-ring-alarm-bridge.git ~/ring-bridge
cd ~/ring-bridge
./install.sh
```

During `./install.sh`:
1. Log in once with your **Ring Location Owner** email, password, and 2FA verification code.
2. Paste the printed `refreshToken` when prompted—it is saved locally to `ring_secrets.json` (`chmod 600`) and automatically rotated on every refresh.
3. The installer creates and enables `ring-bridge.service` so the bridge starts automatically on boot.

### Step 3: Discover Devices in SmartThings
1. Open the **SmartThings** mobile app.
2. Tap **`+` (top-right) → Add device → Scan for nearby devices**.
3. Within ~5 seconds, your **Alarm** panel and all enabled Ring Contact, Motion, Smoke, and CO sensors will appear automatically.

---

## Filtering Which Devices Are Added on Scan

By default, scanning adds the Ring Alarm Panel plus all connected Contact, Motion, Smoke, and CO sensors. You can limit which devices are created in two ways:

1. **In the SmartThings App (Category Toggles):**
   Open your **Alarm** device in SmartThings → tap **⋮ (top-right) → Settings**, and toggle off **Include Contact Sensors on Scan**, **Include Motion Sensors on Scan**, or **Include Smoke & CO Alarms on Scan**.
2. **Optional `ring_config.json` on the Raspberry Pi (Filter by Name or Type):**
   Copy `ring_config.example.json` to `ring_config.json` (`cp ring_config.example.json ring_config.json`) and customize `includeKinds`, `includeNames`, or `excludeNames` (all sensors remain tracked internally on the Pi for automatic arming bypass):
   ```json
   {
     "includeKinds": ["panel", "contact", "motion", "smoke", "co"],
     "includeNames": ["Front Door", "Back Door", "Garage Door"],
     "excludeNames": ["Living Room Back Left"]
   }
   ```

---

## Sample SmartThings Routines

### 1. Auto-Arm Away When Everyone Leaves
- **If:** Member location → *Everyone leaves*
- **Then:** **Alarm** → *Alarm Mode: Armed Away*

### 2. Sync SmartThings Location Mode With Ring Alarm
- **If:** **Alarm** → *Alarm Mode: Armed Home*
- **Then:** Location mode → *Night* (or *Home*)
*(Create matching routines for `Armed Away` → `Away` and `Disarmed` → `Home` so your Ring Keypad stays in sync with SmartThings.)*

### 3. Welcome Entryway Lights After Sunset
- **If:** **Front Door** (Ring Contact Sensor) → *Open* **AND** Time → *Sunset to Sunrise*
- **Then:** Turn on Entryway / Hallway Lights (and optionally turn off after 5 minutes).

### 4. Emergency Lighting & Siren on Smoke / CO / Intrusion
- **If:** **Smoke Alarm** → *Smoke detected* **OR** **CO Alarm** → *Carbon monoxide detected* **OR** **Alarm** → *Siren*
- **Then:** Turn on all indoor lights to 100% brightness and send a high-priority notification.

---

## Troubleshooting
- **Devices not found during Scan:** Verify the service is running with `sudo systemctl status ring-bridge.service` and confirm UDP port `5059` / TCP port `5058` are not blocked by a local firewall. If your SmartThings Hub and Pi are on different VLANs, open the **Alarm** device in SmartThings → **Settings (⋮)** and enter your Pi's IP address under **Ring Bridge IP Override**.
- **Setup hangs after `Location: ... (Has Hub: true)`:** Confirm you authenticated using the **Location Owner** Ring account rather than a Shared User account.
- **View live bridge logs:** `sudo journalctl -u ring-bridge.service -f`

---

## License

This project is licensed under the **MIT License** — see the [LICENSE](LICENSE) file for details. Provided "as is", without warranty of any kind.
