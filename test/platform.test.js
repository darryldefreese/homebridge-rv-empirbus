'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeApi, makeLog, hap } = require('./fake-homebridge');
const { MockController, S } = require('./mock-controller');
const { seed, coach } = require('./coach');
const { RVEmpirBusPlatform } = require('../src/platform');
const { encodeFrame, LE, frame } = require('../src/protocol');

const { Service, Characteristic: Ch } = hap;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (pred, ms = 4000) => { const t0 = Date.now(); while (!(await pred())) { if (Date.now() - t0 > ms) throw new Error('timeout'); await sleep(20); } };

async function setup(extra = {}, before = null) {
  const mock = new MockController({ heartbeatMs: 300, onCommand: coach });
  await mock.ready;
  seed(mock);
  const api = makeApi();
  const log = makeLog();
  const platform = new RVEmpirBusPlatform(log, Object.assign({
    platform: 'RVEmpirBus', url: mock.url, blindTravelSeconds: 3, blindBatchMs: 100, dimDebounceMs: 50,
    setpointTapGapMs: 150, offlineGraceSeconds: 0,
  }, extra), api);
  if (before) before(api, platform);
  api.emit('didFinishLaunching');
  await until(() => platform.client.connected);
  await until(() => platform.gatesSettled);
  await sleep(150);
  const acc = (name) => Array.from(api.registered.values()).find((a) => a.displayName === name);
  const ch = (name, svc, c) => { const a = acc(name); assert.ok(a, 'accessory ' + name); return a.getService(svc).getCharacteristic(c); };
  const cmds = () => mock.commands().map((f) => encodeFrame({ messageType: f.messageType, messageCmd: f.messageCmd, size: f.size, data: f.data }));
  const done = async () => { platform.client.stop(); await mock.close(); };
  return { mock, api, log, platform, acc, ch, cmds, done };
}

const T = (id, a) => encodeFrame(frame(17, 0, [id & 255, id >> 8, a]));
const M = (id, p) => encodeFrame(frame(17, 1, [id & 255, id >> 8, p]));

test('accessories: published list, OEM gate hides the Driver Front Blind, no awning/scenes/generator', async () => {
  const t = await setup();
  try {
    const names = Array.from(t.api.registered.values()).map((a) => a.displayName);
    assert.equal(names.length, 35, names.join(', '));
    assert.ok(!names.includes('Timberline Water Temperature') && !names.includes('Timberline Water Setpoint'), 'Timberline water sensors removed in 0.4.5');
    assert.ok(!names.some((n) => ['AC Dry Mode', 'AC Fan Only Mode', 'Timberline Diesel', 'Timberline Electric', 'Timberline Diesel and Electric'].includes(n)));
    assert.deepEqual(t.api.external.map((a) => a.displayName), ['RV A/C', 'Timberline']);
    assert.ok(!names.includes('Driver Front Blind'));
    assert.ok(names.includes('Mid Blind') && names.includes('All Blinds') && names.includes('Power Screen'));
    assert.ok(!names.some((n) => /awning$|scene|generator|shade/i.test(n)), 'no awning control / scenes / generator / "shades"');
    assert.ok(t.log.lines.some((l) => l.includes('Not installed on this coach') && l.includes('Driver Front Blind')));
  } finally { await t.done(); }
});

test('sensors: inside temperature, thermostat, battery level/low/charging, charge tile', async () => {
  const t = await setup();
  try {
    assert.equal(await t.ch('Inside Temperature', Service.TemperatureSensor, Ch.CurrentTemperature).handleGetRequest(), 18.6);
    assert.equal(await t.ch('RV Thermostat', Service.Thermostat, Ch.CurrentTemperature).handleGetRequest(), 18.6);
    assert.ok(Math.abs(await t.ch('RV Thermostat', Service.Thermostat, Ch.TargetTemperature).handleGetRequest() - 22.2) < 0.01);
    assert.equal(await t.ch('RV Thermostat', Service.Thermostat, Ch.TargetHeatingCoolingState).handleGetRequest(), Ch.TargetHeatingCoolingState.OFF, 'both off -> Off');
    assert.equal(await t.ch('RV Thermostat', Service.Thermostat, Ch.CurrentHeatingCoolingState).handleGetRequest(), Ch.CurrentHeatingCoolingState.OFF);
    assert.equal(await t.ch('House Battery', Service.Battery, Ch.BatteryLevel).handleGetRequest(), 100);
    assert.equal(await t.ch('House Battery', Service.HumiditySensor, Ch.CurrentRelativeHumidity).handleGetRequest(), 100);
    assert.equal(await t.ch('House Battery', Service.Battery, Ch.ChargingState).handleGetRequest(), Ch.ChargingState.CHARGING);
    t.mock.push(S.scalar(222, 0, 14, 15400)); t.mock.push(S.scalar(219, 0, 6, -2400));
    await sleep(100);
    assert.equal(await t.ch('House Battery', Service.Battery, Ch.BatteryLevel).handleGetRequest(), 15);
    assert.equal(await t.ch('House Battery', Service.Battery, Ch.StatusLowBattery).handleGetRequest(), Ch.StatusLowBattery.BATTERY_LEVEL_LOW);
    assert.equal(await t.ch('House Battery', Service.Battery, Ch.ChargingState).handleGetRequest(), Ch.ChargingState.NOT_CHARGING);
    // pushed to HomeKit without a read:
    assert.equal(t.acc('House Battery').getService(Service.HumiditySensor).getCharacteristic(Ch.CurrentRelativeHumidity).value, 15);
  } finally { await t.done(); }
});

test('Inside Temperature: standalone TemperatureSensor tile (automation trigger), follows channel 94, keeps sub-freezing temps, stable UUID', async () => {
  const t = await setup();
  try {
    const a = t.acc('Inside Temperature');
    assert.equal(a.UUID, hap.uuid.generate('homebridge-rv-empirbus:inside-temperature'), 'unchanged since 0.1.0');
    const svc = a.getService(Service.TemperatureSensor);
    assert.ok(svc, 'TemperatureSensor service');
    const ct = svc.getCharacteristic(Ch.CurrentTemperature);
    assert.equal(ct.props.minValue, -40);
    assert.ok(ct.props.maxValue >= 100);
    assert.equal(await ct.handleGetRequest(), 18.6);

    // channel 94 changes -> pushed to HomeKit
    t.mock.push(S.scalar(94, 0, 22, 295150)); // 22.0 °C
    await sleep(100);
    assert.ok(Math.abs(ct.value - 22.0) < 0.05, 'updated value ' + ct.value);
    assert.ok(Math.abs(await t.ch('RV Thermostat', Service.Thermostat, Ch.CurrentTemperature).handleGetRequest() - 22.0) < 0.05);

    // below freezing is not clamped to 0
    t.mock.push(S.scalar(94, 0, 22, 263150)); // -10.0 °C
    await sleep(100);
    assert.ok(Math.abs(await ct.handleGetRequest() - (-10.0)) < 0.05, 'sub-freezing ' + (await ct.handleGetRequest()));
    assert.ok(Math.abs(ct.value - (-10.0)) < 0.05);

    // exactly one Inside Temperature accessory
    const names = Array.from(t.platform.cached.values()).map((x) => x.displayName);
    assert.equal(names.filter((n) => n === 'Inside Temperature').length, 1);
  } finally { await t.done(); }
});

test('lights: momentary switch press only when state differs; dimmer on via paired button, level 17/3', async () => {
  const t = await setup();
  try {
    await t.ch('Reading Lights', Service.Lightbulb, Ch.On).handleSetRequest(true);
    await until(() => t.cmds().length >= 2);
    assert.deepEqual(t.cmds(), [M(8, 1), M(8, 0)]);
    await sleep(100);
    assert.equal(await t.ch('Reading Lights', Service.Lightbulb, Ch.On).handleGetRequest(), true);
    t.mock.clearReceived();
    await t.ch('Reading Lights', Service.Lightbulb, Ch.On).handleSetRequest(true);
    await sleep(100);
    assert.deepEqual(t.cmds(), [], 'already on -> no press (one press toggles)');

    await t.ch('Ceiling Lights', Service.Lightbulb, Ch.On).handleSetRequest(true);
    await t.ch('Ceiling Lights', Service.Lightbulb, Ch.Brightness).handleSetRequest(50);
    await until(() => t.cmds().length >= 2);
    assert.deepEqual(t.cmds(), [T(14, 3), encodeFrame(frame(17, 3, [13, 0, 0, 244, 1]))]);
    await sleep(100);
    assert.equal(await t.ch('Ceiling Lights', Service.Lightbulb, Ch.Brightness).handleGetRequest(), 50);
    t.mock.clearReceived();
    await t.ch('Ceiling Lights', Service.Lightbulb, Ch.On).handleSetRequest(false);
    await until(() => t.cmds().length >= 1);
    assert.deepEqual(t.cmds(), [T(14, 5)]);
    assert.equal(t.acc('Reading Lights').getService(Service.Lightbulb).testCharacteristic(Ch.Brightness), false);

    t.mock.clearReceived();
    await t.ch('All Interior Lights', Service.Switch, Ch.On).handleSetRequest(true);
    await t.ch('All Interior Lights', Service.Switch, Ch.On).handleSetRequest(false);
    await until(() => t.cmds().length >= 3);
    assert.deepEqual(t.cmds(), [M(1, 1), M(1, 0), T(2, 3)], 'All Interior ON is momentary, OFF is a toggle-family action 3');
    assert.equal(await t.ch('All Interior Lights', Service.Switch, Ch.On).handleGetRequest(), true, 'Reading Lights is on');
  } finally { await t.done(); }
});

test('thermostat: always-on setpoint dial (never Off, never Auto), nudges 61/62, current state 184/185, AC Fan', async () => {
  const t = await setup();
  try {
    const tgtState = t.ch('RV Thermostat', Service.Thermostat, Ch.TargetHeatingCoolingState);
    assert.ok(tgtState.props.validValues.includes(Ch.TargetHeatingCoolingState.HEAT), 'HEAT accepted: Home writes HEAT when the dial is touched');
    assert.equal(await tgtState.handleGetRequest(), Ch.TargetHeatingCoolingState.OFF);
    await tgtState.handleSetRequest(Ch.TargetHeatingCoolingState.COOL);
    await sleep(60);
    assert.deepEqual(t.cmds(), [], 'thermostat never sends mode/power commands');

    await t.ch('RV Thermostat', Service.Thermostat, Ch.TargetTemperature).handleSetRequest(23.3); // 73.9 °F -> 74
    assert.equal(await t.ch('RV Thermostat', Service.Thermostat, Ch.TargetTemperature).handleGetRequest() >= 22.7, true, 'optimistic');
    await until(() => t.cmds().length >= 2);
    await sleep(400);
    assert.deepEqual(t.cmds(), [T(61, 3), T(61, 3)]);
    assert.ok(Math.abs(await t.ch('RV Thermostat', Service.Thermostat, Ch.TargetTemperature).handleGetRequest() - 23.3) < 0.01);
    t.mock.clearReceived();
    await t.ch('RV Thermostat', Service.Thermostat, Ch.TargetTemperature).handleSetRequest(22.8); // 73 °F
    await until(() => t.cmds().length >= 1); await sleep(300);
    assert.deepEqual(t.cmds(), [T(62, 3)]);

    // CurrentHeatingCoolingState tracks callForCool (184) and callForHeat (185)
    t.mock.push(S.momentary(184, 1)); await sleep(60);
    assert.equal(await t.ch('RV Thermostat', Service.Thermostat, Ch.CurrentHeatingCoolingState).handleGetRequest(), Ch.CurrentHeatingCoolingState.COOL);
    t.mock.push(S.momentary(184, 0)); t.mock.push(S.momentary(185, 1)); await sleep(60);
    assert.equal(await t.ch('RV Thermostat', Service.Thermostat, Ch.CurrentHeatingCoolingState).handleGetRequest(), Ch.CurrentHeatingCoolingState.HEAT);
    t.mock.push(S.momentary(185, 0)); await sleep(60);
    assert.equal(await t.ch('RV Thermostat', Service.Thermostat, Ch.CurrentHeatingCoolingState).handleGetRequest(), Ch.CurrentHeatingCoolingState.OFF);

    // AC Fan unchanged
    t.mock.clearReceived();
    await t.ch('AC Fan', Service.Fanv2, Ch.Active).handleSetRequest(1);
    await until(() => t.cmds().length >= 1);
    await sleep(100);
    t.mock.clearReceived();
    await t.ch('AC Fan', Service.Fanv2, Ch.RotationSpeed).handleSetRequest(100);
    await until(async () => (await t.ch('AC Fan', Service.Fanv2, Ch.RotationSpeed).handleGetRequest()) === 100);
    assert.deepEqual(t.cmds(), [T(72, 3), T(72, 3)], 'Auto -> Low -> High on the cycle button');
  } finally { await t.done(); }
});

test('thermostat 0.4.1: setpoint change from Home while A/C and Timberline are both off sends 61/62; mode fixed to Cool', async () => {
  const t = await setup();
  try {
    // seed: A/C off (68 on), Timberline off (81 on)
    const ts = t.ch('RV Thermostat', Service.Thermostat, Ch.TargetHeatingCoolingState);
    for (const v of [0, 1, 2, 3]) assert.ok(ts.props.validValues.includes(v), 'all modes accepted, value ' + v);
    assert.equal(await ts.handleGetRequest(), Ch.TargetHeatingCoolingState.OFF);
    const before = await t.ch('RV Thermostat', Service.Thermostat, Ch.TargetTemperature).handleGetRequest(); // 72 °F
    t.mock.clearReceived();
    await t.ch('RV Thermostat', Service.Thermostat, Ch.TargetTemperature).handleSetRequest(Math.round((before + 5 / 9) * 10) / 10); // +1 °F
    await until(() => t.cmds().length >= 1); await sleep(500);
    assert.deepEqual(t.cmds(), [T(61, 3)], 'one up tap');
    t.mock.clearReceived();
    await t.ch('RV Thermostat', Service.Thermostat, Ch.TargetTemperature).handleSetRequest(before);
    await until(() => t.cmds().length >= 1); await sleep(500);
    assert.deepEqual(t.cmds(), [T(62, 3)], 'one down tap');
    assert.equal(await ts.handleGetRequest(), Ch.TargetHeatingCoolingState.OFF);
  } finally { await t.done(); }
});

test('thermostat 0.4.2: Home writing HEAT (or Off/Auto) to the mode is accepted, sends nothing, and the mode returns to Cool; setpoint still works', async () => {
  const t = await setup();
  try {
    const ts = t.ch('RV Thermostat', Service.Thermostat, Ch.TargetHeatingCoolingState);
    t.mock.clearReceived();
    for (const v of [Ch.TargetHeatingCoolingState.HEAT, Ch.TargetHeatingCoolingState.OFF, Ch.TargetHeatingCoolingState.AUTO]) {
      await ts.handleSetRequest(v); // must not be rejected
      await sleep(120);
      assert.equal(await ts.handleGetRequest(), Ch.TargetHeatingCoolingState.OFF, 'snaps back to the real state (both off)');
    }
    assert.deepEqual(t.cmds(), [], 'mode writes never reach the controller');
    const before = await t.ch('RV Thermostat', Service.Thermostat, Ch.TargetTemperature).handleGetRequest();
    await ts.handleSetRequest(Ch.TargetHeatingCoolingState.HEAT); // as Home does when the dial is touched
    await t.ch('RV Thermostat', Service.Thermostat, Ch.TargetTemperature).handleSetRequest(Math.round((before + 5 / 9) * 10) / 10);
    await until(() => t.cmds().length >= 1); await sleep(500);
    assert.deepEqual(t.cmds(), [T(61, 3)]);
  } finally { await t.done(); }
});

test('thermostat 0.4.4: target mode follows real A/C and Timberline state live; mode writes snap back; setpoint works in every state', async () => {
  const t = await setup();
  try {
    const ts = t.ch('RV Thermostat', Service.Thermostat, Ch.TargetHeatingCoolingState);
    const THc = Ch.TargetHeatingCoolingState;
    const pushed = () => ts.value;
    assert.equal(await ts.handleGetRequest(), THc.OFF, 'A/C off, Timberline off');

    // A/C Cool
    t.mock.push(S.toggle(68, 0)); t.mock.push(S.toggle(63, 1)); await sleep(80);
    assert.equal(await ts.handleGetRequest(), THc.COOL); assert.equal(pushed(), THc.COOL, 'pushed live');
    // A/C Heat
    t.mock.push(S.toggle(63, 0)); t.mock.push(S.toggle(74, 1)); await sleep(80);
    assert.equal(await ts.handleGetRequest(), THc.HEAT); assert.equal(pushed(), THc.HEAT, 'pushed live');
    // A/C Dry / Fan Only -> Off
    t.mock.push(S.toggle(74, 0)); t.mock.push(S.toggle(64, 1)); await sleep(80);
    assert.equal(await ts.handleGetRequest(), THc.OFF, 'Dry');
    t.mock.push(S.toggle(64, 0)); t.mock.push(S.toggle(65, 1)); await sleep(80);
    assert.equal(await ts.handleGetRequest(), THc.OFF, 'Fan Only');
    t.mock.push(S.toggle(65, 0)); t.mock.push(S.toggle(68, 1)); await sleep(80);
    assert.equal(await ts.handleGetRequest(), THc.OFF);

    // Timberline Diesel
    t.mock.push(S.momentary(81, 0)); t.mock.push(S.momentary(82, 1)); await sleep(80);
    assert.equal(await ts.handleGetRequest(), THc.HEAT, 'Timberline Diesel'); assert.equal(pushed(), THc.HEAT);
    t.mock.push(S.momentary(82, 0)); await sleep(80);
    // 0.4.10: Timberline Electric counts even without 30 A shore (90 unavailable), like the Timberline TV tile
    t.mock.push(S.momentary(83, 1)); await sleep(80);
    assert.equal(await ts.handleGetRequest(), THc.HEAT, 'Electric feedback counts while 90 unavailable');
    t.mock.push(S.toggle(90, 0)); await sleep(80);
    assert.equal(await ts.handleGetRequest(), THc.HEAT, 'Timberline Electric on shore');
    t.mock.push(S.momentary(83, 0)); t.mock.push(S.momentary(84, 1)); await sleep(80);
    assert.equal(await ts.handleGetRequest(), THc.HEAT, 'Timberline Diesel & Electric');

    // both cooling and heating on -> HEAT wins (deterministic)
    t.mock.push(S.toggle(68, 0)); t.mock.push(S.toggle(63, 1)); await sleep(80);
    assert.equal(await ts.handleGetRequest(), THc.HEAT);

    // mode writes from Home: accepted, nothing sent, snapped back to real state (HEAT here)
    t.mock.clearReceived();
    for (const v of [THc.OFF, THc.COOL, THc.AUTO, THc.HEAT]) {
      await ts.handleSetRequest(v);
      await sleep(120);
      assert.equal(await ts.handleGetRequest(), THc.HEAT);
    }
    assert.deepEqual(t.cmds(), [], 'mode writes never reach the controller');

    // setpoint works while heating
    const before = await t.ch('RV Thermostat', Service.Thermostat, Ch.TargetTemperature).handleGetRequest();
    await t.ch('RV Thermostat', Service.Thermostat, Ch.TargetTemperature).handleSetRequest(Math.round((before + 5 / 9) * 10) / 10);
    await until(() => t.cmds().length >= 1); await sleep(500);
    assert.deepEqual(t.cmds(), [T(61, 3)]);

    // back to both off -> Off, and setpoint still sends taps
    t.mock.push(S.toggle(63, 0)); t.mock.push(S.toggle(68, 1)); t.mock.push(S.momentary(84, 0)); t.mock.push(S.momentary(81, 1)); await sleep(80);
    assert.equal(await ts.handleGetRequest(), THc.OFF); assert.equal(pushed(), THc.OFF);
    t.mock.clearReceived();
    await t.ch('RV Thermostat', Service.Thermostat, Ch.TargetTemperature).handleSetRequest(before);
    await until(() => t.cmds().length >= 1); await sleep(500);
    assert.deepEqual(t.cmds(), [T(62, 3)], 'setpoint change while Off still taps 62');

    assert.equal(t.acc('RV Thermostat').UUID, hap.uuid.generate('homebridge-rv-empirbus:thermostat'));
  } finally { await t.done(); }
});

test('RV A/C TV picker: inputs, power, live state, last mode', async () => {
  const t = await setup();
  try {
    const ac = t.api.external.find((a) => a.displayName === 'RV A/C');
    assert.equal(ac.category, hap.Categories.TELEVISION);
    const tv = ac.getService(Service.Television);
    const inputs = ac.services.filter((s) => s.UUID === Service.InputSource.UUID);
    assert.deepEqual(inputs.map((s) => [s.getCharacteristic(Ch.Identifier).value, s.getCharacteristic(Ch.ConfiguredName).value]),
      [[1, 'Cool'], [2, 'Heat'], [3, 'Dry'], [4, 'Fan Only']]);
    assert.equal(tv.linkedServices.length, 4);
    assert.equal(await tv.getCharacteristic(Ch.Active).handleGetRequest(), 0, 'A/C off (68 on)');

    await tv.getCharacteristic(Ch.Active).handleSetRequest(1);
    await until(() => t.cmds().length >= 1);
    assert.deepEqual(t.cmds(), [T(63, 3)], 'power on with no previous mode = Cool');
    await sleep(100);
    assert.equal(await tv.getCharacteristic(Ch.Active).handleGetRequest(), 1);
    assert.equal(await tv.getCharacteristic(Ch.ActiveIdentifier).handleGetRequest(), 1);
    assert.equal(await t.ch('RV Thermostat', Service.Thermostat, Ch.TargetHeatingCoolingState).handleGetRequest(), Ch.TargetHeatingCoolingState.COOL, 'thermostat follows: Cool');

    t.mock.clearReceived();
    await tv.getCharacteristic(Ch.ActiveIdentifier).handleSetRequest(3);
    await until(() => t.cmds().length >= 1); await sleep(100);
    assert.deepEqual(t.cmds(), [T(64, 3)], 'Dry');
    assert.equal(tv.getCharacteristic(Ch.ActiveIdentifier).value, 3, 'pushed live');
    assert.equal(await t.ch('RV Thermostat', Service.Thermostat, Ch.TargetHeatingCoolingState).handleGetRequest(), Ch.TargetHeatingCoolingState.OFF, 'Dry is neither heating nor cooling: Off');

    t.mock.clearReceived();
    await tv.getCharacteristic(Ch.Active).handleSetRequest(0);
    await until(() => t.cmds().length >= 1); await sleep(100);
    assert.deepEqual(t.cmds(), [T(68, 3)]);
    assert.equal(tv.getCharacteristic(Ch.Active).value, 0);

    t.mock.clearReceived();
    await tv.getCharacteristic(Ch.Active).handleSetRequest(1);
    await until(() => t.cmds().length >= 1); await sleep(100);
    assert.deepEqual(t.cmds(), [T(64, 3)], 'power on resumes the last mode (Dry)');

    // change made elsewhere (touchscreen / RV Remote) shows on the TV
    t.mock.clearReceived();
    t.mock.push(S.toggle(64, 0)); t.mock.push(S.toggle(74, 1));
    await sleep(100);
    assert.equal(tv.getCharacteristic(Ch.ActiveIdentifier).value, 2);
    t.mock.clearReceived();
    await tv.getCharacteristic(Ch.ActiveIdentifier).handleSetRequest(2); await sleep(100);
    assert.deepEqual(t.cmds(), [], 'already Heat: nothing sent');
  } finally { await t.done(); }
});

test('Timberline TV picker: 0.4.10 Electric and Diesel & Electric allowed without 30 A shore; diesel; off taps 80; live state', async () => {
  const t = await setup();
  try {
    const tl = t.api.external.find((a) => a.displayName === 'Timberline');
    const tv = tl.getService(Service.Television);
    assert.deepEqual(tl.services.filter((s) => s.UUID === Service.InputSource.UUID).map((s) => s.getCharacteristic(Ch.ConfiguredName).value),
      ['Diesel', 'Electric', 'Diesel & Electric']);
    assert.equal(await tv.getCharacteristic(Ch.Active).handleGetRequest(), 0);
    // 90 unavailable (seed): Diesel & Electric is sent, not refused
    await tv.getCharacteristic(Ch.ActiveIdentifier).handleSetRequest(3);
    await until(() => t.cmds().length >= 1);
    assert.deepEqual(t.cmds(), [T(79, 3)], 'Diesel & Electric taps 79 without 30 A shore');
    assert.ok(t.log.lines.some((l) => /\[Timberline\] Diesel & Electric \(no 30 A shore power/.test(l)), 'info line about no 30 A shore');
    assert.ok(!t.log.lines.some((l) => /needs 30 A shore power/.test(l)), 'no refusal warning');
    t.mock.push(S.momentary(84, 1)); t.mock.push(S.momentary(81, 0)); t.mock.push(S.toggle(79, 1)); t.mock.push(S.toggle(77, 0));
    await sleep(100);
    assert.equal(tv.getCharacteristic(Ch.ActiveIdentifier).value, 3, 'status 84 reported as Diesel & Electric while 90 unavailable');
    assert.equal(tv.getCharacteristic(Ch.Active).value, 1);
    // Off automation while running Diesel & Electric with 90 unavailable taps Off (80)
    t.mock.clearReceived();
    await tv.getCharacteristic(Ch.Active).handleSetRequest(0);
    await until(() => t.cmds().length >= 1);
    assert.deepEqual(t.cmds(), [T(80, 3)], 'Off taps 80 while 84 on and 90 unavailable');
    t.mock.push(S.momentary(84, 0)); t.mock.push(S.momentary(81, 1)); t.mock.push(S.toggle(79, 0));
    await sleep(100);
    assert.equal(tv.getCharacteristic(Ch.Active).value, 0);

    // Electric alone, still no 30 A shore
    t.mock.clearReceived();
    await tv.getCharacteristic(Ch.ActiveIdentifier).handleSetRequest(2);
    await until(() => t.cmds().length >= 1);
    assert.deepEqual(t.cmds(), [T(78, 3)], 'Electric taps 78 without 30 A shore');
    t.mock.push(S.momentary(83, 1)); t.mock.push(S.momentary(81, 0)); await sleep(100);
    assert.equal(tv.getCharacteristic(Ch.ActiveIdentifier).value, 2, 'status 83 reported as Electric while 90 unavailable');
    assert.equal(tv.getCharacteristic(Ch.Active).value, 1);
    t.mock.clearReceived();
    await tv.getCharacteristic(Ch.Active).handleSetRequest(0);
    await until(() => t.cmds().length >= 1);
    assert.deepEqual(t.cmds(), [T(80, 3)]);
    t.mock.push(S.momentary(83, 0)); t.mock.push(S.momentary(81, 1)); await sleep(100);

    // Power on alone (no input in the same action) = last selected input, here Electric
    t.mock.clearReceived();
    await tv.getCharacteristic(Ch.Active).handleSetRequest(1);
    await until(() => t.cmds().length >= 1, 3000);
    assert.deepEqual(t.cmds(), [T(78, 3)], 'power on = last input');
    t.mock.push(S.momentary(83, 1)); t.mock.push(S.momentary(81, 0)); await sleep(100);
    await tv.getCharacteristic(Ch.Active).handleSetRequest(0);
    await until(() => t.cmds().length >= 2);
    t.mock.push(S.momentary(83, 0)); t.mock.push(S.momentary(81, 1)); await sleep(100);

    // on 30 A shore (90 available) unchanged
    t.mock.clearReceived();
    t.mock.push(S.toggle(90, 0)); await sleep(100);
    await tv.getCharacteristic(Ch.ActiveIdentifier).handleSetRequest(3);
    await until(() => t.cmds().length >= 1);
    assert.deepEqual(t.cmds(), [T(79, 3)]);
    t.mock.push(S.momentary(84, 1)); t.mock.push(S.momentary(81, 0)); await sleep(100);
    assert.equal(tv.getCharacteristic(Ch.ActiveIdentifier).value, 3);
    assert.equal(tv.getCharacteristic(Ch.Active).value, 1);
    t.mock.push(S.toggle(90, 128)); await sleep(100);
    assert.equal(tv.getCharacteristic(Ch.Active).value, 1, 'Diesel & Electric stays on when 90 becomes unavailable');
    assert.equal(tv.getCharacteristic(Ch.ActiveIdentifier).value, 3);
  } finally { await t.done(); }
});

test('0.4.10: automation write (Active=1 + ActiveIdentifier=3) sends ONE tap (79), in either order; retry while pending or on does not tap again', async () => {
  const t = await setup();
  try {
    const tl = t.api.external.find((a) => a.displayName === 'Timberline');
    const tv = tl.getService(Service.Television);
    const active = tv.getCharacteristic(Ch.Active), ident = tv.getCharacteristic(Ch.ActiveIdentifier);
    // Morning failure case: last input is Diesel (default), off 30 A shore.
    await active.handleSetRequest(1);
    await ident.handleSetRequest(3);
    await sleep(800);
    assert.deepEqual(t.cmds(), [T(79, 3)], 'Active then ActiveIdentifier: only 79');
    // Retry one minute later while the selection is still pending (controller has not answered): no tap
    await active.handleSetRequest(1);
    await ident.handleSetRequest(3);
    await sleep(800);
    assert.deepEqual(t.cmds(), [T(79, 3)], 'retry while pending sends nothing');
    // Controller confirms Diesel & Electric (as seen live: 79 on, 84 on, 81 off, 77 off, 90 unavailable)
    t.mock.push(S.toggle(79, 1)); t.mock.push(S.toggle(77, 0)); t.mock.push(S.momentary(84, 1)); t.mock.push(S.momentary(81, 0));
    await sleep(100);
    await active.handleSetRequest(1);
    await ident.handleSetRequest(3);
    await sleep(800);
    assert.deepEqual(t.cmds(), [T(79, 3)], 'retry while already on sends nothing');
    // Off, then the same automation with the opposite write order
    await active.handleSetRequest(0);
    await until(() => t.cmds().length >= 2);
    t.mock.push(S.toggle(79, 0)); t.mock.push(S.momentary(84, 0)); t.mock.push(S.momentary(81, 1));
    await sleep(100);
    t.mock.clearReceived();
    await ident.handleSetRequest(3);
    await active.handleSetRequest(1);
    await sleep(800);
    assert.deepEqual(t.cmds(), [T(79, 3)], 'ActiveIdentifier then Active: only 79');
    // Other order retry while pending
    await ident.handleSetRequest(3);
    await active.handleSetRequest(1);
    await sleep(800);
    assert.deepEqual(t.cmds(), [T(79, 3)], 'retry (identifier first) while pending sends nothing');
  } finally { await t.done(); }
});

test('0.4.10: Off automation turns the Timberline off from Diesel & Electric with 90 unavailable; heater switch 87 is separate and only changes when written', async () => {
  const t = await setup();
  try {
    const tl = t.api.external.find((a) => a.displayName === 'Timberline');
    const tv = tl.getService(Service.Television);
    t.mock.push(S.momentary(84, 1)); t.mock.push(S.momentary(81, 0)); t.mock.push(S.toggle(79, 1)); t.mock.push(S.toggle(87, 1));
    await sleep(100);
    assert.equal(await tv.getCharacteristic(Ch.Active).handleGetRequest(), 1);
    assert.equal(await tv.getCharacteristic(Ch.ActiveIdentifier).handleGetRequest(), 3);
    await tv.getCharacteristic(Ch.Active).handleSetRequest(0);
    await until(() => t.cmds().length >= 1);
    assert.deepEqual(t.cmds(), [T(80, 3)], 'Off taps 80');
    // Heater (87) is its own accessory; the TV Off does not touch it. Turning that switch Off sends 87 off.
    const heater = t.ch('Timberline Heater', Service.Switch, Ch.On);
    assert.equal(await heater.handleGetRequest(), true);
    await heater.handleSetRequest(false);
    await until(() => t.cmds().length >= 2);
    assert.deepEqual(t.cmds(), [T(80, 3), T(87, 5)], 'heater Off = 87 action 5');
  } finally { await t.done(); }
});

test('0.4.5: only Inside Temperature is a standalone temperature sensor; cached Timberline water sensors are unregistered on upgrade, all other UUIDs unchanged', async () => {
  const { FakePlatformAccessory } = require('./fake-homebridge');
  const { PLUGIN_NAME } = require('../src/platform');
  const fresh = await setup();
  let before, tvBefore;
  try {
    const sensors = Array.from(fresh.api.registered.values()).filter((a) => a.services.some((s) => s.UUID === Service.TemperatureSensor.UUID));
    assert.deepEqual(sensors.map((a) => a.displayName), ['Inside Temperature'], 'only Inside Temperature is a standalone temperature sensor');
    assert.equal(fresh.api.registered.size, 35);
    before = new Set(fresh.api.registered.keys());
    tvBefore = fresh.api.external.map((a) => a.UUID).sort();
  } finally { await fresh.done(); }

  // upgrade from 0.4.4: the cache also holds the two Timberline water sensors
  const keys = ['timberline-water-temp', 'timberline-water-setpoint'];
  const names = ['Timberline Water Temperature', 'Timberline Water Setpoint'];
  const old = keys.map((k, i) => { const a = new FakePlatformAccessory(names[i], hap.uuid.generate(PLUGIN_NAME + ':' + k)); a.addService(Service.TemperatureSensor, names[i]); a.context = { key: k }; return a; });
  const t = await setup({}, (api, platform) => { for (const a of old) { api.registered.set(a.UUID, a); platform.configureAccessory(a); } });
  try {
    for (const a of old) assert.ok(!t.api.registered.has(a.UUID) && !t.platform.cached.has(a.UUID), a.displayName + ' unregistered');
    const removed = t.log.lines.filter((l) => l.includes('] Removed '));
    assert.ok(removed.some((l) => /Removed 2 accessories: Timberline Water Temperature, Timberline Water Setpoint$/.test(l)), removed.join(' | '));
    assert.equal(t.api.registered.size, 35);
    assert.deepEqual(new Set(t.api.registered.keys()), before, 'remaining 30 bridged UUIDs unchanged (plus the 5 TPMS sensors)');
    assert.ok(t.api.registered.has(hap.uuid.generate(PLUGIN_NAME + ':inside-temperature')));
    const after = Array.from(t.api.registered.values()).map((a) => a.displayName);
    assert.ok(after.includes('Timberline Heater') && after.includes('Hot Water Priority'));
    assert.deepEqual(t.api.external.map((a) => a.displayName), ['RV A/C', 'Timberline']);
    assert.deepEqual(t.api.external.map((a) => a.UUID).sort(), tvBefore, 'TV tiles unchanged');
  } finally { await t.done(); }
});

test('upgrade from 0.2.0: cached mode switches are unregistered on startup', async () => {
  const { FakePlatformAccessory } = require('./fake-homebridge');
  const { PLUGIN_NAME } = require('../src/platform');
  const keys = ['ac-dry', 'ac-fan-only', 'timberline-diesel', 'timberline-electric', 'timberline-both'];
  const old = keys.map((k) => { const a = new FakePlatformAccessory(k, hap.uuid.generate(PLUGIN_NAME + ':' + k)); a.addService(Service.Switch, k); return a; });
  const t = await setup({}, (api, platform) => { for (const a of old) { api.registered.set(a.UUID, a); platform.configureAccessory(a); } });
  try {
    for (const a of old) assert.ok(!t.api.registered.has(a.UUID) && !t.platform.cached.has(a.UUID), a.displayName + ' unregistered');
    assert.ok(t.log.lines.some((l) => /Removed 5 accessories: ac-dry, ac-fan-only, timberline-diesel, timberline-electric, timberline-both/.test(l)));
    assert.ok(t.log.lines.some((l) => l.includes('Published 2 TV accessories: RV A/C, Timberline')));
  } finally { await t.done(); }
});

test('simple blinds (optional): open/close send Up/Down and show the last command; middle of slider = stop; no timers', async () => {
  const t = await setup({ blindStyle: 'simple' });
  try {
    const names = Array.from(t.api.registered.values()).map((a) => a.displayName);
    for (const n of ['All Blinds', 'Slide Door Blind', 'Rear Door Blind', 'Driver Rear Blind', 'Passenger Rear Blind', 'Mid Blind', 'Power Screen']) assert.ok(names.includes(n), n);
    assert.ok(!names.some((n) => / Up$| Down$|^Raise All|^Lower All/.test(n)), 'one tile per blind');
    const tp = (n) => t.ch(n, Service.WindowCovering, Ch.TargetPosition);
    const cp = (n) => t.ch(n, Service.WindowCovering, Ch.CurrentPosition).handleGetRequest();
    const ps = (n) => t.ch(n, Service.WindowCovering, Ch.PositionState).handleGetRequest();

    await tp('Mid Blind').handleSetRequest(0); await sleep(60);
    assert.deepEqual(t.cmds(), [M(110, 1), M(110, 0)], 'close = Down press + release');
    assert.equal(await cp('Mid Blind'), 0); assert.equal(await tp('Mid Blind').handleGetRequest(), 0);
    assert.equal(await ps('Mid Blind'), Ch.PositionState.STOPPED);
    await sleep(2500);
    assert.equal(await cp('Mid Blind'), 0, 'nothing changes later (no position estimate)');

    t.mock.clearReceived();
    await tp('Mid Blind').handleSetRequest(100); await sleep(60);
    assert.deepEqual(t.cmds(), [M(109, 1), M(109, 0)], 'open = Up press + release');
    assert.equal(await cp('Mid Blind'), 100); assert.equal(await tp('Mid Blind').handleGetRequest(), 100);
    assert.equal(await ps('Mid Blind'), Ch.PositionState.STOPPED);

    t.mock.clearReceived();
    await tp('Mid Blind').handleSetRequest(50); await sleep(60);
    assert.deepEqual(t.cmds(), [M(109, 1), M(109, 0)], 'middle = stop: press the last direction (Up) again');
    assert.equal(await cp('Mid Blind'), 50); assert.equal(await tp('Mid Blind').handleGetRequest(), 50);

    t.mock.clearReceived();
    await tp('Slide Door Blind').handleSetRequest(0); await sleep(60);
    await tp('Slide Door Blind').handleSetRequest(30); await sleep(60);
    assert.deepEqual(t.cmds(), [M(37, 1), M(37, 0), M(37, 1), M(37, 0)], 'stop after Down presses Down again');
    assert.equal(await cp('Slide Door Blind'), 30);

    t.mock.clearReceived();
    await tp('All Blinds').handleSetRequest(0); await sleep(60);
    await tp('All Blinds').handleSetRequest(100); await sleep(60);
    await t.ch('All Blinds', Service.WindowCovering, Ch.HoldPosition).handleSetRequest(true); await sleep(60);
    assert.deepEqual(t.cmds(), [M(112, 1), M(112, 0), M(111, 1), M(111, 0), M(111, 1), M(111, 0)]);
    assert.equal(await cp('All Blinds'), 100, 'hold keeps the shown value');

    t.mock.clearReceived();
    await tp('Power Screen').handleSetRequest(99); await sleep(60);
    assert.deepEqual(t.cmds(), [M(31, 1), M(31, 0)], 'no last command, tile shows open: assume Down was last');
    t.mock.clearReceived();
    await tp('Rear Door Blind').handleSetRequest(1); await sleep(60);
    assert.equal(t.cmds().length, 2);

    // shown value and last direction survive a restart
    assert.equal(t.acc('Mid Blind').context.position, 50);
    assert.equal(t.acc('Mid Blind').context.lastDir, 'up');

    await t.mock.close();
    await until(() => !t.platform.client.connected);
    await assert.rejects(tp('Mid Blind').handleSetRequest(0));
  } finally { t.platform.client.stop(); }
});

test('switches blinds (default v0.4.0): one accessory per blind with Up and Down momentary switches; flips back Off after ~1 s', async () => {
  const t = await setup({ blindButtonResetSeconds: 0.4 });
  try {
    const names = Array.from(t.api.registered.values()).map((a) => a.displayName);
    for (const n of ['All Blinds', 'Slide Door Blind', 'Rear Door Blind', 'Driver Rear Blind', 'Passenger Rear Blind', 'Mid Blind', 'Power Screen']) assert.ok(names.includes(n), n);
    assert.ok(!names.some((n) => / Up$| Down$|^Raise All|^Lower All/.test(n)), 'one accessory per blind');
    const mid = t.acc('Mid Blind');
    assert.equal(mid.getService(Service.WindowCovering), undefined, 'no WindowCovering');
    const up = mid.getServiceById(Service.Switch, 'up');
    const down = mid.getServiceById(Service.Switch, 'down');
    assert.ok(up && down, 'both Up and Down switch services present');
    assert.equal(up.getCharacteristic(Ch.Name).value, 'Mid Blind Up');
    assert.equal(down.getCharacteristic(Ch.Name).value, 'Mid Blind Down');
    assert.equal(await up.getCharacteristic(Ch.On).handleGetRequest(), false);
    assert.equal(await down.getCharacteristic(Ch.On).handleGetRequest(), false);

    // Up tap: press + release, shows On briefly, flips back Off after ~0.4 s
    await up.getCharacteristic(Ch.On).handleSetRequest(true);
    await sleep(60);
    assert.deepEqual(t.cmds(), [M(109, 1), M(109, 0)]);
    assert.equal(await up.getCharacteristic(Ch.On).handleGetRequest(), true);
    await sleep(450);
    assert.equal(await up.getCharacteristic(Ch.On).handleGetRequest(), false);

    // Tapping Up again sends press + release again (stops moving blind)
    t.mock.clearReceived();
    await up.getCharacteristic(Ch.On).handleSetRequest(true);
    await sleep(60);
    assert.deepEqual(t.cmds(), [M(109, 1), M(109, 0)]);

    // Turning Off manually sends nothing
    t.mock.clearReceived();
    await up.getCharacteristic(Ch.On).handleSetRequest(false);
    await sleep(60);
    assert.deepEqual(t.cmds(), []);
    assert.equal(await up.getCharacteristic(Ch.On).handleGetRequest(), false);

    // Down tap
    t.mock.clearReceived();
    await down.getCharacteristic(Ch.On).handleSetRequest(true);
    await sleep(60);
    assert.deepEqual(t.cmds(), [M(110, 1), M(110, 0)]);
    await sleep(450);
    assert.equal(await down.getCharacteristic(Ch.On).handleGetRequest(), false);

    // All Blinds uses Master Blinds 111 / 112
    const all = t.acc('All Blinds');
    t.mock.clearReceived();
    await all.getServiceById(Service.Switch, 'up').getCharacteristic(Ch.On).handleSetRequest(true);
    await all.getServiceById(Service.Switch, 'down').getCharacteristic(Ch.On).handleSetRequest(true);
    await sleep(60);
    assert.deepEqual(t.cmds(), [M(111, 1), M(111, 0), M(112, 1), M(112, 0)]);

    await t.mock.close();
    await until(() => !t.platform.client.connected);
    await assert.rejects(up.getCharacteristic(Ch.On).handleSetRequest(true));
  } finally { t.platform.client.stop(); }
});

test('rocker blinds (optional): rests at 50; above 50 = Up, below 50 = Down; springs back after ~1 s; repeat = press again', async () => {
  const t = await setup({ blindStyle: 'rocker', blindRockerResetSeconds: 0.5 });
  try {
    const names = Array.from(t.api.registered.values()).map((a) => a.displayName);
    for (const n of ['All Blinds', 'Slide Door Blind', 'Rear Door Blind', 'Driver Rear Blind', 'Passenger Rear Blind', 'Mid Blind', 'Power Screen']) assert.ok(names.includes(n), n);
    assert.ok(!names.some((n) => / Up$| Down$|^Raise All|^Lower All/.test(n)), 'one tile per blind');
    const tp = (n) => t.ch(n, Service.WindowCovering, Ch.TargetPosition);
    const cp = (n) => t.ch(n, Service.WindowCovering, Ch.CurrentPosition).handleGetRequest();
    const ps = (n) => t.ch(n, Service.WindowCovering, Ch.PositionState).handleGetRequest();
    assert.equal(await cp('Mid Blind'), 50); assert.equal(await tp('Mid Blind').handleGetRequest(), 50);
    assert.equal(await ps('Mid Blind'), Ch.PositionState.STOPPED);
    assert.equal(t.acc('Mid Blind').context.position, 50, 'old estimate dropped');

    await tp('Mid Blind').handleSetRequest(100); await sleep(60);
    assert.deepEqual(t.cmds(), [M(109, 1), M(109, 0)], 'above 50 = Up press + release');
    assert.equal(await cp('Mid Blind'), 100); assert.equal(await tp('Mid Blind').handleGetRequest(), 100);
    await sleep(600);
    assert.equal(await cp('Mid Blind'), 50); assert.equal(await tp('Mid Blind').handleGetRequest(), 50);
    assert.equal(await ps('Mid Blind'), Ch.PositionState.STOPPED);

    t.mock.clearReceived();
    await tp('Mid Blind').handleSetRequest(0); await sleep(60);
    assert.deepEqual(t.cmds(), [M(110, 1), M(110, 0)], 'below 50 = Down press + release');
    assert.equal(await cp('Mid Blind'), 0);
    await sleep(150);
    await tp('Mid Blind').handleSetRequest(0); await sleep(60);
    assert.deepEqual(t.cmds(), [M(110, 1), M(110, 0), M(110, 1), M(110, 0)], 'same way again = press again (stops it)');
    await sleep(600);
    assert.equal(await cp('Mid Blind'), 50);

    t.mock.clearReceived();
    await tp('Mid Blind').handleSetRequest(75); await sleep(60);
    await tp('Mid Blind').handleSetRequest(25); await sleep(60);
    assert.deepEqual(t.cmds(), [M(109, 1), M(109, 0), M(110, 1), M(110, 0)]);
    t.mock.clearReceived();
    await tp('Mid Blind').handleSetRequest(50); await sleep(60);
    assert.deepEqual(t.cmds(), [], 'exactly 50 sends nothing');
    assert.equal(await cp('Mid Blind'), 50);

    t.mock.clearReceived();
    await tp('All Blinds').handleSetRequest(100); await sleep(60);
    await tp('All Blinds').handleSetRequest(0); await sleep(60);
    assert.deepEqual(t.cmds(), [M(111, 1), M(111, 0), M(112, 1), M(112, 0)], 'All Blinds uses Master Blinds 111/112');

    await t.mock.close();
    await until(() => !t.platform.client.connected);
    await assert.rejects(tp('Mid Blind').handleSetRequest(100));
  } finally { t.platform.client.stop(); }
});

test('upgrade from 0.1.0-0.3.0 to 0.4.0: blind accessories keep their UUIDs, WindowCovering pruned, Up/Down Switches added and persisted', async () => {
  const hap = require('@homebridge/hap-nodejs');
  const { FakePlatformAccessory } = require('./fake-homebridge');
  const { PLUGIN_NAME } = require('../src/platform');
  const keys = ['blinds-all', 'blind-36', 'blind-40', 'blind-42', 'blind-38', 'blind-109', 'blind-30'];
  const old = keys.map((k) => {
    const a = new FakePlatformAccessory('old ' + k, hap.uuid.generate(PLUGIN_NAME + ':' + k));
    a.addService(Service.WindowCovering, 'old ' + k);
    a.context = { key: k, position: 40 };
    return a;
  });
  const t = await setup({}, (api, platform) => { for (const a of old) platform.configureAccessory(a); });
  try {
    for (const a of old) {
      assert.ok(t.platform.cached.get(a.UUID) === a, a.displayName + ' reused (same UUID)');
      assert.equal(a.getService(Service.WindowCovering), undefined, 'old WindowCovering removed');
      assert.equal(a.services.filter((s) => s.UUID === Service.Switch.UUID).length, 2, 'two Switch services');
      assert.ok(a.getServiceById(Service.Switch, 'up') && a.getServiceById(Service.Switch, 'down'));
      assert.equal(a.context.position, undefined, 'old position dropped');
    }
    assert.equal(t.api.updated.length, 7, 'all 7 migrated blind accessories passed to updatePlatformAccessories');
    const removed = t.log.lines.filter((l) => l.includes('] Removed '));
    assert.ok(removed.every((l) => /Removed 1 accessories: Driver Front Blind$/.test(l)), 'only the uninstalled Driver Front Blind: ' + removed.join(' | '));
    assert.equal(t.platform.cached.size, 35);
  } finally { await t.done(); }
});

test('buttons style (optional): momentary Up/Down switches; stale 0.1.0 blind tiles are removed, and come back when switching back', async () => {
  const hap = require('@homebridge/hap-nodejs');
  const { FakePlatformAccessory } = require('./fake-homebridge');
  const { PLUGIN_NAME } = require('../src/platform');
  const old = ['blinds-all', 'blind-36', 'blind-109'].map((k) => {
    const a = new FakePlatformAccessory('old ' + k, hap.uuid.generate(PLUGIN_NAME + ':' + k));
    a.addService(Service.WindowCovering, 'old ' + k);
    return a;
  });
  const t = await setup({ blindStyle: 'buttons', blindButtonResetSeconds: 0.5 }, (api, platform) => { for (const a of old) platform.configureAccessory(a); });
  try {
    const names = Array.from(t.api.registered.values()).map((a) => a.displayName);
    for (const n of ['Raise All Blinds', 'Lower All Blinds', 'Slide Door Blind Up', 'Slide Door Blind Down', 'Mid Blind Up', 'Mid Blind Down', 'Power Screen Up', 'Power Screen Down']) assert.ok(names.includes(n), n);
    assert.ok(!names.includes('Driver Front Blind Up') && !names.includes('Driver Front Blind Down'), 'Driver Front auto-hidden');
    for (const a of old) assert.ok(!t.platform.cached.has(a.UUID), a.displayName + ' removed');
    assert.ok(t.log.lines.some((l) => l.startsWith('info [EmpirBus] Removed 3 accessories')));

    const on = t.ch('Mid Blind Up', Service.Switch, Ch.On);
    assert.equal(await on.handleGetRequest(), false);
    await on.handleSetRequest(true); await sleep(60);
    assert.deepEqual(t.cmds(), [M(109, 1), M(109, 0)]);
    assert.equal(await on.handleGetRequest(), true);
    await sleep(600);
    assert.equal(await on.handleGetRequest(), false, 'resets to off');
    t.mock.clearReceived();
    await on.handleSetRequest(true); await sleep(60);
    assert.deepEqual(t.cmds(), [M(109, 1), M(109, 0)], 'tap again sends the press again');
    await on.handleSetRequest(false); await sleep(60);
    assert.equal(t.cmds().length, 2, 'turning off sends nothing');
    t.mock.clearReceived();
    await t.ch('Mid Blind Down', Service.Switch, Ch.On).handleSetRequest(true);
    await t.ch('Raise All Blinds', Service.Switch, Ch.On).handleSetRequest(true);
    await t.ch('Lower All Blinds', Service.Switch, Ch.On).handleSetRequest(true);
    await sleep(800);
    assert.deepEqual(t.cmds(), [M(110, 1), M(110, 0), M(111, 1), M(111, 0), M(112, 1), M(112, 0)]);
  } finally { await t.done(); }

  // button accessories cached from a buttons run are removed when going back to simple
  const btn = ['blind-109-up', 'blind-109-down'].map((k) => new FakePlatformAccessory(k, hap.uuid.generate(PLUGIN_NAME + ':' + k)));
  const u = await setup({}, (api, platform) => { for (const a of btn) platform.configureAccessory(a); });
  try {
    for (const a of btn) assert.ok(!u.platform.cached.has(a.UUID));
    assert.ok(u.acc('Mid Blind'));
  } finally { await u.done(); }
});

test('covering style (optional): start/stop by tapping the same direction; scene of all blinds uses Master Blinds; one-at-a-time otherwise', async () => {
  const t = await setup({ blindStyle: 'covering' });
  try {
    const tp = (n) => t.ch(n, Service.WindowCovering, Ch.TargetPosition);
    const ps = (n) => t.ch(n, Service.WindowCovering, Ch.PositionState).handleGetRequest();
    await tp('Slide Door Blind').handleSetRequest(0); await sleep(100);
    assert.deepEqual(t.cmds(), [M(37, 1), M(37, 0)]);
    assert.equal(await ps('Slide Door Blind'), Ch.PositionState.DECREASING);
    await sleep(300);
    await tp('Slide Door Blind').handleSetRequest(100); await sleep(100); // other way while moving = tap again = stop
    assert.deepEqual(t.cmds().slice(2), [M(37, 1), M(37, 0)]);
    assert.equal(await ps('Slide Door Blind'), Ch.PositionState.STOPPED);
    const pos = await t.ch('Slide Door Blind', Service.WindowCovering, Ch.CurrentPosition).handleGetRequest();
    assert.ok(pos < 100 && pos > 70, 'estimated ' + pos);

    t.mock.clearReceived();
    const members = ['Slide Door Blind', 'Rear Door Blind', 'Driver Rear Blind', 'Passenger Rear Blind', 'Mid Blind'];
    await Promise.all(members.map((n) => tp(n).handleSetRequest(0))); await sleep(100);
    assert.deepEqual(t.cmds(), [M(112, 1), M(112, 0)], 'one Master Blinds: Down');
    assert.equal(await ps('Rear Door Blind'), Ch.PositionState.DECREASING);
    assert.equal(await ps('Power Screen'), Ch.PositionState.STOPPED, 'Power Screen is not part of All Blinds');
    await sleep(3400);
    assert.equal(await t.ch('Mid Blind', Service.WindowCovering, Ch.CurrentPosition).handleGetRequest(), 0);

    t.mock.clearReceived();
    await Promise.all([tp('Rear Door Blind').handleSetRequest(100), tp('Mid Blind').handleSetRequest(100)]); await sleep(100);
    assert.deepEqual(t.cmds(), [M(109, 1), M(109, 0)], 'only the last blind is started');
    assert.ok(t.log.lines.some((l) => l.includes('one blind at a time')));

    t.mock.clearReceived();
    await tp('Power Screen').handleSetRequest(0);
    await sleep(100);
    assert.deepEqual(t.cmds(), [M(31, 1), M(31, 0)]);
    assert.equal(await ps('Mid Blind'), Ch.PositionState.STOPPED, 'starting another blind stops the previous one');

    t.mock.clearReceived();
    await tp('Driver Rear Blind').handleSetRequest(50); // partial: start up, then tap Up again ~1.5 s later
    await sleep(2000);
    assert.deepEqual(t.cmds(), [M(42, 1), M(42, 0), M(42, 1), M(42, 0)]);
    const p = await t.ch('Driver Rear Blind', Service.WindowCovering, Ch.CurrentPosition).handleGetRequest();
    assert.ok(Math.abs(p - 50) <= 5, 'about half way: ' + p);
  } finally { await t.done(); }
});

test('MaxxAir fan and lid', async () => {
  const t = await setup();
  try {
    const intake = () => t.acc('MaxxAir Fan').getServiceById(Service.Switch, 'intake').getCharacteristic(Ch.On);
    await t.ch('MaxxAir Fan', Service.Fanv2, Ch.Active).handleSetRequest(1);
    await intake().handleSetRequest(true); // Intake -> 59
    await t.ch('MaxxAir Lid', Service.Window, Ch.TargetPosition).handleSetRequest(100);
    await until(() => t.cmds().length >= 4);
    assert.deepEqual(t.cmds(), [T(24, 3), T(59, 3), M(56, 1), M(56, 0)]);
    assert.equal(await t.ch('MaxxAir Lid', Service.Window, Ch.PositionState).handleGetRequest(), Ch.PositionState.INCREASING);
  } finally { await t.done(); }
});

test('0.4.8: MaxxAir Fan has a grouped "MaxxAir Intake" switch (On = Intake 59, Off = Exhaust 58); RotationDirection from 0.4.7 removed; UUID kept', async () => {
  const { FakePlatformAccessory } = require('./fake-homebridge');
  const { PLUGIN_NAME } = require('../src/platform');
  const uuid = hap.uuid.generate(PLUGIN_NAME + ':maxxair-fan');
  // Cached 0.4.7 accessory: Fanv2 with RotationDirection.
  const cached = new FakePlatformAccessory('MaxxAir Fan', uuid);
  cached.context = { key: 'maxxair-fan' };
  const oldFan = cached.addService(Service.Fanv2, 'MaxxAir Fan');
  oldFan.getCharacteristic(Ch.RotationDirection);
  assert.ok(oldFan.testCharacteristic(Ch.RotationDirection));
  // Homebridge hands cached accessories back through configureAccessory; they are not re-registered.
  const t = await setup({}, (api, platform) => { platform.configureAccessory(cached); });
  try {
    const a = t.platform.cached.get(uuid);
    assert.equal(a, cached, 'same cached accessory object reused');
    assert.equal(a.UUID, uuid, 'UUID unchanged');
    const fan = a.getService(Service.Fanv2);
    assert.equal(fan.testCharacteristic(Ch.RotationDirection), false, 'RotationDirection removed');
    assert.ok(fan.testCharacteristic(Ch.Active) && fan.testCharacteristic(Ch.RotationSpeed), 'power and speed kept');
    const sw = a.getServiceById(Service.Switch, 'intake');
    assert.ok(sw, 'intake switch on the same accessory');
    assert.equal(sw.getCharacteristic(Ch.Name).value, 'MaxxAir Intake');
    assert.ok(sw.testCharacteristic(Ch.ConfiguredName) && sw.getCharacteristic(Ch.ConfiguredName).value === 'MaxxAir Intake');
    assert.deepEqual(a.services.map((s) => s.constructor.name).sort(), ['AccessoryInformation', 'Fanv2', 'Switch'], 'prune kept Fanv2 and Switch');
    assert.ok(fan.linkedServices.includes(sw), 'switch linked to the fan (grouped)');
    assert.ok(t.api.updated.includes(a), 'changed MaxxAir Fan passed to updatePlatformAccessories');
    assert.equal(t.platform.cached.size, 35, 'no accessory added or removed');
    assert.ok(!t.log.lines.some((l) => l.includes('] Removed ') && !/Driver Front Blind$/.test(l)), 'no unexpected removals');

    const on = () => sw.getCharacteristic(Ch.On);
    assert.equal(await on().handleGetRequest(), false, 'starts in Exhaust');
    const { S } = require('./mock-controller');
    t.mock.push(S.toggle(58, 1));
    await sleep(100);
    const n0 = t.cmds().length;
    await on().handleSetRequest(false); // already Exhaust: ask for Exhaust again
    await on().handleSetRequest(true);
    await until(() => t.cmds().length >= n0 + 2);
    t.mock.push(S.toggle(59, 1)); t.mock.push(S.toggle(58, 0));
    await until(async () => (await on().handleGetRequest()) === true);
    await on().handleSetRequest(true); // already Intake
    await on().handleSetRequest(false);
    await until(() => t.cmds().length >= n0 + 4);
    await sleep(100);
    assert.deepEqual(t.cmds().slice(n0), [T(58, 3), T(59, 3), T(59, 3), T(58, 3)]);
    t.mock.push(S.toggle(59, 0)); t.mock.push(S.toggle(58, 1));
    await until(async () => (await on().handleGetRequest()) === false);
  } finally { await t.done(); }
});

test('controller unreachable: No Response in Home, commands refused, Homebridge keeps running', async () => {
  const t = await setup();
  try {
    await t.mock.close();
    await until(() => !t.platform.client.connected);
    await sleep(50);
    await assert.rejects(t.ch('Inside Temperature', Service.TemperatureSensor, Ch.CurrentTemperature).handleGetRequest(),
      (e) => e === hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE || (e && e.hapStatus === hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE));
    await assert.rejects(t.ch('Reading Lights', Service.Lightbulb, Ch.On).handleSetRequest(true));
    assert.ok(t.log.lines.some((l) => /Lost connection|Cannot reach/.test(l)));
  } finally { t.platform.client.stop(); }
});

test('exclude by blind name', async () => {
  const t = await setup({ exclude: ['Power Screen'] });
  try {
    const names = Array.from(t.api.registered.values()).map((a) => a.displayName);
    assert.ok(!names.includes('Power Screen'));
    assert.ok(names.includes('Mid Blind'));
  } finally { await t.done(); }
});

test('include / exclude and battery tile option', async () => {
  const t = await setup({ exclude: ['Power Screen', 'MaxxAir Lid'], batteryChargeTile: false });
  try {
    const names = Array.from(t.api.registered.values()).map((a) => a.displayName);
    assert.ok(!names.includes('Power Screen') && !names.includes('MaxxAir Lid'));
    assert.equal(t.acc('House Battery').getService(Service.HumiditySensor), undefined);
  } finally { await t.done(); }
  const u = await setup({ include: ['lights'] });
  try {
    const names = Array.from(u.api.registered.values()).map((a) => a.displayName);
    assert.equal(names.length, 14, names.join(', '));
  } finally { await u.done(); }
});

test('0.4.6/0.4.7: blind switches get ConfiguredName; 0.4.7 uses full names ("All Blinds Up"); 0.4.6 bare "Up"/"Down" migrated; a rename is kept; UUIDs unchanged', async () => {
  const { FakePlatformAccessory } = require('./fake-homebridge');
  const { PLUGIN_NAME } = require('../src/platform');
  const blinds = ['All Blinds', 'Slide Door Blind', 'Rear Door Blind', 'Driver Rear Blind', 'Passenger Rear Blind', 'Mid Blind', 'Power Screen'];
  const cn = (svc) => { assert.ok(svc.testCharacteristic(Ch.ConfiguredName), svc.displayName + ' has ConfiguredName'); return svc.getCharacteristic(Ch.ConfiguredName).value; };
  const check = (t, name) => {
    const a = t.acc(name);
    const up = a.getServiceById(Service.Switch, 'up'), down = a.getServiceById(Service.Switch, 'down');
    assert.equal(cn(up), name + ' Up', name + ' up');
    assert.equal(cn(down), name + ' Down', name + ' down');
    assert.equal(up.getCharacteristic(Ch.Name).value, name + ' Up', name + ' up Name');
    assert.equal(down.getCharacteristic(Ch.Name).value, name + ' Down', name + ' down Name');
    assert.ok(!a.services.some((s) => s.UUID === Service.ServiceLabel.UUID), 'no ServiceLabel service added');
  };
  const fresh = await setup();
  let before;
  try {
    for (const n of blinds) check(fresh, n);
    before = new Map(Array.from(fresh.api.registered.values()).map((a) => [a.displayName, a.UUID]));
    assert.equal(fresh.api.registered.size, 35);
  } finally { await fresh.done(); }

  const keys = { 'All Blinds': 'blinds-all', 'Slide Door Blind': 'blind-36', 'Rear Door Blind': 'blind-40', 'Driver Rear Blind': 'blind-42', 'Passenger Rear Blind': 'blind-38', 'Mid Blind': 'blind-109', 'Power Screen': 'blind-30' };
  const mk = (withCN) => Object.entries(keys).map(([name, k]) => {
    const a = new FakePlatformAccessory(name, hap.uuid.generate(PLUGIN_NAME + ':' + k));
    a.context = { key: k };
    const up = a.addService(Service.Switch, 'Up', 'up').setCharacteristic(Ch.Name, 'Up');
    const down = a.addService(Service.Switch, 'Down', 'down').setCharacteristic(Ch.Name, 'Down');
    if (withCN) {
      up.addOptionalCharacteristic(Ch.ConfiguredName); up.setCharacteristic(Ch.ConfiguredName, 'Up');
      down.addOptionalCharacteristic(Ch.ConfiguredName); down.setCharacteristic(Ch.ConfiguredName, 'Down');
    }
    return a;
  });

  // upgrade from 0.4.5: cached switches have only Name, no ConfiguredName
  const old = mk(false);
  let t = await setup({}, (api, platform) => { for (const a of old) { api.registered.set(a.UUID, a); platform.configureAccessory(a); } });
  try {
    for (const n of blinds) { assert.ok(old.includes(t.acc(n)), n + ' reused'); check(t, n); }
    assert.equal(t.api.registered.size, 35);
  } finally { await t.done(); }

  // upgrade from 0.4.6: cached switches have ConfiguredName "Up" / "Down" (one lower-case), plus user renames and a blank
  const v46 = mk(true);
  const byName = (n) => v46.find((a) => a.displayName === n);
  byName('Rear Door Blind').getServiceById(Service.Switch, 'down').setCharacteristic(Ch.ConfiguredName, 'down');
  byName('Mid Blind').getServiceById(Service.Switch, 'up').setCharacteristic(Ch.ConfiguredName, 'Raise');
  byName('Power Screen').getServiceById(Service.Switch, 'down').setCharacteristic(Ch.ConfiguredName, '');
  t = await setup({}, (api, platform) => { for (const a of v46) { api.registered.set(a.UUID, a); platform.configureAccessory(a); } });
  try {
    for (const n of blinds) {
      const a = t.acc(n);
      assert.ok(v46.includes(a), n + ' reused cached accessory');
      assert.equal(a.UUID, before.get(n), n + ' UUID unchanged');
    }
    for (const n of blinds.filter((n) => n !== 'Mid Blind')) check(t, n);
    assert.equal(cn(t.acc('Mid Blind').getServiceById(Service.Switch, 'up')), 'Raise', 'rename kept');
    assert.equal(cn(t.acc('Mid Blind').getServiceById(Service.Switch, 'down')), 'Mid Blind Down');
    assert.equal(t.api.registered.size, 35);
    for (const [n, u] of before) assert.equal(t.api.registered.get(u) && t.api.registered.get(u).displayName, n, n + ' still registered with same UUID');
    assert.deepEqual(t.api.external.map((a) => a.displayName), ['RV A/C', 'Timberline']);
    assert.ok(!t.log.lines.some((l) => /not in required or optional/.test(l)), 'no HAP characteristic warnings');
  } finally { await t.done(); }
});
