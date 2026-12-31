# Installing homebridge-rv-empirbus on the Raspberry Pi 4 (official Homebridge image)

The file to install: homebridge-rv-empirbus-0.4.8.tgz

These steps use SSH only, so they work even while the Homebridge web page
(http://homebridge.local:8581) won't load. Replace USER with the username you set in
Raspberry Pi Imager. If homebridge.local doesn't resolve, use the Pi's IP address from your
router instead (for example 192.168.1.50).

## 1. Copy the file from your Mac to the Pi

In Terminal on the Mac, from the folder that holds the .tgz:

    scp homebridge-rv-empirbus-0.4.8.tgz USER@homebridge.local:/tmp/

## 2. Install it

    ssh USER@homebridge.local
    sudo chmod 644 /tmp/homebridge-rv-empirbus-0.4.8.tgz
    sudo -u homebridge -H env PATH=/opt/homebridge/bin:$PATH \
      npm --prefix /var/lib/homebridge add /tmp/homebridge-rv-empirbus-0.4.8.tgz --cache /tmp/hb-npm-cache

Why this command: on this image, plug-ins live in /var/lib/homebridge/node_modules, and
Homebridge's own Node.js and npm are in /opt/homebridge/bin. `sudo hb-service add` does the
same thing (`npm --prefix /var/lib/homebridge add ...`), but it only accepts plug-ins published
to npm, not a local file. Running the command as the `homebridge` user keeps file ownership
correct.

(Another way to do the same thing: run `sudo hb-shell`, then
`npm --prefix /var/lib/homebridge add /tmp/homebridge-rv-empirbus-0.4.8.tgz`, then `exit`.
If the web page works later, its Terminal can run that npm line too.)

Check that it installed:

    ls /var/lib/homebridge/node_modules | grep rv-empirbus

## 3. Add the platform to the config

    sudo nano /var/lib/homebridge/config.json

Inside the "platforms" list, add this block. Put a comma between it and any block before
or after it.

    {
      "platform": "RVEmpirBus",
      "name": "RV",
      "url": "ws://192.168.1.100:8888/ws"
    }

Replace `192.168.1.100` with your controller's address on the RV network.

Save with Ctrl-O, then Enter, then exit with Ctrl-X. Check that the file is still valid JSON:

    sudo /opt/homebridge/bin/node -e "JSON.parse(require('fs').readFileSync('/var/lib/homebridge/config.json','utf8')); console.log('config OK')"

Optional settings (also in the web page's plug-in Settings):
- "exclude": ["Power Screen"] leaves out accessories by name. "include" keeps only the ones listed.
- "blindStyle": how blinds appear. "rocker" (default): one tile per blind that rests in the middle;
  setting it above the middle sends Up, below the middle sends Down, and it springs back to the middle
  after about a second. Other values: "simple", "buttons" (separate Up and Down buttons), "covering"
  (the 0.1.0 behaviour).
- "blindTravelSeconds" and "blindPartialPositions": only used by "covering".
- "temperatureUnit": "F" or "C".
- "batteryChargeTile": default true.
- "lowBatteryPercent": default 20.

## 4. Restart and watch the log

    sudo hb-service restart
    sudo hb-service logs

You should see "[RV] [EmpirBus] Added 38 accessories". While the Pi is on your home Wi-Fi
and can't reach the controller, the log says "Cannot reach controller ... This is expected
while the Pi is not on the RV network". That's fine. It keeps retrying quietly, up to once a
minute, and the accessories show "No Response" in Home until it connects. Once it connects,
the log says "Connected", then "Not installed on this coach ...: Driver Front Blind - hidden".
Press Ctrl-C to stop watching the log.

## 5. Pair it with Home, as its own RV Home

1. In the Home app on your iPhone, create a separate Home for the RV (Home Settings, then
   Add Home), and switch to it.
2. Make the RV's Apple TV the hub for that Home: on the Apple TV, open Settings, then
   AirPlay and HomeKit, and pick the RV Home and a room. Apple uses one hub per Home. If the
   RV shared the house's Home, the Apple TV or HomePod at the house could become the hub, and it
   can't see the Pi.
3. Add the bridge: in the RV Home, tap +, then Add Accessory, then More options, and pick
   the Homebridge bridge. Enter the 8-digit setup code. Over SSH you can read it with
   `sudo grep -A4 '"bridge"' /var/lib/homebridge/config.json` (the "pin" line). The QR code
   is also printed in `sudo hb-service logs` and shown on the web page.
4. Assign rooms. The Home app may ask about each accessory; you can skip that and do it later.

Pairing works fine while the Pi is still at home, and the bridge keeps its pairing when it moves.

## 6. Moving the Pi to the RV

Add the RV Wi-Fi with a higher priority, as we set up before:

    sudo nmcli connection add type wifi con-name RV ssid "RV-WIFI-NAME" wifi-sec.key-mgmt wpa-psk \
      wifi-sec.psk "RV-PASSWORD" connection.autoconnect yes connection.autoconnect-priority 10

Then power it up in the coach. The plug-in reconnects on its own, so there's nothing to restart.

## Upgrading to 0.4.11

Install the 0.4.11 file and restart Homebridge. The RV Thermostat now only shows the temperature and changes the
setpoint. It no longer shows heating when the Timberline or the A/C runs. If the Home app still shows the old
thermostat mode, force-quit and reopen it. No accessory UUIDs change and no re-pairing is needed.

## Upgrading to 0.4.10

Install the 0.4.10 file and restart Homebridge. The Timberline TV tile now accepts Electric and Diesel & Electric
even when the RV is not on 30 A shore power, reports those modes correctly, and turns the Timberline off from any
mode. An automation that turns the Timberline on and picks an input sends only one button tap. No accessory UUIDs
change and no re-pairing is needed.

## Upgrading to 0.4.9

Install the 0.4.9 file and restart Homebridge. Five new Leak Sensors appear on the bridge in the Home app:
Tire Pressure, Tire Front Left, Tire Front Right, Tire Rear Left and Tire Rear Right. Bridged accessories are
added automatically, so there is nothing to pair; assign them to a room if you like. They read the Sprinter's
tire-pressure warnings from the Pi's local rover API (http://127.0.0.1:8582/api/mercedes). All existing
accessories keep their UUIDs, rooms, names and favorites. To leave them out, set "tpmsSensors": false in the
RVEmpirBus platform config.

## Upgrading to 0.4.8

Install the 0.4.8 file and restart Homebridge. The MaxxAir Fan's direction control (the circular arrow labelled
Clockwise / Counter-Clockwise) is replaced by a "MaxxAir Intake" switch grouped inside the MaxxAir Fan tile:
Off = Exhaust, On = Intake. The MaxxAir Fan keeps its accessory UUID, so its room assignment, name and favorite
status stay, and no re-pairing is needed. If the Home app still shows the old control, force-quit and reopen it.

## Upgrading to 0.4.7

Install the 0.4.7 file and restart Homebridge. The Up and Down switches on All Blinds and each blind are
renamed to full names such as "All Blinds Up" and "Rear Door Blind Down", which makes them distinguishable
in automations. No accessory UUIDs change and no re-pairing is needed. If the Home app still shows the old
labels, force-quit and reopen it.

## Upgrading to 0.4.6

Install the 0.4.6 file and restart Homebridge. The Up and Down switches on All Blinds and each blind are now
named "Up" and "Down" in the Home app. No accessory UUIDs change and no re-pairing is needed. If the Home app
still shows the old labels, force-quit and reopen it.

## Upgrading to 0.4.5

Install the 0.4.5 file and restart Homebridge. The two Timberline water temperature sensors (Timberline
Water Temperature and Timberline Water Setpoint) are removed automatically, leaving Inside Temperature as
the only standalone temperature sensor, so the Home app's Climate summary shows one temperature. All other
accessory UUIDs and both TV tiles stay the same, and no re-pairing is needed.

## Upgrading to 0.4.4

Install the 0.4.4 file and restart Homebridge. RV Thermostat's mode now follows the real A/C and Timberline
state (Heat, Cool or Off). No accessory UUIDs change and no re-pairing is needed.

## Upgrading to 0.4.2

Install the 0.4.2 file and restart Homebridge. This fixes the RV Thermostat dial showing 0 and not being
adjustable in 0.4.1. No accessory UUIDs change and no re-pairing is needed. If the Home app still shows the
old dial, force-quit and reopen it.

## Upgrading to 0.4.1

Install the 0.4.1 file and restart Homebridge. This fixes the RV Thermostat setpoint not changing from Home.
No accessory UUIDs change and no re-pairing is needed.

## Upgrading to 0.4.0

Install the 0.4.0 file and restart Homebridge. Each blind keeps its existing accessory UUID (so room assignments
survive); its old WindowCovering service is replaced automatically with two momentary Switch controls ("Up" and
"Down"). RV Thermostat stays always on (fixed Cool mode, never Off or Auto) so the setpoint dial is always visible. No re-pairing is needed.

## Upgrading to 0.3.0

Install the 0.3.0 file the same way and restart Homebridge. The five old mode switches (AC Dry Mode, AC Fan Only
Mode and the three Timberline mode switches) disappear on their own. Then add the two new TV tiles in Home:
+ , Add Accessory, More options, choose RV A/C, enter the bridge setup code; repeat for Timberline.

## Upgrading from 0.1.0

On the Mac, from the folder that holds the new file:

    scp homebridge-rv-empirbus-0.4.8.tgz USER@homebridge.local:/tmp/

Then on the Pi:

    ssh USER@homebridge.local
    sudo chmod 644 /tmp/homebridge-rv-empirbus-0.4.8.tgz
    sudo -u homebridge -H env PATH=/opt/homebridge/bin:$PATH \
      npm --prefix /var/lib/homebridge add /tmp/homebridge-rv-empirbus-0.4.8.tgz --cache /tmp/hb-npm-cache
    sudo hb-service restart

Nothing in config.json needs to change. The blinds keep the same tiles and names (All Blinds,
Slide Door Blind, and so on), so their room assignments stay. They now work as rockers: each tile
rests at 50 %, a setting above 50 % sends Up, a setting below 50 % sends Down, and after about a
second it returns to 50 %. Setting the same direction again presses it again, which stops a moving
blind, as in RV Remote.

Only if you set "blindStyle": "buttons" do the blinds reappear as new button accessories
(for example "Mid Blind Up" and "Mid Blind Down"), which may need assigning to rooms again.
Switching back to "rocker" brings the old tiles back.

## Updating later

Copy the new .tgz over, run the same npm line from step 2 with the new file name, then
run `sudo hb-service restart`. To remove the plug-in, run:

    sudo -u homebridge -H env PATH=/opt/homebridge/bin:$PATH npm --prefix /var/lib/homebridge remove homebridge-rv-empirbus --cache /tmp/hb-npm-cache

Then delete the RVEmpirBus block from config.json.
