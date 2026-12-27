# Unofficial LAN Bridge for Ring Alarm & SmartThings

Community-built bridge running on a Raspberry Pi (`ring_bridge.mjs`, HTTP `:5058` / UDP `:5059`) paired with a SmartThings Edge LAN driver (`edge-driver/`) for Ring Alarm Base Stations, Contact Sensors, Motion Detectors, Smoke Alarms, and CO Alarms.

> **Disclaimer:** This is an unofficial, independent project and is not affiliated with, endorsed by, or supported by Ring, Amazon, or Samsung SmartThings.

## Features
- **Alarm Panel:** Switch between `Disarmed`, `Armed Home`, and `Armed Away` (with automatic bypass of faulted/offline sensors), trigger/silence the physical Ring Base Station siren, and monitor live alarm status.
- **Sensors:** Native SmartThings `contactSensor`, `motionSensor`, `smokeDetector`, `carbonMonoxideDetector`, and `battery` updates plus automatic `offline` / `online` state sync.
- **Auto-Discovery:** UDP port `5059` broadcast discovery with optional IP override in SmartThings device settings.
