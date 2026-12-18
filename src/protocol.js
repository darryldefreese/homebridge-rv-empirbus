'use strict';
/**
 * Garmin WDU / EmpirBus WebSocket protocol, ported from RV Remote's EmpirBusKit
 * (Frame.swift, Commands.swift, Status.swift, Session.swift, Motor.swift, ValueFormatter.swift).
 * Pure functions and small state machines only (no I/O), so they are unit-tested directly.
 */

const MessageType = Object.freeze({
  mfdStatus: 16, // controller -> client: channel status
  mfdControl: 17, // client -> controller: channel command
  channelInfo: 32,
  channelCmd: 33,
  systemCmd: 48, // cmd 5 = WDU heartbeat (needs ack)
  systemReq: 49,
  systemWrite: 50,
  syncCmd: 64,
  alertManagement: 81,
  nmeaMsg: 82,
  subscriptionRequest: 96,
  clientControlCommand: 112,
  acknowledgement: 128,
});

/** A frame: { messageType, messageCmd, size, data: number[] } */
function frame(messageType, messageCmd, data) {
  return { messageType, messageCmd, size: data.length, data: data.slice() };
}

class FrameCodecError extends Error {}

/** Parse a text frame. Tolerates extra keys (e.g. extradata) and numeric strings, like FrameCodec.decode. */
function decodeFrame(text) {
  let obj;
  try { obj = JSON.parse(text); } catch (e) { throw new FrameCodecError('notJSONObject'); }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new FrameCodecError('notJSONObject');
  const int = (k) => {
    const v = obj[k];
    if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v);
    if (typeof v === 'string' && /^-?\d+$/.test(v.trim())) return parseInt(v, 10);
    throw new FrameCodecError('missingField(' + k + ')');
  };
  const messageType = int('messagetype');
  const messageCmd = int('messagecmd');
  const arr = Array.isArray(obj.data) ? obj.data : [];
  const data = arr.filter((x) => typeof x === 'number').map((x) => Math.trunc(x));
  let size;
  try { size = int('size'); } catch (e) { size = data.length; }
  return { messageType, messageCmd, size, data };
}

/** Serialize in the same field order the Garmin web client (and RV Remote) uses. */
function encodeFrame(f) {
  return '{"messagetype":' + f.messageType + ',"messagecmd":' + f.messageCmd + ',"size":' + f.size +
    ',"data":[' + f.data.join(',') + ']}';
}

const LE = {
  u16: (v) => [v & 0xff, (v >> 8) & 0xff],
  readU16: (d, at) => (d.length >= at + 2 ? ((d[at] & 0xff) | ((d[at + 1] & 0xff) << 8)) : null),
  readI32: (d, at) => {
    if (d.length < at + 4) return null;
    const u = ((d[at] & 0xff) | ((d[at + 1] & 0xff) << 8) | ((d[at + 2] & 0xff) << 16) | ((d[at + 3] & 0xff) << 24));
    return u | 0; // signed 32-bit
  },
};

const Commands = {
  toggleOn: 3,
  toggleOff: 5,
  subscribe(ids) {
    let data = LE.u16(ids.length);
    for (const id of ids) data = data.concat(LE.u16(id));
    return frame(MessageType.subscriptionRequest, 0, data);
  },
  /** Fallback used by garmin-empirbus-ts: empty list. */
  subscribeAllEmpty: () => frame(MessageType.subscriptionRequest, 0, []),
  subscribeN2K: () => frame(MessageType.subscriptionRequest, 1, [0, 0]),
  systemRequest: () => frame(MessageType.systemReq, 1, [0, 0, 0]),
  heartbeatAck: () => frame(MessageType.acknowledgement, 0, [0]),
  toggle: (id, on) => frame(MessageType.mfdControl, 0, LE.u16(id).concat([on ? 3 : 5])),
  /** Single action on a toggle-family channel, as the Garmin client does: action 3 only. */
  toggleAction: (id) => Commands.toggle(id, true),
  momentary: (id, pressed) => frame(MessageType.mfdControl, 1, LE.u16(id).concat([pressed ? 1 : 0])),
  dim: (id, level) => {
    const l = Math.max(0, Math.min(1000, Math.round(level)));
    return frame(MessageType.mfdControl, 3, LE.u16(id).concat([0], LE.u16(l)));
  },
};

/** Channel families. Status messagecmd and signal-info channelType use the same numbers. */
function familyFromCode(n) {
  switch (n) {
    case 0: return 'toggle';
    case 1: return 'momentary';
    case 3: return 'dimmer';
    case 5: return 'scalar';
    default: return null;
  }
}

function decodeFlags(byte) {
  const b = byte & 0xff;
  return { on: (b & 0x01) !== 0, error1: (b & 0x02) !== 0, error2: (b & 0x08) !== 0, unavailable: (b & 0x80) !== 0 };
}

/** Decode a type-16 status frame; null for anything else or malformed frames (StatusDecoder.decode). */
function decodeStatus(f) {
  if (f.messageType !== MessageType.mfdStatus) return null;
  const family = familyFromCode(f.messageCmd);
  const id = LE.readU16(f.data, 0);
  if (!family || id === null || f.data.length < 3) return null;
  const flags = decodeFlags(f.data[2]);
  switch (family) {
    case 'toggle':
    case 'momentary':
      return { id, family, flags };
    case 'dimmer': {
      const lvl = LE.readU16(f.data, 3);
      if (lvl === null) return null;
      return { id, family, flags, dimLevel: lvl };
    }
    case 'scalar': {
      if (f.data.length < 8) return null;
      const v = LE.readI32(f.data, 4);
      return { id, family, flags, valueType: f.data[3] & 0xff, rawValue: v };
    }
    default:
      return null;
  }
}

/** Last known state of one channel (ChannelState). */
class ChannelState {
  constructor(id) {
    this.id = id;
    this.family = null;
    this.on = null;
    this.error = false;
    this.unavailable = false;
    this.dimLevel = null;
    this.valueType = null;
    this.rawValue = null;
    this.updatedAt = null;
    this.onChangedAt = null;
    this.priorOnChangedAt = null;
    this.lastAvailableAt = null;
  }

  apply(u, now = Date.now()) {
    this.family = u.family;
    this.error = u.flags.error1 || u.flags.error2;
    this.unavailable = u.flags.unavailable;
    if (!u.flags.unavailable) this.lastAvailableAt = now;
    switch (u.family) {
      case 'toggle':
      case 'momentary':
        if (this.on !== null && this.on !== u.flags.on) { this.priorOnChangedAt = this.onChangedAt; this.onChangedAt = now; }
        this.on = u.flags.on;
        break;
      case 'dimmer':
        this.on = u.flags.on;
        this.dimLevel = u.dimLevel;
        break;
      case 'scalar':
        // Keep the last available reading during an unavailable flap.
        if (!u.flags.unavailable || this.rawValue === null) { this.valueType = u.valueType; this.rawValue = u.rawValue; }
        break;
    }
    this.updatedAt = now;
  }

  /** Sensors hide only after the 0x80 bit has been on for the grace period (60 s in RV Remote). */
  isEffectivelyUnavailable(now = Date.now(), graceMs = 60000, applyGrace = true) {
    if (!this.unavailable) return false;
    if (!applyGrace || this.lastAvailableAt === null) return true;
    return now - this.lastAvailableAt >= graceMs;
  }
}

const minValidMilliKelvin = 173150;

/** ValueFormatter.value(raw:type:): converts by dataItemFormatType. */
function convertValue(raw, type) {
  if (raw === null || raw === undefined) return null;
  if (type === 22 && raw < minValidMilliKelvin) return null;
  switch (type) {
    case 22: return raw / 1000 - 273.15; // °C from mK
    case 23: return raw / 1000; // seconds from ms
    case 24: return raw; // seconds
    case 14: case 6: case 27: case 11: return raw / 1000; // %, A, V, Hz
    default: return null;
  }
}

/** Profile "units" entry (UnitSpec): raw / scale, with optional invalid sentinels. */
function unitValue(raw, spec) {
  if (raw === null || raw === undefined) return null;
  if (spec.invalid && spec.invalid.includes(raw)) return null;
  return raw / spec.scale;
}

const fToC = (f) => (f - 32) * 5 / 9;
const cToF = (c) => c * 9 / 5 + 32;

/**
 * SessionLogic: what to send on open, on each received frame and on each timer tick.
 * Defaults match RV Remote: periodic 128/0 every 4 s as well as acks to 48/5, and the empty
 * "subscribe all" fallback if no status arrives within 6 s.
 */
class SessionLogic {
  constructor(options = {}) {
    this.options = Object.assign({ periodicHeartbeat: true, heartbeatIntervalMs: 4000, fallbackSubscribeAfterMs: 6000 }, options);
    this.subscribedIDs = [];
    this.openedAt = null;
    this.lastHeartbeatSent = null;
    this.sawAnyFrame = false;
    this.sawStatus = false;
    this.fallbackSent = false;
  }

  onOpen(ids, now = Date.now()) {
    this.openedAt = now;
    this.lastHeartbeatSent = now;
    this.sawAnyFrame = false; this.sawStatus = false; this.fallbackSent = false;
    this.subscribedIDs = Array.from(new Set(ids)).sort((a, b) => a - b);
    return [this.subscribedIDs.length ? Commands.subscribe(this.subscribedIDs) : Commands.subscribeAllEmpty(), Commands.subscribeN2K()];
  }

  onReceive(f, now = Date.now()) {
    const out = [];
    if (!this.sawAnyFrame) {
      this.sawAnyFrame = true;
      out.push(Commands.systemRequest(), Commands.systemRequest()); // Garmin client sends this twice
    }
    if (f.messageType === MessageType.systemCmd && f.messageCmd === 5) {
      out.push(Commands.heartbeatAck());
      this.lastHeartbeatSent = now;
    }
    if (f.messageType === MessageType.mfdStatus) this.sawStatus = true;
    return out;
  }

  onTick(now = Date.now()) {
    if (this.openedAt === null) return [];
    const out = [];
    if (this.options.periodicHeartbeat && now - (this.lastHeartbeatSent ?? this.openedAt) >= this.options.heartbeatIntervalMs) {
      out.push(Commands.heartbeatAck());
      this.lastHeartbeatSent = now;
    }
    if (!this.sawStatus && !this.fallbackSent && this.subscribedIDs.length && now - this.openedAt >= this.options.fallbackSubscribeAfterMs) {
      this.fallbackSent = true;
      out.push(Commands.subscribeAllEmpty());
    }
    return out;
  }

  onClose() { this.openedAt = null; }
}

/** Exponential reconnect backoff (Backoff). */
class Backoff {
  constructor(baseMs = 1000, maxMs = 60000) { this.baseMs = baseMs; this.maxMs = maxMs; this.attempt = 0; }
  next() { const d = Math.min(this.maxMs, this.baseMs * Math.pow(2, this.attempt)); this.attempt += 1; return d; }
  reset() { this.attempt = 0; }
}

/**
 * Tap-to-start / tap-to-stop motors (MotorToggle). Blinds are momentary-family pairs; starting
 * and stopping are both a press+release of the direction channel.
 */
const MotorToggle = {
  blinkWindowMs: 1200,
  isMoving(s, now = Date.now()) {
    if (!s) return false;
    if (s.on === true) return true;
    if (s.onChangedAt === null || s.priorOnChangedAt === null) return false;
    return now - s.onChangedAt < MotorToggle.blinkWindowMs && s.onChangedAt - s.priorOnChangedAt < MotorToggle.blinkWindowMs;
  },
  runningChannel(group, states, now = Date.now()) {
    const on = group.find((id) => states.get(id) && states.get(id).on === true);
    if (on !== undefined) return on;
    const m = group.find((id) => MotorToggle.isMoving(states.get(id), now));
    return m === undefined ? null : m;
  },
  /** Returns { kind: 'start'|'stop', channel }. lastStarted: direction this client started recently. */
  action(tapped, group, states, lastStarted = null, now = Date.now()) {
    const running = MotorToggle.runningChannel(group, states, now);
    if (running !== null) return { kind: 'stop', channel: running };
    if (lastStarted !== null && lastStarted === tapped) return { kind: 'stop', channel: lastStarted };
    return { kind: 'start', channel: tapped };
  },
  /** Frames for an action: momentary = press + release (caller waits ~150 ms between), toggle = 3/5. */
  frames(act, family) {
    if (family === 'momentary') return [Commands.momentary(act.channel, true), Commands.momentary(act.channel, false)];
    return [Commands.toggle(act.channel, act.kind === 'start')];
  },
};

module.exports = {
  MessageType, frame, decodeFrame, encodeFrame, FrameCodecError, LE, Commands, familyFromCode, decodeFlags,
  decodeStatus, ChannelState, convertValue, unitValue, fToC, cToF, SessionLogic, Backoff, MotorToggle, minValidMilliKelvin,
};
