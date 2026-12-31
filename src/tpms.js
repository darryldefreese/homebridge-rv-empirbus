'use strict';
/**
 * Mercedes Sprinter TPMS warning sensors (0.4.9).
 *
 * Reads the latest sanitized Mercedes snapshot from the Pi's local rover API
 * (GET http://127.0.0.1:8582/api/mercedes by default) every 5 minutes and exposes five
 * HomeKit Leak Sensors: "Tire Pressure" (overall) plus one per corner.
 * "Leak detected" = the Sprinter reports a tire-pressure warning; otherwise "OK".
 * When the data is unavailable, the endpoint is down, or the snapshot is older than 26 h,
 * the sensors never report a leak: they show Status Fault and Status Active = false.
 * Read-only: this module never sends anything to Mercedes or the EmpirBus controller.
 */
const http = require('http');
const https = require('https');
const { URL } = require('url');

const DEFAULT_MERCEDES_URL = 'http://127.0.0.1:8582/api/mercedes';
const STALE_MS = 26 * 3600 * 1000;
const MAX_BODY = 512 * 1024;

const TPMS_DEFS = [
  { key: 'tpms-overall', name: 'Tire Pressure', type: 'tpms', group: 'tpms', corner: 'overall', channels: [] },
  { key: 'tpms-front-left', name: 'Tire Front Left', type: 'tpms', group: 'tpms', corner: 'fl', channels: [] },
  { key: 'tpms-front-right', name: 'Tire Front Right', type: 'tpms', group: 'tpms', corner: 'fr', channels: [] },
  { key: 'tpms-rear-left', name: 'Tire Rear Left', type: 'tpms', group: 'tpms', corner: 'rl', channels: [] },
  { key: 'tpms-rear-right', name: 'Tire Rear Right', type: 'tpms', group: 'tpms', corner: 'rr', channels: [] },
];

const norm = (k) => String(k).toLowerCase().replace(/[^a-z0-9]/g, '');

/** Collect every leaf in the JSON (depth-limited) as { key: normalized key, path, value, status }. */
function collectLeaves(obj, out = [], path = '', depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 6) return out;
  if (Array.isArray(obj)) { obj.forEach((v, i) => collectLeaves(v, out, path + '[' + i + ']', depth + 1)); return out; }
  for (const [k, v] of Object.entries(obj)) {
    const p = path ? path + '.' + k : k;
    if (v && typeof v === 'object' && !Array.isArray(v) && ('value' in v)) {
      out.push({ key: norm(k), path: p, value: v.value, status: typeof v.status === 'string' ? v.status : null });
    } else if (v && typeof v === 'object') {
      collectLeaves(v, out, p, depth + 1);
    } else {
      out.push({ key: norm(k), path: p, value: v, status: null });
    }
  }
  return out;
}

/** First leaf whose normalized key is in names (in priority order). */
function pick(leaves, names) {
  for (const n of names) {
    const hit = leaves.find((l) => l.key === n);
    if (hit) return hit;
  }
  return null;
}

const MISSING_STATUS = /NOT_AVAILABLE|NOT_RECEIVED|INVALID|NOT_VALID/i;
const MISSING_VALUE = /^(|none|null|unknown|n\/?a|not_?available|not_?received|invalid|-+)$/i;

/** null = missing/unknown, false = OK ("no warning" style), true = warning. */
function warningOf(leaf) {
  if (!leaf) return null;
  if (leaf.status && MISSING_STATUS.test(leaf.status)) return null;
  const v = leaf.value;
  if (v === null || v === undefined) return null;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  const s = String(v).trim();
  if (MISSING_VALUE.test(s)) return null;
  const low = s.toLowerCase().replace(/[_\-]+/g, ' ');
  if (/^(false|ok|normal|0|inactive|off)$/.test(low)) return false;
  if (/^(true|1)$/.test(low)) return true;
  // "no warning", "TIRE_MARKER_NO_WARNING", "TIREWARNINGLAMP_NO_COMBI_MESSAGE", "no message" = OK.
  if (/\bno\b.*\b(warning|message|combi)\b/.test(low) || /\bnowarning\b/.test(low)) return false;
  return true;
}

/** Offset (ms) of America/New_York at instant t. */
function etOffsetMs(t) {
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(t));
    const g = (k) => Number(parts.find((x) => x.type === k).value);
    return Date.UTC(g('year'), g('month') - 1, g('day'), g('hour'), g('minute'), g('second')) - Math.floor(t / 1000) * 1000;
  } catch (e) { return -5 * 3600 * 1000; }
}

/**
 * Parse a timestamp. The rover API writes ET wall-clock strings without an offset
 * ("2026-12-30 19:45:09", meaning America/New_York); those are read as ET regardless of the host time zone.
 */
function parseTime(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number' || /^\d+(\.\d+)?$/.test(String(v))) {
    let n = Number(v);
    if (n > 1e12) n = n; else if (n > 1e9) n *= 1000; else return null;
    return Number.isFinite(n) ? n : null;
  }
  let s = String(v).trim();
  const naive = s.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)(?:\.\d+)?(?:\s*(ET|EST|EDT))?$/i);
  if (naive) {
    const wall = Date.parse(naive[1] + 'T' + naive[2] + 'Z');
    if (!Number.isFinite(wall)) return null;
    // wall = ET clock read as UTC; subtract the ET offset at that instant (two passes for DST edges).
    let t = wall - etOffsetMs(wall);
    t = wall - etOffsetMs(t);
    return t;
  }
  s = s.replace(' ', 'T');
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

const SNAPSHOT_TIME_KEYS = [
  'fetchedatet', 'fetchedat', 'snapshotat', 'snapshotatet', 'snapshottimeet', 'snapshottime', 'polledat', 'polledatet',
  'lastpollet', 'lastpoll', 'lastpollat', 'retrievedat', 'retrievedatet', 'readatet', 'readat', 'updatedatet', 'updatedat',
  'generatedat', 'generatedatet', 'asof', 'asofet', 'lastsuccesset', 'lastsuccess', 'lastsuccessat', 'refreshedat', 'refreshedatet',
  'timestampet', 'timestamp',
];
const TPMS_TIME_KEYS = ['tpmstimestampet', 'tpmstimestamp', 'tiretimestampet'];

const CORNER_KEYS = {
  fl: ['tiremarkerfl', 'markerfl', 'tiremarkerfrontleft', 'markerfrontleft', 'tirefl', 'tpmsfl', 'frontleft', 'tirewarningfl', 'tirewarningfrontleft'],
  fr: ['tiremarkerfr', 'markerfr', 'tiremarkerfrontright', 'markerfrontright', 'tirefr', 'tpmsfr', 'frontright', 'tirewarningfr', 'tirewarningfrontright'],
  rl: ['tiremarkerrl', 'markerrl', 'tiremarkerrearleft', 'markerrearleft', 'tirerl', 'tpmsrl', 'rearleft', 'tirewarningrl', 'tirewarningrearleft'],
  rr: ['tiremarkerrr', 'markerrr', 'tiremarkerrearright', 'markerrearright', 'tirerr', 'tpmsrr', 'rearright', 'tirewarningrr', 'tirewarningrearright'],
};
const LAMP_KEYS = ['tirewarninglamp', 'warninglamp', 'tirewarninglamps', 'tirewarninglampstatus'];
const RDK_KEYS = ['tirewarningrdk', 'warningrdk', 'tirewarningsrdk', 'tirewarningrdkstatus'];
const ANY_KEYS = ['tpmsanywarning', 'anywarning', 'tpmswarning', 'anytirewarning', 'tirewarningany'];

/**
 * Interpret a snapshot.
 * Returns { state: 'ok'|'unavailable'|'stale', reason, tires: { overall, fl, fr, rl, rr } (true = warning), ageMs }.
 */
function interpretSnapshot(body, now = Date.now(), staleMs = STALE_MS) {
  const bad = (reason) => ({ state: 'unavailable', reason, tires: null, ageMs: null });
  if (!body || typeof body !== 'object') return bad('empty response');
  if (body.ok === false || body.available === false || body.success === false) {
    return bad('endpoint reports no data' + (typeof body.error === 'string' ? ' (' + body.error.slice(0, 80) + ')' : ''));
  }
  const leaves = collectLeaves(body);
  const tires = {};
  for (const c of Object.keys(CORNER_KEYS)) tires[c] = warningOf(pick(leaves, CORNER_KEYS[c]));
  const lamp = warningOf(pick(leaves, LAMP_KEYS));
  const rdk = warningOf(pick(leaves, RDK_KEYS));
  const any = warningOf(pick(leaves, ANY_KEYS));
  const corners = ['fl', 'fr', 'rl', 'rr'].map((c) => tires[c]);
  const overallParts = [any, lamp, rdk, ...corners];
  if (overallParts.every((x) => x === null)) return bad('no TPMS fields in response');
  tires.overall = overallParts.some((x) => x === true) ? true : (overallParts.some((x) => x === false) ? false : null);

  // Freshness: prefer when the snapshot was fetched; fall back to the TPMS measurement time.
  let ts = null;
  const snapLeaf = pick(leaves, SNAPSHOT_TIME_KEYS);
  if (snapLeaf) ts = parseTime(snapLeaf.value);
  if (ts === null) { const t = pick(leaves, TPMS_TIME_KEYS); if (t) ts = parseTime(t.value); }
  let ageMs = null;
  if (ts !== null) {
    ageMs = now - ts;
    if (ageMs > staleMs) return { state: 'stale', reason: 'snapshot older than 26 h', tires: null, ageMs };
  }
  const staleFlag = pick(leaves, ['stale', 'tpmsstale', 'isstale']);
  if (staleFlag && (staleFlag.value === true || String(staleFlag.value).toLowerCase() === 'true')) {
    return { state: 'stale', reason: 'endpoint marks the snapshot stale', tires: null, ageMs };
  }
  return { state: 'ok', reason: null, tires, ageMs };
}

/** GET JSON with a timeout. Resolves { status, body } or rejects. */
function getJson(url, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (e) { reject(new Error('bad URL')); return; }
    const lib = u.protocol === 'https:' ? https : u.protocol === 'http:' ? http : null;
    if (!lib) { reject(new Error('unsupported URL protocol')); return; }
    const req = lib.get(u, { headers: { Accept: 'application/json' } }, (res) => {
      let size = 0; const chunks = [];
      res.on('data', (c) => { size += c.length; if (size > MAX_BODY) { req.destroy(new Error('response too large')); return; } chunks.push(c); });
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let body = null;
        try { body = JSON.parse(text); } catch (e) { /* not JSON */ }
        resolve({ status: res.statusCode, body });
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

/** Polls the endpoint and tells the TPMS handlers. Logs at most once per state change. */
class TpmsPoller {
  constructor(platform, opts = {}) {
    this.p = platform;
    this.log = platform.log;
    this.url = platform.cfg.mercedesUrl;
    this.intervalMs = platform.cfg.tpmsPollMs;
    this.staleMs = opts.staleMs || STALE_MS;
    this.now = opts.now || (() => Date.now());
    this.listeners = new Set();
    this.timer = null;
    this.stopped = false;
    this.lastLogKey = null;
    this.current = { state: 'pending', reason: 'not polled yet', tires: null, ageMs: null };
  }

  onChange(fn) { this.listeners.add(fn); }
  offChange(fn) { this.listeners.delete(fn); }

  start() {
    this.stopped = false;
    this.poll();
    this.timer = setInterval(() => this.poll(), this.intervalMs);
    if (this.timer.unref) this.timer.unref();
  }

  stop() { this.stopped = true; if (this.timer) clearInterval(this.timer); this.timer = null; }

  async poll() {
    let result;
    try {
      const { status, body } = await getJson(this.url, 5000);
      if (status !== 200) result = { state: 'unavailable', reason: 'endpoint returned HTTP ' + status, tires: null, ageMs: null };
      else if (body === null) result = { state: 'unavailable', reason: 'endpoint returned invalid JSON', tires: null, ageMs: null };
      else result = interpretSnapshot(body, this.now(), this.staleMs);
    } catch (e) {
      result = { state: 'unavailable', reason: 'endpoint unreachable (' + (e && (e.code || e.message) || e) + ')', tires: null, ageMs: null };
    }
    if (this.stopped) return result;
    this.current = result;
    this.logState(result);
    for (const fn of this.listeners) { try { fn(result); } catch (e) { this.log.debug('[TPMS] listener: ' + e); } }
    return result;
  }

  logState(r) {
    const key = r.state === 'ok' ? 'ok:' + JSON.stringify(r.tires) : r.state + ':' + r.reason;
    if (key === this.lastLogKey) return;
    this.lastLogKey = key;
    if (r.state === 'ok') {
      const t = r.tires;
      const w = (v) => (v === true ? 'WARNING' : v === false ? 'OK' : 'unknown');
      this.log.info('[TPMS] Mercedes tire data OK: Tire Pressure ' + w(t.overall) + ', Front Left ' + w(t.fl) + ', Front Right ' + w(t.fr) +
        ', Rear Left ' + w(t.rl) + ', Rear Right ' + w(t.rr) + '.');
    } else {
      this.log.warn('[TPMS] Mercedes tire data ' + r.state + ': ' + r.reason + '. Tire sensors show a fault (no leak) until data returns.');
    }
  }
}

module.exports = { TPMS_DEFS, DEFAULT_MERCEDES_URL, STALE_MS, interpretSnapshot, warningOf, parseTime, getJson, TpmsPoller };

const { Base } = require('./accessories');

/** One Leak Sensor: "Tire Pressure" (overall) or one corner. */
class TpmsSensor extends Base {
  constructor(p, a, def) {
    super(p, a, def);
    // Base listens to the EmpirBus model; TPMS data comes from the Pi API instead.
    this.model.removeListener('update', this._onUpdate);
    this.model.removeListener('connection', this._onConn);
    this.svc = this.service(this.S.LeakSensor, def.name);
    for (const c of [this.Ch.StatusActive, this.Ch.StatusFault]) {
      if (!this.svc.testCharacteristic(c)) this.svc.addOptionalCharacteristic(c);
    }
    // Manufacturer/model: this data comes from the Sprinter, not the EmpirBus controller.
    const info = a.getService(this.S.AccessoryInformation);
    if (info) info.setCharacteristic(this.Ch.Manufacturer, 'Mercedes-Benz').setCharacteristic(this.Ch.Model, 'Sprinter TPMS (via Pi API)');
    this.svc.getCharacteristic(this.Ch.LeakDetected).onGet(() => this.values().leak);
    this.svc.getCharacteristic(this.Ch.StatusActive).onGet(() => this.values().active);
    this.svc.getCharacteristic(this.Ch.StatusFault).onGet(() => this.values().fault);
    this.prune();
    this._onTpms = () => this.refresh();
    if (p.tpms) p.tpms.onChange(this._onTpms);
    this.refresh();
  }

  /** Current characteristic values. Never reports a leak unless the data is good. */
  values() {
    const L = this.Ch.LeakDetected, F = this.Ch.StatusFault;
    const cur = this.p.tpms ? this.p.tpms.current : null;
    const v = cur && cur.state === 'ok' && cur.tires ? cur.tires[this.def.corner] : null;
    if (v === true || v === false) return { leak: v ? L.LEAK_DETECTED : L.LEAK_NOT_DETECTED, active: true, fault: F.NO_FAULT };
    return { leak: L.LEAK_NOT_DETECTED, active: false, fault: F.GENERAL_FAULT };
  }

  refresh() {
    const v = this.values();
    this.upd(this.svc, this.Ch.LeakDetected, v.leak);
    this.upd(this.svc, this.Ch.StatusActive, v.active);
    this.upd(this.svc, this.Ch.StatusFault, v.fault);
  }

  dispose() {
    super.dispose();
    if (this.p.tpms) this.p.tpms.offChange(this._onTpms);
  }
}

module.exports.TpmsSensor = TpmsSensor;
