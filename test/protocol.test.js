'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const P = require('../src/protocol');
const { Commands, encodeFrame, decodeFrame, decodeStatus, frame } = P;

// Vectors are the ones in RV Remote's EmpirBusKit ProtocolTests.swift.
test('frame round trip, extra keys, field order', () => {
  const f = decodeFrame('{"messagetype":48,"messagecmd":6,"size":0,"data":[],"extradata":{"x":1}}');
  assert.deepEqual(f, { messageType: 48, messageCmd: 6, size: 0, data: [] });
  assert.equal(encodeFrame(Commands.heartbeatAck()), '{"messagetype":128,"messagecmd":0,"size":1,"data":[0]}');
  assert.deepEqual(decodeFrame(encodeFrame(Commands.heartbeatAck())), Commands.heartbeatAck());
  assert.deepEqual(decodeFrame('{"messagetype":"16","messagecmd":"0","data":[1,0,1]}'), { messageType: 16, messageCmd: 0, size: 3, data: [1, 0, 1] });
  assert.throws(() => decodeFrame('[1,2]'));
  assert.throws(() => decodeFrame('{"messagecmd":1}'));
});

test('commands match browser captures / RV Remote', () => {
  assert.equal(encodeFrame(Commands.toggle(101, true)), '{"messagetype":17,"messagecmd":0,"size":3,"data":[101,0,3]}');
  assert.equal(encodeFrame(Commands.toggle(101, false)), '{"messagetype":17,"messagecmd":0,"size":3,"data":[101,0,5]}');
  assert.equal(encodeFrame(Commands.momentary(107, true)), '{"messagetype":17,"messagecmd":1,"size":3,"data":[107,0,1]}');
  assert.equal(encodeFrame(Commands.momentary(107, false)), '{"messagetype":17,"messagecmd":1,"size":3,"data":[107,0,0]}');
  assert.equal(encodeFrame(Commands.subscribeN2K()), '{"messagetype":96,"messagecmd":1,"size":2,"data":[0,0]}');
  assert.equal(encodeFrame(Commands.systemRequest()), '{"messagetype":49,"messagecmd":1,"size":3,"data":[0,0,0]}');
  assert.deepEqual(Commands.dim(300, 750).data, [44, 1, 0, 238, 2]);
  assert.deepEqual(Commands.dim(5, 5000).data, [5, 0, 0, 232, 3]);
  assert.deepEqual(Commands.dim(5, -3).data, [5, 0, 0, 0, 0]);
  assert.equal(encodeFrame(Commands.toggleAction(61)), '{"messagetype":17,"messagecmd":0,"size":3,"data":[61,0,3]}');
});

test('subscribe matches browser bootstrap', () => {
  const f = Commands.subscribe([1, 4, 5, 6, 7, 294]);
  assert.equal(f.messageType, 96); assert.equal(f.messageCmd, 0);
  assert.deepEqual(f.data, [6, 0, 1, 0, 4, 0, 5, 0, 6, 0, 7, 0, 38, 1]);
  assert.equal(f.size, 14);
  assert.equal(Commands.subscribe(Array.from({ length: 298 }, (_, i) => i + 1)).size, 598);
});

test('status decoding (families, flags, dimmer, signed scalar)', () => {
  const tog = decodeStatus(frame(16, 0, [45, 0, 1]));
  assert.equal(tog.id, 45); assert.equal(tog.family, 'toggle'); assert.equal(tog.flags.on, true);
  const err = decodeStatus(frame(16, 1, [2, 1, 3]));
  assert.equal(err.id, 258); assert.equal(err.flags.on, true); assert.equal(err.flags.error1, true);
  const un = decodeStatus(frame(16, 0, [90, 0, 128]));
  assert.equal(un.flags.unavailable, true); assert.equal(un.flags.on, false);
  assert.equal(decodeStatus(frame(16, 3, [13, 0, 1, 244, 1])).dimLevel, 500);
  const sc = decodeStatus(frame(16, 5, [94, 0, 0, 22, 6, 125, 4, 0]));
  assert.equal(sc.valueType, 22); assert.equal(sc.rawValue, 294150);
  assert.equal(P.convertValue(294150, 22).toFixed(1), '21.0');
  const nb = Array.from(Buffer.from(Int32Array.of(-12345).buffer));
  assert.equal(decodeStatus(frame(16, 5, [101, 0, 0, 6].concat(nb))).rawValue, -12345);
  assert.equal(P.convertValue(-12345, 6), -12.345);
  assert.equal(P.convertValue(87500, 14), 87.5);
  assert.equal(P.convertValue(13280, 27), 13.28);
  assert.equal(P.convertValue(3732, 22), null, 'below 173.15 K is invalid');
  assert.equal(decodeStatus(frame(16, 3, [13, 0, 1])), null, 'short dimmer frame');
  assert.equal(decodeStatus(frame(16, 5, [94, 0, 0, 22, 1])), null, 'short scalar frame');
  assert.equal(decodeStatus(frame(17, 0, [1, 0, 3])), null);
});

test('real Grech frames from the 2026-11-30 capture', () => {
  const inside = decodeStatus(frame(16, 5, [94, 0, 0, 22, 117, 115, 4, 0]));
  assert.equal(P.convertValue(inside.rawValue, inside.valueType).toFixed(1), '18.6'); // ~65.4 °F
  const sp = decodeStatus(frame(16, 5, [71, 0, 0, 0, 64, 25, 1, 0]));
  assert.equal(P.unitValue(sp.rawValue, { scale: 1000, unit: '°F' }), 72);
  const soc = decodeStatus(frame(16, 5, [222, 0, 0, 14, 160, 134, 1, 0]));
  assert.equal(P.convertValue(soc.rawValue, soc.valueType), 100);
  const v = decodeStatus(frame(16, 5, [218, 0, 0, 27, 40, 210, 0, 0]));
  assert.equal(P.convertValue(v.rawValue, v.valueType), 53.8);
});

test('ChannelState apply: blink tracking, unavailable flap keeps last scalar', () => {
  const s = new P.ChannelState(13);
  s.apply(decodeStatus(frame(16, 3, [13, 0, 1, 232, 3])), 0);
  assert.equal(s.on, true); assert.equal(s.dimLevel, 1000); assert.equal(s.family, 'dimmer');
  s.apply(decodeStatus(frame(16, 3, [13, 0, 128, 0, 0])), 1);
  assert.equal(s.on, false); assert.equal(s.unavailable, true);
  const t = new P.ChannelState(227);
  t.apply(decodeStatus(frame(16, 5, [227, 0, 0, 23, 16, 39, 0, 0])), 0);
  t.apply(decodeStatus(frame(16, 5, [227, 0, 128, 23, 0, 0, 0, 0])), 1000);
  assert.equal(t.rawValue, 10000, 'stale raw on unavailable frame ignored');
  assert.equal(t.isEffectivelyUnavailable(30000), false);
  assert.equal(t.isEffectivelyUnavailable(62000), true);
});

test('SessionLogic: bootstrap, first-rx system requests, heartbeat ack, periodic ack, fallback subscribe', () => {
  const L = new P.SessionLogic();
  const open = L.onOpen([7, 1, 7, 300], 0);
  assert.deepEqual(open.map(encodeFrame), [encodeFrame(Commands.subscribe([1, 7, 300])), encodeFrame(Commands.subscribeN2K())]);
  assert.deepEqual(L.onReceive(frame(48, 0, [1]), 100), [Commands.systemRequest(), Commands.systemRequest()]);
  assert.deepEqual(L.onReceive(frame(48, 5, []), 200), [Commands.heartbeatAck()]);
  assert.deepEqual(L.onTick(3000), []);
  assert.deepEqual(L.onTick(4300), [Commands.heartbeatAck()]);
  assert.deepEqual(L.onTick(6100), [Commands.subscribeAllEmpty()], 'no status within 6 s -> empty subscribe');
  assert.deepEqual(L.onTick(6200), []);
  const L2 = new P.SessionLogic();
  L2.onOpen([1], 0); L2.onReceive(frame(16, 0, [1, 0, 0]), 10);
  assert.deepEqual(L2.onTick(7000).filter((f) => f.messageType === 96), [], 'status seen -> no fallback');
  L2.onClose(); assert.deepEqual(L2.onTick(99999), []);
});

test('Backoff doubles to the cap and resets', () => {
  const b = new P.Backoff(1000, 8000);
  assert.deepEqual([b.next(), b.next(), b.next(), b.next(), b.next()], [1000, 2000, 4000, 8000, 8000]);
  b.reset(); assert.equal(b.next(), 1000);
});

test('MotorToggle: start, tap-again stop, stop running direction, blink = moving', () => {
  const st = new Map();
  const set = (id, on, t) => { if (!st.has(id)) st.set(id, new P.ChannelState(id)); st.get(id).apply({ id, family: 'momentary', flags: P.decodeFlags(on ? 1 : 0) }, t); };
  assert.deepEqual(P.MotorToggle.action(36, [36, 37], st), { kind: 'start', channel: 36 });
  assert.deepEqual(P.MotorToggle.action(36, [36, 37], st, 36), { kind: 'stop', channel: 36 });
  set(37, true, 0);
  assert.deepEqual(P.MotorToggle.action(36, [36, 37], st), { kind: 'stop', channel: 37 }, 'other direction moving -> stop it');
  set(37, false, 100); set(37, true, 400); set(37, false, 700);
  assert.equal(P.MotorToggle.isMoving(st.get(37), 1000), true, 'blinking');
  assert.equal(P.MotorToggle.isMoving(st.get(37), 3000), false);
  const fr = P.MotorToggle.frames({ kind: 'start', channel: 36 }, 'momentary').map(encodeFrame);
  assert.deepEqual(fr, ['{"messagetype":17,"messagecmd":1,"size":3,"data":[36,0,1]}', '{"messagetype":17,"messagecmd":1,"size":3,"data":[36,0,0]}']);
});
