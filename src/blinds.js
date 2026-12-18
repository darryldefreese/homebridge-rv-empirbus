'use strict';
const C = require('./catalog');
const { MotorToggle } = require('./protocol');

/**
 * Blind motion model shared by all blind accessories.
 *
 * RV Remote rules (Motor.swift, AppModel, docs/PROTOCOL.md):
 * - Each blind is a pair of momentary direction channels (Up / Down). Tap a direction to start,
 *   tap the same direction again while it moves to stop; otherwise it runs to the end of travel.
 *   There is no Stop button. Start and stop are both a press + ~150 ms + release.
 * - Master Blinds 111 (up) / 112 (down) move every blind at once (except the Power Screen).
 * - Individual blind commands are one at a time on this controller: starting another blind
 *   stops the one before it.
 *
 * HomeKit mapping (WindowCovering, 100 = up/open, 0 = down/closed):
 * - Target 100 / 0 starts Up / Down and lets the motor run to its end stop.
 * - Target in between (slider) starts the motor and taps the same direction again after the
 *   estimated time (blindTravelSeconds), which stops it there. Positions are estimates: the
 *   controller does not report blind position.
 * - A new target in the other direction while a blind is moving stops it (the "tap again" rule).
 * - Several individual blinds asked to move at once (a scene, "close all blinds") are sent as the
 *   Master Blinds command when they are all the master's blinds going the same way; otherwise only
 *   the last one is started, because the controller would stop the others anyway.
 */
class BlindsCoordinator {
  constructor(platform) {
    this.p = platform;
    this.model = platform.model;
    this.log = platform.log;
    this.cfg = platform.cfg;
    this.items = new Map(); // key -> { acc handler, def, motion, target }
    this.batch = [];
    this.batchTimer = null;
    this.model.on('update', (id) => this.onStatus(id));
  }

  register(h) {
    const prev = this.items.get(h.def.key);
    this.items.set(h.def.key, { h, b: h.def.blind, motion: prev ? prev.motion : null, target: null });
  }
  unregister(h) { const it = this.items.get(h.def.key); if (it && it.h === h) { this.stopTimers(it); this.items.delete(h.def.key); } }

  get travelMs() { return this.cfg.blindTravelSeconds * 1000; }
  item(h) { return this.items.get(h.def.key); }
  master() { for (const it of this.items.values()) if (it.b.master) return it; return null; }
  members() {
    return Array.from(this.items.values()).filter((it) => !it.b.master && !it.b.excludeFromAll && this.model.installed(it.b.up) !== false);
  }

  motion(h) { const it = this.item(h); return it ? it.motion : null; }

  estimate(it, now = Date.now()) {
    const pos = it.h.acc.context.position;
    const m = it.motion;
    if (!m) return pos;
    const delta = ((now - m.startedAt) / this.travelMs) * 100;
    return Math.round(Math.max(0, Math.min(100, m.dir === 'up' ? m.startPos + delta : m.startPos - delta)));
  }
  currentPosition(h) { const it = this.item(h); return it ? this.estimate(it) : h.acc.context.position; }
  targetPosition(h) {
    const it = this.item(h);
    if (!it) return h.acc.context.position;
    if (it.motion) return it.motion.target;
    return it.target ?? h.acc.context.position;
  }

  stopTimers(it) {
    if (it.motion) { clearTimeout(it.motion.endTimer); clearTimeout(it.motion.stopTimer); }
  }

  /** HomeKit set TargetPosition. */
  async request(h, target) {
    const it = this.item(h);
    if (!it) return false;
    const cur = this.estimate(it);
    if (!this.cfg.blindPartialPositions) target = target >= 50 ? 100 : 0;
    if (it.motion) {
      const want = target > cur ? 'up' : target < cur ? 'down' : null;
      if (want === it.motion.dir) { this.retarget(it, target); return true; }
      return this.stop(it, 'new target ' + target + ' while moving ' + it.motion.dir);
    }
    if (target === cur && target !== 0 && target !== 100) { it.target = target; return true; }
    const dir = target > cur || (target === 100 && cur === 100) ? 'up' : 'down';
    if (it.b.master) return this.start(it, dir, target);
    // Collect requests that arrive together (scenes) and decide in one go.
    it.target = target;
    this.batch = this.batch.filter((r) => r.it !== it);
    this.batch.push({ it, dir, target });
    clearTimeout(this.batchTimer);
    return new Promise((resolve) => {
      const done = this.batchDone || (this.batchDone = []);
      done.push(resolve);
      this.batchTimer = setTimeout(() => this.flush(), this.cfg.blindBatchMs);
    });
  }

  async flush() {
    const batch = this.batch; this.batch = [];
    const waiters = this.batchDone || []; this.batchDone = null;
    let ok = true;
    try {
      const master = this.master();
      const members = this.members();
      const sameDir = batch.every((r) => r.dir === batch[0].dir);
      const coversAll = members.length > 1 && members.every((m) => batch.some((r) => r.it === m)) && batch.every((r) => members.includes(r.it));
      if (batch.length > 1 && master && sameDir && coversAll && this.model.installed(master.b.up) !== false) {
        const target = batch[0].dir === 'up' ? 100 : 0;
        this.log.info('[Blinds] ' + batch.length + ' blinds asked to go ' + batch[0].dir + ' together; using ' + master.b.name + '.');
        ok = await this.start(master, batch[0].dir, target);
      } else {
        if (batch.length > 1) {
          const last = batch[batch.length - 1];
          const skipped = batch.slice(0, -1).map((r) => r.it.b.name);
          this.log.warn('[Blinds] The controller moves one blind at a time (starting a blind stops the one before). ' +
            'Starting ' + last.it.b.name + ' only; not starting ' + skipped.join(', ') + '. Use "All Blinds" to move them together.');
          for (const r of batch.slice(0, -1)) { r.it.target = this.estimate(r.it); r.it.h.safeRefresh(); }
        }
        const last = batch[batch.length - 1];
        if (last) ok = await this.start(last.it, last.dir, last.target);
      }
    } catch (e) {
      this.log.error('[Blinds] ' + (e && e.stack || e)); ok = false;
    }
    for (const w of waiters) w(ok);
  }

  /** Press + release a direction channel (RV Remote's motor frames for momentary channels). */
  tapChannel(ch) {
    for (const it of this.items.values()) if (it.b.up === ch || it.b.down === ch) it.lastCmdAt = Date.now();
    return this.model.tap(ch);
  }

  async start(it, dir, target) {
    const ch = dir === 'up' ? it.b.up : it.b.down;
    // The controller stops the previously started individual blind when another one starts.
    if (!it.b.master) {
      for (const other of this.items.values()) {
        if (other !== it && !other.b.master && other.motion && other.motion.source === 'single') this.halt(other, 'another blind started');
      }
    }
    const ok = await this.tapChannel(ch);
    if (!ok) { it.target = null; it.h.safeRefresh(); return false; }
    this.log.info('[' + it.b.name + '] ' + (dir === 'up' ? 'Up' : 'Down') + (target === 0 || target === 100 ? '' : ' to about ' + target + '%'));
    this.begin(it, dir, target, it.b.master ? 'master' : 'single');
    if (it.b.master) for (const m of this.members()) { this.halt(m, null); this.begin(m, dir, target, 'via-master'); }
    return true;
  }

  begin(it, dir, target, source) {
    this.stopTimers(it);
    const startPos = this.estimate(it);
    it.motion = { dir, target, startPos, startedAt: Date.now(), source, channel: dir === 'up' ? it.b.up : it.b.down };
    it.target = target;
    this.schedule(it);
    it.h.safeRefresh();
  }

  schedule(it) {
    const m = it.motion;
    clearTimeout(m.endTimer); clearTimeout(m.stopTimer);
    const end = m.dir === 'up' ? 100 : 0;
    const remaining = Math.abs(end - this.estimate(it)) / 100 * this.travelMs;
    m.endTimer = setTimeout(() => this.arrive(it, end), remaining + 250);
    if (m.target !== end && m.source !== 'via-master') {
      const toTarget = Math.abs(m.target - this.estimate(it)) / 100 * this.travelMs;
      m.stopTimer = setTimeout(() => { this.stop(it, 'reached about ' + m.target + '%').catch(() => {}); }, toTarget);
    }
    if (m.endTimer.unref) m.endTimer.unref();
    if (m.stopTimer && m.stopTimer.unref) m.stopTimer.unref();
  }

  retarget(it, target) {
    it.motion.target = target; it.target = target;
    if (it.b.master) for (const m of this.members()) if (m.motion && m.motion.source === 'via-master') m.motion.target = target;
    this.schedule(it);
    it.h.safeRefresh();
  }

  arrive(it, end) {
    if (!it.motion) return;
    this.stopTimers(it);
    it.h.acc.context.position = end; it.motion = null; it.target = end;
    it.h.safeRefresh();
  }

  /** Model-only stop at the estimated position (no frame sent). */
  halt(it, why) {
    if (!it.motion) return;
    const pos = this.estimate(it);
    this.stopTimers(it);
    it.h.acc.context.position = pos; it.motion = null; it.target = pos;
    if (why) this.log.debug('[' + it.b.name + '] stopped (' + why + ') at about ' + pos + '%');
    it.h.safeRefresh();
  }

  /** Stop a moving blind by tapping its running direction again. */
  async stop(it, why) {
    if (!it.motion) return true;
    const ch = it.motion.channel;
    const isMaster = it.b.master;
    const viaMaster = it.motion.source === 'via-master';
    const master = this.master();
    // A blind moving because of Master Blinds is stopped with the master channel.
    const ok = await this.tapChannel(viaMaster && master && master.motion ? master.motion.channel : ch);
    this.log.info('[' + it.b.name + '] Stop (' + why + ')');
    if (viaMaster && master) { this.halt(master, null); for (const m of this.members()) this.halt(m, null); }
    else { this.halt(it, null); if (isMaster) for (const m of this.members()) if (m.motion && m.motion.source === 'via-master') this.halt(m, null); }
    return ok;
  }

  async hold(h) { const it = this.item(h); return it ? this.stop(it, 'hold position') : true; }

  /** Motion started elsewhere (touchscreen, RV Remote): follow it when the status shows it. */
  onStatus(id) {
    for (const it of this.items.values()) {
      if (id !== it.b.up && id !== it.b.down) continue;
      if (it.motion) continue;
      if (it.lastCmdAt && Date.now() - it.lastCmdAt < 3000) continue; // our own start/stop settling
      const moving = MotorToggle.runningChannel([it.b.up, it.b.down], this.model.states);
      if (moving !== null) {
        const dir = moving === it.b.up ? 'up' : 'down';
        this.log.debug('[' + it.b.name + '] moving ' + dir + ' (started elsewhere)');
        this.begin(it, dir, dir === 'up' ? 100 : 0, it.b.master ? 'master' : 'external');
      }
    }
  }
}

module.exports = { BlindsCoordinator };
