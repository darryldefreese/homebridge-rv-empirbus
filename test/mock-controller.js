'use strict';
/**
 * Mock Garmin WDU / EmpirBus controller for tests, modelled on RV Remote's tools/mock_controller.py
 * and the 2026-11-30 capture: sends 48/0 on connect, a 48/5 heartbeat every few seconds, answers a
 * subscribe list with one status frame per subscribed channel, and records every frame received.
 * onCommand(frame, ctrl) lets a test emulate what the coach does with a command.
 */
const { WebSocketServer } = require('ws');
const { encodeFrame, decodeFrame, frame, LE } = require('../src/protocol');

const i32 = (v) => { const b = Buffer.alloc(4); b.writeInt32LE(v); return Array.from(b); };
const S = {
  toggle: (id, flags) => frame(16, 0, LE.u16(id).concat([flags])),
  momentary: (id, flags) => frame(16, 1, LE.u16(id).concat([flags])),
  dimmer: (id, flags, level) => frame(16, 3, LE.u16(id).concat([flags], LE.u16(level))),
  scalar: (id, flags, vt, raw) => frame(16, 5, LE.u16(id).concat([flags, vt], i32(raw))),
};

class MockController {
  constructor(opts = {}) {
    this.state = new Map(); // id -> frame
    this.received = []; // decoded frames from clients (all connections)
    this.clients = new Set();
    this.heartbeatMs = opts.heartbeatMs ?? 1000;
    this.onCommand = opts.onCommand || null;
    this.rejectSecond = !!opts.rejectSecond;
    this.wss = new WebSocketServer({ port: 0, path: '/ws' });
    this.wss.on('connection', (ws) => this._conn(ws));
    this.ready = new Promise((r) => this.wss.on('listening', r));
  }
  get url() { return 'ws://127.0.0.1:' + this.wss.address().port + '/ws'; }

  set(f) { const id = LE.readU16(f.data, 0); this.state.set(id, f); return this; }
  /** Change a channel and push the status to every subscribed client. */
  push(f) { this.set(f); const id = LE.readU16(f.data, 0); for (const c of this.clients) if (c.subs && (c.subs.size === 0 || c.subs.has(id))) c.ws.send(encodeFrame(f)); }

  commands() { return this.received.filter((f) => f.messageType === 17); }
  clearReceived() { this.received.length = 0; }

  _conn(ws) {
    if (this.rejectSecond && this.clients.size >= 1) { ws.close(1013, 'busy'); return; }
    const c = { ws, subs: null };
    this.clients.add(c);
    ws.send(encodeFrame(frame(48, 0, [1, 155, 78, 19, 227])));
    const hb = setInterval(() => { try { ws.send(encodeFrame(frame(48, 5, []))); } catch (e) { /* closed */ } }, this.heartbeatMs);
    ws.on('message', (raw) => {
      const f = decodeFrame(raw.toString());
      f.conn = c;
      this.received.push(f);
      if (f.messageType === 96 && f.messageCmd === 0) {
        const n = LE.readU16(f.data, 0) || 0;
        c.subs = new Set();
        for (let i = 0; i < n; i++) c.subs.add(LE.readU16(f.data, 2 + 2 * i));
        for (const [id, sf] of this.state) if (c.subs.size === 0 || c.subs.has(id)) ws.send(encodeFrame(sf));
      } else if (f.messageType === 17 && this.onCommand) {
        this.onCommand(f, this);
      }
    });
    ws.on('close', () => { clearInterval(hb); this.clients.delete(c); });
  }

  dropAll() { for (const c of this.clients) c.ws.terminate(); }
  close() { this.dropAll(); return new Promise((r) => this.wss.close(r)); }
}

module.exports = { MockController, S, i32 };
