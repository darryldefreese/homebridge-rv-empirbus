# Changelog

## 0.4.9

- Added five HomeKit Leak Sensors for the Mercedes Sprinter TPMS warnings: Tire Pressure (overall), Tire Front Left, Tire Front Right, Tire Rear Left, Tire Rear Right.
- Reads the Pi's local GET http://127.0.0.1:8582/api/mercedes every 5 minutes (configurable with mercedesUrl and tpmsPollMinutes).
- Unavailable, error, or stale data (older than 26 h, or flagged stale by the endpoint) never reports a leak; the sensors show Status Fault and Status Active off instead. Logged once per state change.
- tpmsSensors: false leaves the tire sensors out and removes cached ones.
- New accessories have stable UUIDs; all existing accessory UUIDs are unchanged.

Earlier versions are described in README.md and INSTALL.md.
