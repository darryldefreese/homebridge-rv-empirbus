'use strict';
const { EventEmitter } = require('events');
const { Commands, ChannelState, convertValue, unitValue, familyFromCode } = require('./protocol');
const C = require('./catalog');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Live channel states plus the command rules from RV Remote's AppModel / RemoteCommands:
 * - switch:  momentary family -> one press+release only if the state differs (one press toggles);
 *            toggle family -> 17/0 action 3 (on) / 5 (off)
 * - tap (buttons, modes, cycles, setpoint +/-): toggle family -> 17/0 action 3 once;
 *            momentary family -> press, 150 ms, release
 * - dimmer:  17/3 level 0...1000; on/off through the paired toggle button
 * The family learned from live status frames beats the catalogue's channelType.
 * All frames go through one queue so a press/release pair is never interleaved with another command.
 */
class RVModel extends EventEmitter {
  constructor(client, opts = {}) {
    super();
    this.setMaxListeners(200);
    this.client = client;
    this.log = opts.log || { info() {}, warn() {}, debug() {}, error() {} };
    this.pressGapMs = opts.pressGapMs ?? 150;
    this.states = new Map();
    this.queue = Promise.resolve();
    this.connectedSince = null;
    this.disconnectedAt = Date.now();
    this.everConnected = false;
    if (client) {
      client.on('status', (u) => this.applyStatus(u));
      client.on('state', (s) => {
        if (s === 'connected') { this.connectedSince = Date.now(); this.everConnected = true; this.disconnectedAt = null; }
        else if (this.disconnectedAt === null) { this.disconnectedAt = Date.now(); this.connectedSince = null; }
        this.emit('connection', s);
      });
    }
  }

  applyStatus(u, now = Date.now()) {
    let st = this.states.get(u.id);
    if (!st) { st = new ChannelState(u.id); this.states.set(u.id, st); }
    st.apply(u, now);
    this.emit('update', u.id, st);
  }

  get connected() { return !!(this.client && this.client.connected); }

  /** Offline long enough that HomeKit should show "No Response". */
  isOffline(graceMs = 15000, now = Date.now()) {
    if (this.connected) return false;
    if (!this.everConnected) return true;
    return this.disconnectedAt !== null && now - this.disconnectedAt > graceMs;
  }

  state(id) { return this.states.get(id); }
  family(id) {
    const st = this.states.get(id);
    return (st && st.family) || familyFromCode(C.CHANNEL_TYPE[id]);
  }

  /** On and not flagged unavailable (AppModel.isOn). */
  isOn(id) { const st = this.states.get(id); return !!(st && st.on === true && !st.unavailable); }
  isAvailable(id) { const st = this.states.get(id); return !!(st && !st.unavailable); }

  /** OEM option gate: true installed, false not installed, null not known yet. */
  installed(id) {
    const gate = C.GATE_OF[id];
    if (gate === undefined) return true;
    const st = this.states.get(gate);
    if (!st || st.on === null) return null;
    return st.on === true;
  }

  /** Converted scalar: °C for temperatures, % for SOC, A, V (AppModel.number). */
  number(id, now = Date.now()) {
    const st = this.states.get(id);
    if (!st || st.rawValue === null || st.isEffectivelyUnavailable(now)) return null;
    const spec = C.UNITS[id];
    if (spec) return unitValue(st.rawValue, spec);
    return convertValue(st.rawValue, st.valueType ?? C.FORMAT_TYPE[id] ?? 0);
  }

  /** Setpoint channel 71 in °F (profile units: raw / 1000, °F). */
  setpointF() { return this.number(C.DASH.setpoint); }

  /** Cycle rows: the current option is the one display channel that is available (raw 0x80 bit). */
  currentOption(options) {
    return options.find((o) => { const st = this.states.get(o.id); return st ? !st.unavailable : false; }) || null;
  }

  // ---------- sending ----------

  _enqueue(fn) {
    const p = this.queue.then(fn, fn);
    this.queue = p.then(() => undefined, () => undefined);
    return p;
  }

  async _sendNow(frames) {
    if (!this.client) return false;
    for (let i = 0; i < frames.length; i++) {
      if (i > 0) await sleep(this.pressGapMs); // press -> release
      const ok = await this.client.send(frames[i]);
      if (!ok) { this.log.warn('[EmpirBus] Not connected. Command not sent.'); return false; }
    }
    return true;
  }

  sendFrames(frames) { return this._enqueue(() => this._sendNow(frames)); }

  pressRelease(id) { return this.sendFrames([Commands.momentary(id, true), Commands.momentary(id, false)]); }

  setSwitch(id, on) {
    if (this.family(id) === 'momentary') {
      const st = this.states.get(id);
      if (st && st.on === on) return Promise.resolve(true); // one press toggles (inferred)
      return this.pressRelease(id);
    }
    return this.sendFrames([Commands.toggle(id, on)]);
  }

  tap(id) {
    if (this.family(id) === 'toggle') return this.sendFrames([Commands.toggleAction(id)]);
    return this.pressRelease(id);
  }

  dim(id, level) { return this.sendFrames([Commands.dim(id, level)]); }

  /** Resolve true when pred() becomes true, false after timeoutMs. */
  waitFor(pred, timeoutMs) {
    if (pred()) return Promise.resolve(true);
    return new Promise((resolve) => {
      const onUpd = () => { if (pred()) { cleanup(); resolve(true); } };
      const t = setTimeout(() => { cleanup(); resolve(false); }, timeoutMs);
      const cleanup = () => { clearTimeout(t); this.removeListener('update', onUpd); };
      this.on('update', onUpd);
    });
  }

  /**
   * Step a cycle button (A/C fan speed 72, MaxxAir speed 50) until the wanted option is current.
   * RV Remote has a single "steps to the next setting" button, so we tap and wait for the
   * display channels to change, at most once per option.
   */
  async stepCycle(cycleId, options, wantedId, waitMs = 3000) {
    for (let i = 0; i <= options.length; i++) {
      const cur = this.currentOption(options);
      if (cur && cur.id === wantedId) return true;
      const before = cur ? cur.id : null;
      if (!(await this.tap(cycleId))) return false;
      const changed = await this.waitFor(() => { const c = this.currentOption(options); return (c ? c.id : null) !== before; }, waitMs);
      if (!changed) { this.log.warn('[EmpirBus] Cycle ' + cycleId + ' did not change after a tap; giving up.'); return false; }
    }
    const cur = this.currentOption(options);
    return !!(cur && cur.id === wantedId);
  }
}

module.exports = { RVModel, sleep };
