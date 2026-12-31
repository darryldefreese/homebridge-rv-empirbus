# homebridge-rv-empirbus

A Homebridge dynamic platform plug-in (Homebridge 1.8+ and 2.x) that brings the 2026 Grech RV Strada Ion's
Garmin/EmpirBus controller into Apple Home. It's a port of the controller code in the RV Remote iOS
app (EmpirBusKit), covering climate, house battery, lights and blinds. It doesn't include the awning, scenes or anything else.

Install: see INSTALL.md. Platform name: `RVEmpirBus`. Set the controller address with `"url"` in
Homebridge's `config.json` (for example `ws://192.168.1.100:8888/ws`). See "Local config" below.

## Accessories (36 on the bridge since 0.4.9, 35 shown because this coach's OEM option 142 hides the Driver Front Blind, plus 2 TV accessories)

| Accessory | HomeKit | EmpirBus |
|---|---|---|
| Inside Temperature | TemperatureSensor | 94 (mK → °C) |
| RV Thermostat | Thermostat | always-visible temperature (94) + shared setpoint dial (71, °F ×1000, set by tapping 61 + / 62 − once per °F); since 0.4.11 setpoint only: current state is always Off and the mode is pinned to the one value Cool so the dial stays visible; it does not reflect the A/C or Timberline, which are controlled on their own tiles |
| RV A/C | Television (external accessory) | power off = tap 68; power on = tap the last mode (Cool 63 the first time); inputs Cool 63 / Heat 74 / Dry 64 / Fan Only 65; on and input follow the controller |
| AC Fan | Fanv2 | active = A/C running (off → Fan Only 65, off → 68); speed and auto step cycle 72 (Auto 73 / Low 66 / High 69); swing 75 |
| AC Turbo | Switch | tap 67 (only while 72 is available) |
| Timberline | Television (external accessory) | power off = tap 80; power on = tap the last mode (Diesel 77 the first time); inputs Diesel 77 (status 82) / Electric 78 (83) / Diesel & Electric 79 (84); since 0.4.10 no input is refused for lack of 30 A shore (90), and 83/84 count as on regardless of 90 |
| Timberline Heater, Hot Water Priority | Switch | 87, 95 (17/0 action 3 / 5) |
| MaxxAir Fan | Fanv2 + grouped Switch "MaxxAir Intake" | power 24; speed cycle 50 (Off 54 / Low 51 / Medium 52 / High 53); direction: "MaxxAir Intake" switch Off = Exhaust 58, On = Intake 59 |
| MaxxAir Lid | Window | open 56 / close 57 (press + release); position assumed; 60 = moving |
| House Battery | Battery + HumiditySensor tile "House Battery Charge" | level 222 (% ×1000); low = 250 lit or below 20 %; charging = 219 > +0.3 A |
| All Interior Lights / All Exterior Lights | Switch | on = 1 / 3 (momentary), off = 2 / 4 (toggle action 3); state = any light in that area on |
| Ceiling, Ceiling Accent, Accent, Cabinet, Bathroom, Porch, Awning, Entry Step Lights | Lightbulb + Brightness | on/off via paired button 14, 12, 6, 18, 27, 20, 16, 33 (17/0 action 3 / 5); level 17/3 [id, 0, 0–1000] on 13, 11, 5, 17, 26, 19, 15, 32 |
| Reading, Floor, Galley, Compartment Lights | Lightbulb | 8, 9, 7, 10 (momentary: one press toggles, sent only if the state differs) |
| All Blinds | 2 Switches (Up, Down) | Master Blinds 111 up / 112 down (momentary, flips back Off after ~1 s) |
| Slide Door, Rear Door, Driver Rear, Passenger Rear, Driver Front, Mid Blind, Power Screen | 2 Switches (Up, Down) | up/down pairs 36/37, 40/41, 42/43, 38/39, 44/45, 109/110, 30/31 (momentary, flips back Off after ~1 s) |
| Tire Pressure, Tire Front Left, Tire Front Right, Tire Rear Left, Tire Rear Right (0.4.9) | LeakSensor | Mercedes Sprinter TPMS warnings from the Pi's local /api/mercedes (not EmpirBus) |



Blinds, `blindStyle` setting:

- `"switches"` (default since 0.4.0): one accessory per blind holding two momentary Switch controls, "Up" and "Down".
  Both rest Off; turning either On sends press + ~150 ms + release and flips back to Off after about 1 s.
  Tapping again stops a moving blind (no Stop button). Keeps the v0.1.0 blind UUIDs.
- `"rocker"` (optional): one WindowCovering tile per blind that rests at 50 % (current = target = 50,
  stopped). Any target above 50 sends Up, any target below 50 sends Down, as the same press + ~150 ms + release
  RV Remote sends. About 1 s later (`blindRockerResetSeconds`) current and target spring back to 50. Sending the
  same direction again just presses it again, which stops a moving blind, as in RV Remote. A target of exactly 50
  sends nothing. No position is tracked or estimated.
- `"simple"`: one WindowCovering per blind that shows only the last command. Target 100 sends Up and shows 100;
  target 0 sends Down and shows 0; a target from 1 to 99 (slider to the middle) is a Stop: it presses the
  direction last sent again and shows that value. No timers.
- `"buttons"`: two momentary Switch accessories per blind, e.g. "Mid Blind Up" and "Mid Blind Down" (All Blinds:
  "Raise All Blinds" and "Lower All Blinds"). Turning one on sends that direction's press + release and the switch
  goes back to off after about 1 s. These are new accessories with new IDs, so they need assigning to rooms.
- `"covering"`: the 0.1.0 behaviour, WindowCovering with timed position estimates (`blindTravelSeconds`,
  `blindPartialPositions`). In that mode, several blinds set at once (a scene) go out as one Master Blinds command
  when they are all the All Blinds group going the same way; otherwise only the last one starts, because the
  controller moves one blind at a time.

The "rocker", "simple" and "covering" styles keep the 0.1.0 accessory IDs, so room assignments survive.

## Local config (private, per install)

Coach-specific or private values, such as your controller's address, can live in an optional
`local.config.json` in the plug-in folder (next to `package.json`). It is listed in `.gitignore`, so it is
never committed or published. Start from the committed template:

    cp local.config.example.json local.config.json

```json
{
  "controllerUrl": "ws://192.168.1.100:8888/ws"
}
```

Which controller address is used, in order:

1. `"url"` in Homebridge's `config.json` (the normal way; existing installs keep working unchanged).
2. `"controllerUrl"` in `local.config.json`, if `"url"` is missing or empty.
3. Otherwise the generic placeholder `ws://empirbus.local:8888/ws`.

Other keys in `local.config.json` (for example deploy targets used by your own scripts) are ignored by the plug-in.

## Protocol (as RV Remote)

On connect, the plug-in subscribes with 96/0 [count, ids…] and sends 96/1 [0,0]. After the first frame it sends 49/1 [0,0,0] twice. It acks each
48/5 heartbeat with 128/0 [0], and also sends one every 4 s as the Garmin web client does. If no status arrives within 6 s, it sends the
empty subscribe fallback. If there's no first frame within 8 s, or nothing for 20 s, it reconnects with 1 s → 60 s backoff. Nothing is exclusive.

## Tests

`npm test` runs the tests: protocol vectors from RV Remote's ProtocolTests plus real frames from the 2026-11-30 capture, the client
against a mock controller (bootstrap, heartbeats, reconnect, watchdog, unreachable host, two clients at once), and the
platform on real HAP-NodeJS (every accessory type's reads and the exact frames each command sends). `node tools/mock-server.js`
starts a fake controller for manual tries.

## TV accessories (0.3.0)

RV A/C and Timberline are HomeKit Television accessories, so each Home tile has a power button and a
radio-style list of modes (the "inputs"). Homebridge publishes TVs as external accessories: they don't
appear with the bridge and must be added once each in Home: + , Add Accessory, More options, pick
"RV A/C" or "Timberline", and enter the bridge's setup code (shown in the Homebridge UI and log).
The RV Thermostat tile stays as an always-visible temperature + shared setpoint (channel 71) dial (never Off;
on/off and mode selection stay on the RV A/C and Timberline TV tiles).

0.3.0 removes the switches AC Dry Mode, AC Fan Only Mode, Timberline Diesel, Timberline Electric and
Timberline Diesel and Electric; Homebridge drops their cached tiles on the first start.

## 0.4.1

Fixes the RV Thermostat setpoint not changing from the Home app in 0.4.0. 0.4.0 reported the thermostat
as Auto so it never showed Off; in Auto, Apple Home changes the heating/cooling thresholds instead of
Target Temperature, so the plug-in never received the change. 0.4.1 reports a fixed Cool mode instead
(never Off, never Auto). The tile may show "Cool"; actual heating/cooling is still shown by the
current state. No accessory UUIDs changed.

## 0.4.2

Fixes the RV Thermostat dial in the Home app showing 0 and not being adjustable in 0.4.1. 0.4.1 limited the
thermostat mode to Cool only. When the dial is touched, the Home app writes Heat as the mode; Homebridge
rejected that write because Heat wasn't allowed, and the dial failed. 0.4.2 accepts every mode the Home app
writes, ignores it (nothing is sent to the controller) and keeps reporting Cool. No accessory UUIDs changed.

## 0.4.3

No functional change. The separate "Inside Temperature" tile (TemperatureSensor, channel 94, CurrentTemperature
min -40 °C) has been published since 0.1.0 and is on the bridge now, with UUID
cd1d68ff-f86f-4bdc-b51f-9e2401abd21c (key inside-temperature). It can be used as an automation trigger in
the Home app. A test was added for it (live updates from channel 94, sub-freezing readings, stable UUID).

## 0.4.4

RV Thermostat's mode now follows the real coach state instead of always showing Cool:
HEAT when A/C Heat (74) is on or Timberline is heating (Diesel 82, Electric 83, Diesel & Electric 84; the
since 0.4.10 all Timberline modes count regardless of 90 / 30 A shore); otherwise COOL when A/C Cool (63) is on;
otherwise OFF (A/C off, Dry or Fan Only, and Timberline off). If heating and cooling were both on, HEAT wins.
Changes are pushed to Home live. Mode changes made on the thermostat tile are accepted, ignored (nothing is
sent to the coach) and snapped back to the real state. Setpoint changes still tap 61/62 in every state.
Note: when the mode shows OFF, the Home app hides the setpoint on the thermostat tile until heating or
cooling is turned on from the RV A/C or Timberline tiles. No accessory UUIDs changed.

## 0.4.5

Removed the two Timberline water temperature sensors (Timberline Water Temperature, channel 114, and
Timberline Water Setpoint, channel 113). Inside Temperature (channel 94) is now the only standalone
temperature sensor, so the Home app's Climate summary shows a single temperature, matching RV Remote.
On upgrade the two cached water sensors are removed automatically. The other 30 bridged accessories and
both TV tiles (RV A/C, Timberline) keep their UUIDs, so rooms and pairings survive. Timberline Heater and
Hot Water Priority are unchanged.

## 0.4.6

The Up and Down switches on All Blinds and each blind accessory now have their own names, "Up" and "Down",
in the Home app. Until now the plug-in only set the older Name characteristic; the Home app uses
Configured Name to label the individual switches of an accessory that has more than one, and HAP-NodeJS
does not add Configured Name to Switch services by default. 0.4.6 adds Configured Name to both switches
and sets it to "Up" / "Down" when it is missing or blank, including on accessories cached by earlier
versions. A name changed later in the Home app is kept. No accessory UUIDs changed.

## 0.4.7

The Up and Down switches on All Blinds and each blind now have fully qualified names, such as
"All Blinds Up", "All Blinds Down", "Rear Door Blind Up" and "Power Screen Down", so they can be told
apart when picking controls in a Home app automation. Both the Name and Configured Name of each switch
are set. On upgrade, the bare "Up" / "Down" names written by 0.4.6 are replaced with the full names; any
other name (a rename made in the Home app) is kept. No accessory UUIDs changed.

## 0.4.8

The MaxxAir Fan direction is now a grouped "MaxxAir Intake" switch inside the MaxxAir Fan tile: Off = Exhaust,
On = Intake. Until 0.4.7 the direction was the fan's Rotation Direction control, which the Home app shows as a
circular arrow labelled Clockwise / Counter-Clockwise. Turning the switch On turns on Intake (59); turning it Off
turns on Exhaust (58). The switch follows the controller, so a direction change made on the Garmin screen or in
RV Remote shows up in Home. On upgrade, the old Rotation Direction control is removed from the cached MaxxAir Fan,
and the MaxxAir Fan accessory keeps its UUID, so its room, name and favorite status stay. No re-pairing is needed.
If the Home app still shows the old control, force-quit and reopen it.

## 0.4.9

Five HomeKit Leak Sensors for the Mercedes Sprinter's tire-pressure monitoring (TPMS) warnings, so HomeKit
automations can react to a tire warning:

| Accessory | Leak Detected when |
|---|---|
| Tire Pressure | the snapshot's overall TPMS warning flag is true, the TPMS warning lamp or RDK warning shows a warning, or any corner shows a warning |
| Tire Front Left / Tire Front Right / Tire Rear Left / Tire Rear Right | that corner's marker is anything other than a "no warning" value (for example soft, hard, low or deflation warning) |

The plug-in reads GET http://127.0.0.1:8582/api/mercedes on the Pi (the rover API's sanitized latest Mercedes
snapshot, refreshed hourly from 6 AM to 10 PM ET) every 5 minutes. It only reads; nothing is sent to Mercedes.
"No warning" values such as NO_WARNING, NO_COMBI_MESSAGE, INACTIVE and OFF mean OK. Both the nested
tpms object served by the rover API (marker_fl, warning_lamp, warning_rdk, any_warning) and flat
tire_marker_* / tire_warning_* field names are understood.

When the endpoint is down, returns an error, has no TPMS data, or the snapshot is stale (older than 26 h, or
marked stale by the endpoint), the sensors never report a leak: Leak Detected stays "not detected", and
Status Fault = General Fault with Status Active = off, so the Home app shows the sensor as unavailable rather
than as a false alarm. Each change of state is logged once ([TPMS] ...). If the Pi API is down, every
EmpirBus accessory keeps working as before, and the tire sensors do not depend on the EmpirBus connection.

The five new accessories get stable UUIDs derived from tpms-overall, tpms-front-left, tpms-front-right,
tpms-rear-left and tpms-rear-right. All existing accessory UUIDs are unchanged.

Settings (all optional):

- tpmsSensors (default true): set to false to leave out the five tire sensors; cached ones are removed on the next start.
- mercedesUrl (default http://127.0.0.1:8582/api/mercedes): the local Mercedes endpoint.
- tpmsPollMinutes (default 5, 1 to 60): how often the endpoint is read.

The tire sensors can also be listed in include / exclude by name.

## 0.4.10

Timberline fixes after the Dec 31 morning automation (inside temperature below 35 °F, turn the Timberline on
with Diesel & Electric) was refused:

- No Timberline input is refused for lack of 30 A shore power (channel 90). Electric (78) and Diesel & Electric
  (79) are always sent. Off 30 A shore the Timberline burns diesel until it is plugged into 30 A, then switches
  to electric. When Electric or Diesel & Electric is chosen while 90 is unavailable, the log gets an info line
  saying so (not a warning).
- The Timberline TV tile reports Diesel & Electric (status 84) and Electric (status 83) as on regardless of 90,
  with precedence Diesel & Electric, then Electric, then Diesel. The RV Thermostat's target mode likewise shows
  HEAT for any of 82/83/84 regardless of 90. Running state is read from the status channels 81-84 only, never
  from the button channels 77-80.
- Off (Active 0) taps 80 whenever the Timberline is running in any mode, including Diesel & Electric with 90
  unavailable. The Timberline Heater (87) is a separate accessory and is not changed by the TV tile.
- A HomeKit action that sets Active 1 and ActiveIdentifier together (scenes and automations) now sends only one
  tap: Active 1 waits 400 ms for an ActiveIdentifier write from the same action, and the chosen input wins.
  Before, Active 1 first tapped the last input (Diesel 77), then the input selection followed.
- A repeated request for the input that is already selected, or still waiting for the controller to confirm it
  (within 6 s), sends nothing, so a retried automation cannot tap a toggle button a second time.

No accessory UUIDs changed.

## 0.4.11

The RV Thermostat only shows the inside temperature and sets the shared setpoint. Its current heating/cooling
state is always Off, and its mode is pinned to Cool (the only advertised mode) so the Home app keeps showing a
single setpoint dial. HomeKit has no completely neutral thermostat mode with a single dial: Off hides the dial,
and Auto makes the Home app edit a range of thresholds. Mode writes from Home are ignored and send nothing to
the controller. The thermostat no longer reads the A/C or Timberline channels; the RV A/C and Timberline tiles
show and control those systems. No accessory UUIDs changed.
