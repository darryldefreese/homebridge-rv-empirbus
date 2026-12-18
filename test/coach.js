'use strict';
const { S } = require('./mock-controller');
const { LE } = require('../src/protocol');

/** Coach state seeded from the 2026-11-30 capture (A/C off, Timberline off, not on 30 A shore). */
function seed(m) {
  m.set(S.scalar(94, 0, 22, 291701)) // inside 18.6 °C
    .set(S.scalar(71, 0, 0, 72000)) // setpoint 72 °F
    .set(S.scalar(222, 0, 14, 100000)).set(S.scalar(219, 0, 6, 700)).set(S.scalar(218, 0, 27, 53800)).set(S.momentary(250, 128))
    .set(S.momentary(184, 0)).set(S.momentary(185, 0));
  for (const [id, on] of [[68, 1], [63, 0], [74, 0], [64, 0], [65, 0]]) m.set(S.toggle(id, on));
  m.set(S.toggle(72, 128)).set(S.toggle(73, 128)).set(S.toggle(66, 128)).set(S.momentary(69, 128)).set(S.toggle(67, 0)).set(S.toggle(75, 129));
  for (const [id, f] of [[80, 1], [77, 0], [78, 0], [79, 0], [87, 0], [95, 0], [90, 128], [115, 128], [116, 128]]) m.set(S.toggle(id, f));
  for (const [id, f] of [[81, 1], [82, 0], [83, 0], [84, 0]]) m.set(S.momentary(id, f));
  m.set(S.scalar(113, 0, 22, 3732)).set(S.scalar(114, 0, 22, 3732));
  m.set(S.toggle(24, 0)).set(S.toggle(50, 0)).set(S.momentary(54, 0)).set(S.momentary(51, 128)).set(S.momentary(52, 128)).set(S.momentary(53, 128));
  m.set(S.toggle(58, 0)).set(S.toggle(59, 0)).set(S.momentary(55, 0)).set(S.momentary(56, 0)).set(S.momentary(57, 0)).set(S.momentary(60, 128));
  for (const id of [13, 11, 5, 17, 26, 19, 15, 32]) m.set(S.dimmer(id, 0, 0));
  for (const id of [14, 12, 6, 18, 27, 20, 16, 33, 2, 4]) m.set(S.toggle(id, 0));
  for (const id of [8, 9, 7, 10, 1, 3]) m.set(S.momentary(id, 0));
  for (const id of [36, 37, 40, 41, 42, 43, 38, 39, 109, 110, 30, 31, 111, 112]) m.set(S.momentary(id, 0));
  m.set(S.momentary(44, 128)).set(S.momentary(45, 128));
  for (const g of [135, 136, 141, 144, 145, 146, 147, 148, 149, 150, 151, 152, 153, 154, 155]) m.set(S.momentary(g, 1));
  m.set(S.momentary(142, 0)).set(S.toggle(194, 1));
}

/** What the coach does with commands (enough to exercise the plug-in). */
function coach(f, m) {
  const id = LE.readU16(f.data, 0);
  const fam = f.messageCmd;
  const isPress = fam === 1 && f.data[2] === 1;
  const on3 = fam === 0 && f.data[2] === 3;
  if (fam === 0) {
    if ([68, 63, 74, 64, 65].includes(id) && on3) {
      for (const k of [68, 63, 74, 64, 65]) m.push(S.toggle(k, k === id ? 1 : 0));
      const running = id !== 68;
      m.push(S.toggle(72, running ? 0 : 128)); m.push(S.toggle(73, running ? 0 : 128));
      m.push(S.toggle(66, 128)); m.push(S.momentary(69, 128));
    } else if (id === 61 || id === 62) {
      const cur = m.state.get(71); const raw = cur.data.slice(4); const v = Buffer.from(raw).readInt32LE(0);
      m.push(S.scalar(71, 0, 0, v + (id === 61 ? 1000 : -1000)));
    } else if (id === 72) {
      const order = [73, 66, 69];
      const cur = order.find((k) => !(m.state.get(k).data[2] & 0x80));
      const next = order[(order.indexOf(cur) + 1) % 3];
      for (const k of order) m.push(k === 69 ? S.momentary(k, k === next ? 0 : 128) : S.toggle(k, k === next ? 0 : 128));
    } else if ([14, 12, 6, 18, 27, 20, 16, 33, 24, 87, 95, 75].includes(id)) {
      m.push(S.toggle(id, on3 ? 1 : 0));
    }
  } else if (fam === 1 && isPress && [8, 9, 7, 10].includes(id)) {
    const cur = m.state.get(id).data[2] & 1; m.push(S.momentary(id, cur ? 0 : 1));
  } else if (fam === 3) {
    const lvl = LE.readU16(f.data, 3); m.push(S.dimmer(id, lvl > 0 ? 1 : 0, lvl));
  }
}

module.exports = { seed, coach };
