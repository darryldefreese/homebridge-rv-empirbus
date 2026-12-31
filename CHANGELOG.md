# Changelog

## 0.4.11

- RV Thermostat is now setpoint only: it shows the inside temperature and the shared setpoint dial.
- CurrentHeatingCoolingState is always Off. TargetHeatingCoolingState is pinned to Cool, the only advertised mode, so the dial stays visible. Mode writes from Home are ignored.
- The thermostat no longer depends on Timberline or A/C state. The RV A/C and Timberline tiles are unchanged.
- No accessory UUIDs changed.

## 0.4.10

- Timberline: removed the 30 A shore (channel 90) gate from all electric Timberline controls. Electric (78) and Diesel & Electric (79) are always sent; off shore the Timberline burns diesel until plugged into 30 A.
- Timberline TV tile and RV Thermostat: status 83 (Electric) and 84 (Diesel & Electric) count as on regardless of channel 90. Off (Active 0) therefore taps 80 from any running mode.
- Active 1 waits 400 ms for an ActiveIdentifier write from the same HomeKit action, so an automation that turns the Timberline on and picks an input sends only one tap.
- A repeat request for an input that is already on or still pending sends nothing (no second tap of a toggle button).
- Choosing Electric or Diesel & Electric while 90 is unavailable logs an info line.
- No accessory UUIDs changed.

## 0.4.9

- Added five HomeKit Leak Sensors for the Mercedes Sprinter TPMS warnings: Tire Pressure (overall), Tire Front Left, Tire Front Right, Tire Rear Left, Tire Rear Right.
- Reads the Pi's local GET http://127.0.0.1:8582/api/mercedes every 5 minutes (configurable with mercedesUrl and tpmsPollMinutes).
- Unavailable, error, or stale data (older than 26 h, or flagged stale by the endpoint) never reports a leak; the sensors show Status Fault and Status Active off instead. Logged once per state change.
- tpmsSensors: false leaves the tire sensors out and removes cached ones.
- New accessories have stable UUIDs; all existing accessory UUIDs are unchanged.

Earlier versions are described in README.md and INSTALL.md.
