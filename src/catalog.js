'use strict';
/**
 * Channel map for the 2026 Grech RV Strada Ion, taken from RV Remote's
 * App/Resources/grech-strada-ion-2026.profile.json and the controller's /signal-info.json
 * (Grech RV_Production_Project, config 8f7202d2-85ed-49fb-af5c-0196a3348695 v9).
 * Only the channels this plug-in uses are listed.
 */

/** signal-info channelType per channel: 0 toggle, 1 momentary, 3 dimmer, 5 scalar. */
const CHANNEL_TYPE = {
  // lights
  1: 1, 2: 0, 3: 1, 4: 0,
  5: 3, 6: 0, 7: 1, 8: 1, 9: 1, 10: 1, 11: 3, 12: 0, 13: 3, 14: 0, 15: 3, 16: 0, 17: 3, 18: 0,
  19: 3, 20: 0, 26: 3, 27: 0, 32: 3, 33: 0,
  // blinds
  30: 1, 31: 1, 36: 1, 37: 1, 38: 1, 39: 1, 40: 1, 41: 1, 42: 1, 43: 1, 44: 1, 45: 1, 109: 1, 110: 1, 111: 1, 112: 1,
  // A/C (Premier)
  61: 0, 62: 0, 63: 0, 64: 0, 65: 0, 66: 0, 67: 0, 68: 0, 69: 1, 71: 5, 72: 0, 73: 0, 74: 0, 75: 0, 94: 5, 184: 1, 185: 1,
  // Timberline
  77: 0, 78: 0, 79: 0, 80: 0, 81: 1, 82: 1, 83: 1, 84: 1, 87: 0, 90: 0, 95: 0, 113: 5, 114: 5, 115: 0, 116: 0,
  // MaxxAir
  24: 0, 50: 0, 51: 1, 52: 1, 53: 1, 54: 1, 55: 1, 56: 1, 57: 1, 58: 0, 59: 0, 60: 1,
  // battery
  218: 5, 219: 5, 222: 5, 250: 1,
  // OEM option gates
  135: 1, 136: 1, 141: 1, 142: 1, 144: 1, 145: 1, 146: 1, 147: 1, 148: 1, 149: 1, 150: 1, 151: 1, 152: 1, 153: 1, 154: 1, 155: 1, 194: 0,
};

/** dataItemFormatType for scalars (22 = mK, 14 = % x1000, 6 = mA, 27 = mV). */
const FORMAT_TYPE = { 94: 22, 113: 22, 114: 22, 222: 14, 219: 6, 218: 27, 71: 0 };

/** Profile "units" overrides for format-0 channels. */
const UNITS = { 71: { scale: 1000, unit: '°F' } };

/** OEM option gates (profile optionGates): channel -> option channel that must report ON. */
const OPTION_GATES = {
  135: [77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90, 92, 93, 95, 98, 113, 114, 115, 116, 117, 118],
  136: [24, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60],
  141: [109, 110],
  142: [44, 45],
  144: [13, 14, 162, 163],
  145: [7], 146: [9], 147: [26, 27], 148: [19, 20], 149: [15, 16], 150: [11, 12], 151: [17, 18],
  152: [8], 153: [32, 33], 154: [10], 155: [5, 6],
  194: [30, 31, 36, 37, 38, 39, 40, 41, 42, 43, 111, 112],
};
const GATE_OF = {};
for (const [opt, ids] of Object.entries(OPTION_GATES)) for (const id of ids) GATE_OF[id] = Number(opt);

/** Dashboard keys used by RV Remote. */
const DASH = {
  interiorTemp: 94, setpoint: 71, setpointUp: 61, setpointDown: 62, callForCool: 184, callForHeat: 185,
  soc: 222, batteryVoltage: 218, batteryCurrent: 219, lowChargeWarning: 250,
  allInteriorOn: 1, allInteriorOff: 2, allExteriorOn: 3, allExteriorOff: 4,
  timberlineElectricAvailable: 90,
};

const AC_MODES = { off: 68, cool: 63, heat: 74, dry: 64, fan: 65 };
const AC_FAN = { cycle: 72, options: [{ id: 73, name: 'Auto' }, { id: 66, name: 'Low' }, { id: 69, name: 'High' }], turbo: 67, swing: 75 };
const TIMBERLINE = {
  modes: [
    { key: 'diesel', button: 77, status: 82, name: 'Timberline Diesel' },
    { key: 'electric', button: 78, status: 83, name: 'Timberline Electric' }, // 0.4.10: allowed without 30 A shore
    { key: 'both', button: 79, status: 84, name: 'Timberline Diesel and Electric' }, // 0.4.10: allowed without 30 A shore
  ],
  off: { button: 80, status: 81 },
  heater: 87, hotWater: 95, waterTemp: 114, waterSetpoint: 113, burnerOn: 115, elementOn: 116,
};
const MAXXAIR = {
  power: 24,
  speed: { cycle: 50, options: [{ id: 54, name: 'Off' }, { id: 51, name: 'Low' }, { id: 52, name: 'Medium' }, { id: 53, name: 'High' }] },
  lidOpen: 56, lidClose: 57, exhaust: 58, intake: 59, rain: 55, lidMoving: 60,
};

/** Lights tab (interior sections: Living Area, Galley, Bathroom; exterior: Outside). */
const LIGHTS = [
  { id: 13, pair: 14, name: 'Ceiling Lights', kind: 'dimmer', area: 'interior' },
  { id: 11, pair: 12, name: 'Ceiling Accent Lights', kind: 'dimmer', area: 'interior' },
  { id: 5, pair: 6, name: 'Accent Lights', kind: 'dimmer', area: 'interior' },
  { id: 8, name: 'Reading Lights', kind: 'switch', area: 'interior' },
  { id: 9, name: 'Floor Lights', kind: 'switch', area: 'interior' },
  { id: 7, name: 'Galley Lights', kind: 'switch', area: 'interior' },
  { id: 17, pair: 18, name: 'Cabinet Lights', kind: 'dimmer', area: 'interior' },
  { id: 26, pair: 27, name: 'Bathroom Light', kind: 'dimmer', area: 'interior' },
  { id: 19, pair: 20, name: 'Porch Light', kind: 'dimmer', area: 'exterior' },
  { id: 15, pair: 16, name: 'Awning Light', kind: 'dimmer', area: 'exterior' },
  { id: 32, pair: 33, name: 'Entry Step Lights', kind: 'dimmer', area: 'exterior' },
  { id: 10, name: 'Compartment Lights', kind: 'switch', area: 'exterior' },
];

/** Blinds section (More tab). up/down are the momentary direction channels. */
const MASTER_BLINDS = { up: 111, down: 112, name: 'All Blinds' };
const BLINDS = [
  { up: 36, down: 37, name: 'Slide Door Blind' },
  { up: 40, down: 41, name: 'Rear Door Blind' },
  { up: 42, down: 43, name: 'Driver Rear Blind' },
  { up: 38, down: 39, name: 'Passenger Rear Blind' },
  { up: 44, down: 45, name: 'Driver Front Blind' },
  { up: 109, down: 110, name: 'Mid Blind' },
  { up: 30, down: 31, name: 'Power Screen', excludeFromAll: true },
];

/**
 * Every accessory the plug-in can publish. key is stable (used for the HomeKit UUID).
 * channels lists the channels whose OEM option gate decides whether it is installed.
 */
/**
 * options.blindStyle:
 *   'switches' (default, v0.4.0): one accessory per blind holding two momentary Switch services, "Up" and "Down".
 *   'rocker'   (optional): one WindowCovering per blind resting at 50 %; above 50 = Up, below 50 = Down.
 *   'simple'   (optional): one WindowCovering per blind showing only the last command; middle of slider = stop.
 *   'covering' (v0.1.0 behaviour): WindowCovering with timed position estimates.
 *   'buttons'  (optional): one momentary Switch accessory per direction, "Mid Blind Up" / "Mid Blind Down".
 * 'switches', 'rocker', 'simple' and 'covering' all use the v0.1.0 keys ('blinds-all', 'blind-36', ...), so
 * UUIDs and room assignments survive upgrades. Only 'buttons' changes accessory identity.
 */
function accessoryDefs(options = {}) {
  const defs = [];
  // Climate (A/C modes and Timberline modes are the RV A/C and Timberline TV pickers since 0.3.0, see tv.js)
  defs.push({ key: 'inside-temperature', name: 'Inside Temperature', type: 'temperature', group: 'climate', channel: DASH.interiorTemp, channels: [DASH.interiorTemp] });
  defs.push({ key: 'thermostat', name: 'RV Thermostat', type: 'thermostat', group: 'climate', channels: [AC_MODES.off] });
  defs.push({ key: 'ac-fan', name: 'AC Fan', type: 'acFan', group: 'climate', channels: [AC_FAN.cycle] });
  defs.push({ key: 'ac-turbo', name: 'AC Turbo', type: 'acTurbo', group: 'climate', channels: [AC_FAN.turbo] });
  defs.push({ key: 'timberline-heater', name: 'Timberline Heater', type: 'switch', group: 'climate', channel: TIMBERLINE.heater, channels: [TIMBERLINE.heater] });
  defs.push({ key: 'timberline-hot-water', name: 'Hot Water Priority', type: 'switch', group: 'climate', channel: TIMBERLINE.hotWater, channels: [TIMBERLINE.hotWater] });
  // 0.4.5: Timberline Water Temperature (114) and Timberline Water Setpoint (113) removed, so the Home app's Climate summary shows only Inside Temperature (as RV Remote does).
  defs.push({ key: 'maxxair-fan', name: 'MaxxAir Fan', type: 'maxxFan', group: 'climate', channels: [MAXXAIR.power] });
  defs.push({ key: 'maxxair-lid', name: 'MaxxAir Lid', type: 'maxxLid', group: 'climate', channels: [MAXXAIR.lidOpen] });
  // Battery
  defs.push({ key: 'house-battery', name: 'House Battery', type: 'battery', group: 'battery', channels: [DASH.soc] });
  // Lights
  defs.push({ key: 'all-interior-lights', name: 'All Interior Lights', type: 'allLights', group: 'lights', area: 'interior', onId: DASH.allInteriorOn, offId: DASH.allInteriorOff, channels: [] });
  defs.push({ key: 'all-exterior-lights', name: 'All Exterior Lights', type: 'allLights', group: 'lights', area: 'exterior', onId: DASH.allExteriorOn, offId: DASH.allExteriorOff, channels: [] });
  for (const l of LIGHTS) defs.push({ key: 'light-' + l.id, name: l.name, type: 'light', group: 'lights', light: l, channels: [l.id] });
  // Blinds
  const blinds = [Object.assign({ master: true }, MASTER_BLINDS), ...BLINDS];
  const buttons = options.blindStyle === 'buttons';
  for (const b of blinds) {
    const key = b.master ? 'blinds-all' : 'blind-' + b.up;
    if (!buttons) {
      defs.push({ key, name: b.name, type: options.blindStyle === 'covering' ? 'blind' : options.blindStyle === 'simple' ? 'blindSimple' : options.blindStyle === 'rocker' ? 'blindRocker' : 'blindSwitches', group: 'blinds', blind: b, channels: [b.up], aliases: [b.name] });
      continue;
    }
    // RV Remote labels: individual blinds "Up" / "Down"; Master Blinds "Raise All Blinds" / "Lower All Blinds".
    const upName = b.master ? 'Raise All Blinds' : b.name + ' Up';
    const downName = b.master ? 'Lower All Blinds' : b.name + ' Down';
    defs.push({ key: key + '-up', name: upName, type: 'blindButton', group: 'blinds', blind: b, dir: 'up', channel: b.up, channels: [b.up], aliases: [b.name] });
    defs.push({ key: key + '-down', name: downName, type: 'blindButton', group: 'blinds', blind: b, dir: 'down', channel: b.down, channels: [b.up], aliases: [b.name] });
  }
  return defs;
}

/** Every channel the plug-in reads (subscribe list), sorted. */
function subscribeIDs() {
  const s = new Set(Object.keys(CHANNEL_TYPE).map(Number));
  for (const g of Object.keys(OPTION_GATES)) s.add(Number(g));
  return Array.from(s).sort((a, b) => a - b);
}

module.exports = {
  CHANNEL_TYPE, FORMAT_TYPE, UNITS, OPTION_GATES, GATE_OF, DASH, AC_MODES, AC_FAN, TIMBERLINE, MAXXAIR, LIGHTS,
  MASTER_BLINDS, BLINDS, accessoryDefs, subscribeIDs,
};
