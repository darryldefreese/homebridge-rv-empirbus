'use strict';
const { EventEmitter } = require('events');
const WebSocket = require('ws');
const { decodeFrame, encodeFrame, decodeStatus, SessionLogic, Backoff } = require('./protocol');

/**
 * WebSocket client for the Garmin/EmpirBus controller, ported from RV Remote's EmpirBusClient.
 *
 * - One fresh socket per attempt; connect -> subscribe -> read loop.
 * - Retries are driven by timers: a watchdog drops an attempt that gets no first frame within
 *   connectTimeoutMs, or a live link that is silent for silenceTimeoutMs (the controller sends a
 *   48/5 heartbeat about every 4 s), then reconnects with exponential backoff.
 * - Nothing here is exclusive: it only subscribes and acks heartbeats, the same as the Garmin
 *   web client, so it should coexist with the touchscreen and RV Remote if the controller allows
 *   more than one client (not yet confirmed on the Grech).
 * - Never throws into Homebridge: every socket error is caught and turned into a retry.
 *
 * Events: 'state' (state, detail), 'status' (StatusUpdate), 'frame' (dir, text).
 */
class EmpirBusClient extends EventEmitter {
  constructor(opts) {
    super();
    this.url = opts.url;
    this.ids = opts.ids || [];
    this.log = opts.log || { info() {}, warn() {}, debug() {}, error() {} };
    this.connectTimeoutMs = opts.connectTimeoutMs ?? 8000;
    this.silenceTimeoutMs = opts.silenceTimeoutMs ?? 20000;
    this.tickMs = opts.tickMs ?? 500;
    this.backoff = new Backoff(opts.backoffBaseMs ?? 1000, opts.backoffMaxMs ?? 60000);
    this.sessionOptions = opts.sessionOptions || {};
    this.WebSocketImpl = opts.WebSocketImpl || WebSocket;
    this.state = 'idle';
    this.running = false;
    this.ws = null;
    this.live = false;
    this.attempt = 0;
    this.failures = 0;
    this.lastError = null;
    this.timers = { tick: null, retry: null };
    this.logic = new SessionLogic(this.sessionOptions);
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.backoff.reset();
    this._begin();
  }

  stop() {
    this.running = false;
    this._teardown();
    this._setState('idle');
  }

  get connected() { return this.state === 'connected'; }

  /** Send a command frame. Resolves false if not connected (RV Remote: "Not connected. Command not sent."). */
  send(f) {
    if (this.state !== 'connected' || !this.ws || this.ws.readyState !== this.WebSocketImpl.OPEN) return Promise.resolve(false);
    return this._write(this.ws, f).then(() => true, () => false);
  }

  _setState(s, detail) {
    if (s === this.state && detail === undefined) return;
    const changed = s !== this.state;
    this.state = s;
    if (changed || detail !== undefined) this.emit('state', s, detail);
  }

  _teardown() {
    this.attempt += 1;
    this.live = false;
    clearInterval(this.timers.tick); this.timers.tick = null;
    clearTimeout(this.timers.retry); this.timers.retry = null;
    const ws = this.ws; this.ws = null;
    if (ws) {
      try { ws.removeAllListeners(); ws.on('error', () => {}); ws.terminate(); } catch (e) { /* ignore */ }
    }
    this.logic.onClose();
  }

  _begin() {
    if (!this.running) return;
    this._teardown();
    const att = this.attempt;
    const startedAt = Date.now();
    let lastAlive = startedAt;
    this._setState('connecting');
    let ws;
    try {
      ws = new this.WebSocketImpl(this.url, { handshakeTimeout: this.connectTimeoutMs, perMessageDeflate: false });
    } catch (e) {
      this._fail(att, describeError(e));
      return;
    }
    this.ws = ws;
    const current = () => this.running && att === this.attempt;

    ws.on('open', () => {
      if (!current()) return;
      for (const f of this.logic.onOpen(this.ids)) this._fireAndForget(ws, f, att);
    });
    ws.on('message', (raw) => {
      if (!current()) return;
      const text = typeof raw === 'string' ? raw : raw.toString('utf8');
      lastAlive = Date.now();
      if (!this.live) {
        this.live = true;
        this.backoff.reset();
        if (this.failures > 0) this.log.info('[EmpirBus] Connected to ' + this.url + ' after ' + this.failures + ' failed attempt(s).');
        else this.log.info('[EmpirBus] Connected to ' + this.url + '.');
        this.failures = 0; this.lastError = null;
        this._setState('connected');
      }
      this.emit('frame', 'in', text);
      let f;
      try { f = decodeFrame(text); } catch (e) { this.log.debug('[EmpirBus] Ignoring undecodable frame: ' + text.slice(0, 120)); return; }
      for (const out of this.logic.onReceive(f)) this._fireAndForget(ws, out, att);
      const u = decodeStatus(f);
      if (u) {
        try { this.emit('status', u); } catch (e) { this.log.error('[EmpirBus] status handler error: ' + (e && e.stack || e)); }
      }
    });
    ws.on('error', (e) => { if (current()) this._fail(att, describeError(e)); });
    ws.on('close', (code, reason) => {
      if (!current()) return;
      const r = reason && reason.length ? ' ' + reason.toString() : '';
      this._fail(att, this.live ? 'Connection closed by controller (code ' + code + r + ')' : 'Controller closed the connection before sending data (code ' + code + r + ')');
    });
    ws.on('unexpected-response', (req, res) => { if (current()) this._fail(att, 'Unexpected HTTP ' + res.statusCode + ' from controller'); });

    this.timers.tick = setInterval(() => {
      if (!current()) return;
      const now = Date.now();
      if (!this.live) {
        if (now - startedAt > this.connectTimeoutMs) { this._fail(att, 'Timed out (no response from controller)'); return; }
      } else if (now - lastAlive > this.silenceTimeoutMs) {
        this._fail(att, 'Timed out (no data from controller)'); return;
      }
      for (const f of this.logic.onTick(now)) this._fireAndForget(ws, f, att);
    }, this.tickMs);
    if (this.timers.tick.unref) this.timers.tick.unref();
  }

  _fail(att, error) {
    if (!this.running || att !== this.attempt) return;
    const wasLive = this.live;
    this._teardown();
    const delay = this.backoff.next();
    this.failures += 1;
    const msg = error + '; retrying in ' + Math.round(delay / 100) / 10 + ' s';
    // Log clearly but without flooding: state changes and new errors at info, repeats at debug
    // (with a reminder every 20 failures).
    if (wasLive) this.log.warn('[EmpirBus] Lost connection to ' + this.url + ': ' + msg);
    else if (error !== this.lastError || this.failures === 1) {
      this.log.warn('[EmpirBus] Cannot reach controller at ' + this.url + ': ' + msg +
        (this.failures === 1 ? '. (This is expected while the Pi is not on the RV network.)' : ''));
    } else if (this.failures % 20 === 0) this.log.info('[EmpirBus] Still cannot reach controller (' + this.failures + ' attempts): ' + msg);
    else this.log.debug('[EmpirBus] ' + msg);
    this.lastError = error;
    this._setState('waiting', { retryInMs: delay, lastError: error });
    this.timers.retry = setTimeout(() => { this.timers.retry = null; if (this.running) this._begin(); }, delay);
    if (this.timers.retry.unref) this.timers.retry.unref();
  }

  _fireAndForget(ws, f, att) {
    this._write(ws, f).catch((e) => this._fail(att, describeError(e)));
  }

  _write(ws, f) {
    const text = encodeFrame(f);
    return new Promise((resolve, reject) => {
      try {
        ws.send(text, (err) => {
          if (err) reject(err);
          else { this.emit('frame', 'out', text); resolve(); }
        });
      } catch (e) { reject(e); }
    });
  }
}

function describeError(e) {
  if (!e) return 'Unknown error';
  switch (e.code) {
    case 'ECONNREFUSED': return 'Controller refused the connection';
    case 'EHOSTUNREACH': return 'Host unreachable (is the Pi on the RV network or Tailscale?)';
    case 'ENETUNREACH': return 'Network unreachable';
    case 'ETIMEDOUT': return 'Timed out (no response from controller)';
    case 'ENOTFOUND': case 'EAI_AGAIN': return 'Host not found';
    case 'ECONNRESET': return 'Connection reset';
    default: return e.message || String(e);
  }
}

module.exports = { EmpirBusClient, describeError };
