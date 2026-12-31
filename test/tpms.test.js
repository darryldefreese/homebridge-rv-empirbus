'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { makeApi, makeLog, hap, FakePlatformAccessory } = require('./fake-homebridge');
const { MockController } = require('./mock-controller');
const { seed } = require('./coach');
const { RVEmpirBusPlatform, PLUGIN_NAME, normalizeConfig } = require('../src/platform');
const { interpretSnapshot, TPMS_DEFS, DEFAULT_MERCEDES_URL } = require('../src/tpms');

const { Service, Characteristic: Ch } = hap;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (pred, ms = 6000) => { const t0 = Date.now(); while (!(await pred())) { if (Date.now() - t0 > ms) throw new Error('timeout'); await sleep(20); } };

const NAMES = ['Tire Pressure', 'Tire Front Left', 'Tire Front Right', 'Tire Rear Left', 'Tire Rear Right'];
const KEYS = ['tpms-overall', 'tpms-front-left', 'tpms-front-right', 'tpms-rear-left', 'tpms-rear-right'];

function snapshot(over = {}) {
  return Object.assign({
    ok: true,
    fetched_at_et: new Date(Date.now() - 5 * 60000).toISOString(),
    tire_warning_lamp: 'no message',
    tire_warning_rdk: 'no warning',
    tire_sensor_available: 'all sensors located',
    tire_marker_fl: 'no warning',
    tire_marker_fr: 'no warning',
    tire_marker_rl: 'no warning',
    tire_marker_rr: 'no warning',
    tpms_any_warning: false,
    tpms_timestamp_et: '2026-12-23T15:48:12-05:00',
  }, over);
}

async function fakeApi(initial) {
  const state = { body: initial, status: 200, hits: 0, raw: null };
  const srv = http.createServer((req, res) => {
    state.hits++;
    res.writeHead(state.status, { 'Content-Type': 'application/json' });
    res.end(state.raw !== null ? state.raw : JSON.stringify(state.body));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  state.url = 'http://127.0.0.1:' + srv.address().port + '/api/mercedes';
  state.close = () => new Promise((r) => srv.close(r));
  return state;
}

async function setup(extra = {}, before = null) {
  const mock = new MockController({ heartbeatMs: 300 });
  await mock.ready;
  seed(mock);
  const api = makeApi();
  const log = makeLog();
  const platform = new RVEmpirBusPlatform(log, Object.assign({ platform: 'RVEmpirBus', url: mock.url, offlineGraceSeconds: 0 }, extra), api);
  if (before) before(api, platform);
  api.emit('didFinishLaunching');
  await until(() => platform.client.connected);
  await until(() => platform.gatesSettled);
  const acc = (name) => Array.from(api.registered.values()).find((a) => a.displayName === name);
  const done = async () => { api.emit('shutdown'); platform.client.stop(); await mock.close(); };
  return { mock, api, log, platform, acc, done };
}

const leak = async (t, name) => t.acc(name).getService(Service.LeakSensor).getCharacteristic(Ch.LeakDetected).handleGetRequest();
const fault = async (t, name) => t.acc(name).getService(Service.LeakSensor).getCharacteristic(Ch.StatusFault).handleGetRequest();
const active = async (t, name) => t.acc(name).getService(Service.LeakSensor).getCharacteristic(Ch.StatusActive).handleGetRequest();
const tpmsLogs = (t) => t.log.lines.filter((l) => l.includes('[TPMS]'));

test('0.4.9 config: TPMS on by default, default URL is the local rover API, can be disabled, bad URL falls back', () => {
  const d = normalizeConfig({});
  assert.equal(d.tpmsSensors, true);
  assert.equal(d.mercedesUrl, DEFAULT_MERCEDES_URL);
  assert.equal(DEFAULT_MERCEDES_URL, 'http://127.0.0.1:8582/api/mercedes');
  assert.equal(d.tpmsPollMs, 5 * 60000);
  assert.equal(normalizeConfig({ tpmsSensors: false }).tpmsSensors, false);
  assert.equal(normalizeConfig({ mercedesUrl: 'ftp://x' }).mercedesUrl, DEFAULT_MERCEDES_URL);
  assert.equal(normalizeConfig({ mercedesUrl: ' http://127.0.0.1:9999/api/mercedes ' }).mercedesUrl, 'http://127.0.0.1:9999/api/mercedes');
  assert.deepEqual(TPMS_DEFS.map((x) => x.name), NAMES);
});

test('0.4.9 parser: OK strings, warnings, raw Mercedes enum names, nested {value,status}, booleans', () => {
  const now = Date.now();
  let r = interpretSnapshot(snapshot(), now);
  assert.equal(r.state, 'ok');
  assert.deepEqual(r.tires, { fl: false, fr: false, rl: false, rr: false, overall: false });

  r = interpretSnapshot(snapshot({ tire_marker_fr: 'soft warning' }), now);
  assert.equal(r.tires.fr, true); assert.equal(r.tires.fl, false); assert.equal(r.tires.overall, true, 'a corner warning trips the overall sensor');

  r = interpretSnapshot(snapshot({ tire_marker_rr: 'deflation warning' }), now);
  assert.equal(r.tires.rr, true);

  r = interpretSnapshot(snapshot({ tpms_any_warning: true }), now);
  assert.equal(r.tires.overall, true);

  r = interpretSnapshot(snapshot({ tire_warning_lamp: 'warning' }), now);
  assert.equal(r.tires.overall, true, 'warning lamp trips overall');

  r = interpretSnapshot(snapshot({ tire_warning_rdk: 'low pressure' }), now);
  assert.equal(r.tires.overall, true, 'RDK warning trips overall');

  // Raw Mercedes attribute names and enum values, wrapped like the websocket snapshot.
  r = interpretSnapshot({
    fetched_at: new Date(now - 1000).toISOString(),
    attributes: {
      tirewarninglamp: { value: 'TIREWARNINGLAMP_NO_COMBI_MESSAGE', status: 'VALUE_VALID' },
      tirewarningsrdk: { value: 'TIREWARNINGSRDK_NO_WARNING', status: 'VALUE_VALID' },
      tire_marker_front_left: { value: 'TIRE_MARKER_NO_WARNING', status: 'VALUE_VALID' },
      tire_marker_front_right: { value: 'TIRE_MARKER_SOFT_WARNING', status: 'VALUE_VALID' },
      tire_marker_rear_left: { value: 'TIRE_MARKER_NO_WARNING', status: 'VALUE_VALID' },
      tire_marker_rear_right: { value: 'TIRE_MARKER_NO_WARNING', status: 'VALUE_NOT_RECEIVED' },
    },
  }, now);
  assert.equal(r.state, 'ok');
  assert.deepEqual(r.tires, { fl: false, fr: true, rl: false, rr: null, overall: true });

  // Freshness uses the fetch time, not the (possibly days-old, parked) TPMS measurement time.
  r = interpretSnapshot(snapshot({ tpms_timestamp_et: new Date(now - 5 * 86400000).toISOString() }), now);
  assert.equal(r.state, 'ok');
});

test('0.4.9 parser: unavailable / stale never yield tire states', () => {
  const now = Date.now();
  assert.equal(interpretSnapshot({ ok: false, error: 'not found' }, now).state, 'unavailable');
  assert.equal(interpretSnapshot({ ok: true, fuel_percent: 42 }, now).state, 'unavailable', 'no TPMS fields');
  assert.equal(interpretSnapshot(null, now).state, 'unavailable');
  assert.equal(interpretSnapshot(snapshot({ fetched_at_et: new Date(now - 27 * 3600000).toISOString() }), now).state, 'stale');
  assert.equal(interpretSnapshot(snapshot({ fetched_at_et: new Date(now - 25 * 3600000).toISOString() }), now).state, 'ok');
  assert.equal(interpretSnapshot(snapshot({ stale: true }), now).state, 'stale');
  // No fetch time: fall back to the TPMS timestamp.
  const s = snapshot({ tpms_timestamp_et: new Date(now - 30 * 3600000).toISOString() });
  delete s.fetched_at_et;
  assert.equal(interpretSnapshot(s, now).state, 'stale');
});

test('0.4.9: five TPMS Leak Sensors registered with stable UUIDs; all OK when the Sprinter reports no warning; existing UUIDs unchanged', async () => {
  const api0 = await fakeApi(snapshot());
  const t = await setup({ mercedesUrl: api0.url });
  try {
    await until(() => t.platform.tpms.current.state === 'ok');
    const names = Array.from(t.api.registered.values()).map((a) => a.displayName);
    assert.equal(names.length, 35);
    for (let i = 0; i < NAMES.length; i++) {
      const a = t.acc(NAMES[i]);
      assert.ok(a, NAMES[i]);
      assert.equal(a.UUID, hap.uuid.generate(PLUGIN_NAME + ':' + KEYS[i]), NAMES[i] + ' deterministic UUID');
      assert.ok(a.getService(Service.LeakSensor), NAMES[i] + ' is a LeakSensor');
      assert.equal(await leak(t, NAMES[i]), Ch.LeakDetected.LEAK_NOT_DETECTED);
      assert.equal(await fault(t, NAMES[i]), Ch.StatusFault.NO_FAULT);
      assert.equal(await active(t, NAMES[i]), true);
    }
    assert.ok(tpmsLogs(t).some((l) => /Mercedes tire data OK: Tire Pressure OK/.test(l)), tpmsLogs(t).join(' | '));
    assert.ok(!t.log.lines.some((l) => /not in required or optional/.test(l)), 'no HAP characteristic warnings');
  } finally { await t.done(); await api0.close(); }
});

test('0.4.9: a corner warning shows Leak Detected on that corner and on Tire Pressure; clears on the next poll', async () => {
  const api0 = await fakeApi(snapshot());
  const t = await setup({ mercedesUrl: api0.url });
  try {
    await until(() => t.platform.tpms.current.state === 'ok');
    api0.body = snapshot({ tire_marker_rl: 'hard warning', tpms_any_warning: true });
    await t.platform.tpms.poll();
    assert.equal(await leak(t, 'Tire Rear Left'), Ch.LeakDetected.LEAK_DETECTED);
    assert.equal(await leak(t, 'Tire Pressure'), Ch.LeakDetected.LEAK_DETECTED);
    assert.equal(await leak(t, 'Tire Front Left'), Ch.LeakDetected.LEAK_NOT_DETECTED);
    assert.equal(await leak(t, 'Tire Rear Right'), Ch.LeakDetected.LEAK_NOT_DETECTED);
    assert.equal(await fault(t, 'Tire Rear Left'), Ch.StatusFault.NO_FAULT);
    api0.body = snapshot();
    await t.platform.tpms.poll();
    assert.equal(await leak(t, 'Tire Rear Left'), Ch.LeakDetected.LEAK_NOT_DETECTED);
    assert.equal(await leak(t, 'Tire Pressure'), Ch.LeakDetected.LEAK_NOT_DETECTED);
  } finally { await t.done(); await api0.close(); }
});

test('0.4.9: endpoint down / 404 / stale / invalid JSON: no leak, StatusFault + inactive, logged once per state change; EmpirBus accessories unaffected', async () => {
  const api0 = await fakeApi(snapshot({ tire_marker_fl: 'soft warning' }));
  const t = await setup({ mercedesUrl: api0.url });
  try {
    await until(() => t.platform.tpms.current.state === 'ok');
    assert.equal(await leak(t, 'Tire Front Left'), Ch.LeakDetected.LEAK_DETECTED);

    api0.status = 404; api0.body = { ok: false, error: 'not found' };
    await t.platform.tpms.poll();
    await t.platform.tpms.poll();
    await t.platform.tpms.poll();
    for (const n of NAMES) {
      assert.equal(await leak(t, n), Ch.LeakDetected.LEAK_NOT_DETECTED, n + ' no leak while unavailable');
      assert.equal(await fault(t, n), Ch.StatusFault.GENERAL_FAULT, n + ' fault');
      assert.equal(await active(t, n), false, n + ' inactive');
    }
    assert.equal(tpmsLogs(t).filter((l) => /unavailable/.test(l)).length, 1, 'logged once: ' + tpmsLogs(t).join(' | '));

    api0.status = 200; api0.raw = 'not json';
    await t.platform.tpms.poll();
    assert.equal(await fault(t, 'Tire Pressure'), Ch.StatusFault.GENERAL_FAULT);

    api0.raw = null; api0.body = snapshot({ fetched_at_et: new Date(Date.now() - 30 * 3600000).toISOString(), tire_marker_fl: 'soft warning' });
    await t.platform.tpms.poll();
    assert.equal(t.platform.tpms.current.state, 'stale');
    assert.equal(await leak(t, 'Tire Front Left'), Ch.LeakDetected.LEAK_NOT_DETECTED, 'stale warning is not reported as a leak');
    assert.equal(await fault(t, 'Tire Front Left'), Ch.StatusFault.GENERAL_FAULT);

    // EmpirBus accessories still work.
    const light = t.acc('Ceiling Lights').getService(Service.Lightbulb).getCharacteristic(Ch.On);
    assert.equal(typeof (await light.handleGetRequest()), 'boolean');

    // Recovery.
    api0.body = snapshot();
    await t.platform.tpms.poll();
    assert.equal(await fault(t, 'Tire Front Left'), Ch.StatusFault.NO_FAULT);
    assert.equal(await active(t, 'Tire Front Left'), true);
  } finally { await t.done(); await api0.close(); }

  // Nothing listening at all.
  const t2 = await setup({ mercedesUrl: api0.url });
  try {
    await until(() => t2.platform.tpms.current.state === 'unavailable');
    for (const n of NAMES) {
      assert.equal(await leak(t2, n), Ch.LeakDetected.LEAK_NOT_DETECTED);
      assert.equal(await fault(t2, n), Ch.StatusFault.GENERAL_FAULT);
    }
    assert.equal(t2.api.registered.size, 35);
  } finally { await t2.done(); }
});

test('0.4.9: tpmsSensors false publishes no TPMS sensors and removes cached ones; EmpirBus accessories keep their UUIDs', async () => {
  const api0 = await fakeApi(snapshot());
  const withTpms = await setup({ mercedesUrl: api0.url });
  let before;
  try { before = new Map(Array.from(withTpms.api.registered.values()).map((a) => [a.displayName, a.UUID])); } finally { await withTpms.done(); }
  const cached = KEYS.map((k, i) => { const a = new FakePlatformAccessory(NAMES[i], hap.uuid.generate(PLUGIN_NAME + ':' + k)); a.addService(Service.LeakSensor, NAMES[i]); a.context = { key: k }; return a; });
  const t = await setup({ mercedesUrl: api0.url, tpmsSensors: false }, (api, platform) => { for (const a of cached) { api.registered.set(a.UUID, a); platform.configureAccessory(a); } });
  try {
    assert.equal(t.platform.tpms, null);
    assert.equal(t.api.registered.size, 30);
    for (const a of cached) assert.ok(!t.api.registered.has(a.UUID), a.displayName + ' removed');
    for (const [n, u] of before) if (!NAMES.includes(n)) assert.equal(t.api.registered.get(u) && t.api.registered.get(u).displayName, n, n + ' UUID unchanged');
    assert.equal(api0.hits, 1, 'no polling when disabled');
  } finally { await t.done(); await api0.close(); }
});

test('0.4.9: upgrade from 0.4.8 adds the 5 TPMS sensors and keeps every existing accessory UUID; re-upgrade reuses the TPMS UUIDs', async () => {
  const api0 = await fakeApi(snapshot());
  const old = await setup({ tpmsSensors: false });
  let cachedOld;
  try { cachedOld = Array.from(old.api.registered.values()); assert.equal(cachedOld.length, 30); } finally { await old.done(); }
  const t = await setup({ mercedesUrl: api0.url }, (api, platform) => { for (const a of cachedOld) { api.registered.set(a.UUID, a); platform.configureAccessory(a); } });
  let tpmsUuids;
  try {
    assert.equal(t.api.registered.size, 35);
    for (const a of cachedOld) assert.ok(t.platform.cached.get(a.UUID) === a, a.displayName + ' reused');
    const added = t.log.lines.filter((l) => l.includes('] Added '));
    assert.ok(added.some((l) => /Tire Pressure, Tire Front Left, Tire Front Right, Tire Rear Left, Tire Rear Right$/.test(l)), added.join(' | '));
    assert.ok(!t.log.lines.some((l) => l.includes('] Removed ') && !/Driver Front Blind$/.test(l)), 'no unexpected removals');
    tpmsUuids = NAMES.map((n) => t.acc(n).UUID);
  } finally { await t.done(); }

  const again = await setup({ mercedesUrl: api0.url }, (api, platform) => {
    for (const a of cachedOld) platform.configureAccessory(a);
    KEYS.forEach((k, i) => { const a = new FakePlatformAccessory(NAMES[i], tpmsUuids[i]); a.addService(Service.LeakSensor, NAMES[i]); platform.configureAccessory(a); });
  });
  try {
    assert.deepEqual(tpmsUuids.map((u) => again.platform.cached.has(u)), [true, true, true, true, true], 'TPMS accessories reused from cache');
    assert.deepEqual(NAMES.map((n) => Array.from(again.platform.cached.values()).find((a) => a.displayName === n).UUID), tpmsUuids);
    assert.ok(!again.log.lines.some((l) => l.includes('] Added ') && !l.includes('Driver Front Blind')), 'no TPMS accessory re-added: ' + again.log.lines.filter((l) => l.includes('] Added ')).join(' | '));
  } finally { await again.done(); await api0.close(); }
});

test('0.4.9: real /api/mercedes shape (nested tpms, ET wall-clock timestamps, stale flag) parses as OK', () => {
  // Shape served by rv-rover-logger /api/mercedes (identifiers and location omitted).
  const live = {
    ok: true, timestamp_et: '2026-12-30 19:45:09', model: 'Sprinter',
    fuel: { pct: 42, timestamp_et: '2026-12-23 15:48:12' },
    doors: { locked: true, timestamp_et: '2026-12-30 13:48:40' },
    tpms: { any_warning: false, warning_lamp: 'NO_COMBI_MESSAGE', warning_rdk: 'NO_WARNING', sensor_available: 'ALL_LOCATED',
      marker_fl: 'NO_WARNING', marker_fr: 'NO_WARNING', marker_rl: 'NO_WARNING', marker_rr: 'NO_WARNING', timestamp_et: '2026-12-23 15:48:12' },
    age_s: 755, stale: false,
    weather: { timestamp_et: '2026-12-30 19:45:10', outside_temp_f: 37.8 },
  };
  const now = Date.parse('2026-12-30T19:57:43-05:00');
  let r = interpretSnapshot(live, now);
  assert.equal(r.state, 'ok');
  assert.deepEqual(r.tires, { fl: false, fr: false, rl: false, rr: false, overall: false });
  assert.ok(Math.abs(r.ageMs - 754000) < 1500, 'age from top-level snapshot timestamp_et, not the Dec 23 TPMS measurement: ' + r.ageMs);

  r = interpretSnapshot(Object.assign({}, live, { tpms: Object.assign({}, live.tpms, { marker_rr: 'SOFT_WARNING', any_warning: true }) }), now);
  assert.equal(r.tires.rr, true); assert.equal(r.tires.overall, true); assert.equal(r.tires.fl, false);

  r = interpretSnapshot(Object.assign({}, live, { tpms: Object.assign({}, live.tpms, { warning_lamp: 'LOW_PRESSURE' }) }), now);
  assert.equal(r.tires.overall, true);

  assert.equal(interpretSnapshot(Object.assign({}, live, { stale: true }), now).state, 'stale', 'endpoint stale flag (>9 h) honored');
  assert.equal(interpretSnapshot(Object.assign({}, live, { timestamp_et: '2026-12-29 17:00:00' }), now).state, 'stale', '>26 h');
  assert.equal(interpretSnapshot(Object.assign({}, live, { timestamp_et: '2026-12-29 19:00:00' }), now).state, 'ok', '<26 h');
  // Summer (EDT, UTC-4).
  assert.equal(new Date(require('../src/tpms').parseTime('2026-07-30 19:45:09')).toISOString(), '2026-07-30T23:45:09.000Z');
});
