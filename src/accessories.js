'use strict';
const C = require('./catalog');
const { cToF, fToC } = require('./protocol');
const { sleep } = require('./model');

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/** Shared plumbing for every accessory handler. */
class Base {
  constructor(platform, accessory, def) {
    this.p = platform;
    this.hap = platform.api.hap;
    this.S = this.hap.Service;
    this.Ch = this.hap.Characteristic;
    this.model = platform.model;
    this.acc = accessory;
    this.def = def;
    this.log = platform.log;
    this.cfg = platform.cfg;
    const info = accessory.getService(this.S.AccessoryInformation) || accessory.addService(this.S.AccessoryInformation);
    info.setCharacteristic(this.Ch.Manufacturer, 'Grech RV')
      .setCharacteristic(this.Ch.Model, 'Strada Ion (EmpirBus)')
      .setCharacteristic(this.Ch.SerialNumber, def.key)
      .setCharacteristic(this.Ch.FirmwareRevision, platform.version);
    this._used = new Set();
    this.watch = new Set();
    this._onUpdate = (id) => { if (this.watch.has(id)) this.safeRefresh(); };
    this._onConn = () => this.safeRefresh();
    this.model.on('update', this._onUpdate);
    this.model.on('connection', this._onConn);
  }

  dispose() {
    this.model.removeListener('update', this._onUpdate);
    this.model.removeListener('connection', this._onConn);
  }

  /** Get or add a service and remember it, so stale services can be pruned. */
  service(type, name, subtype) {
    let s = subtype ? this.acc.getServiceById(type, subtype) : this.acc.getService(type);
    let fresh = false;
    if (!s) { s = subtype ? this.acc.addService(type, name, subtype) : this.acc.addService(type, name); fresh = true; }
    s.setCharacteristic(this.Ch.Name, name);
    // ConfiguredName only when the service is new, so a rename in the Home app is kept.
    const cn = this.Ch.ConfiguredName;
    if (fresh && cn && s.optionalCharacteristics && s.optionalCharacteristics.some((c) => c.UUID === cn.UUID)) {
      try { s.setCharacteristic(cn, name); } catch (e) { /* older HAP */ }
    }
    this._used.add(s);
    return s;
  }

  /** Remove services this handler no longer uses (e.g. battery tile switched off). */
  prune() {
    for (const s of this.acc.services.slice()) {
      if (s.UUID === this.S.AccessoryInformation.UUID) continue;
      if (!this._used.has(s)) this.acc.removeService(s);
    }
  }

  noResponse() { return new this.hap.HapStatusError(this.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE); }
  notAllowed() { return new this.hap.HapStatusError(this.hap.HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE); }

  /** onGet wrapper: "No Response" while the controller is unreachable, else the value. */
  g(fn) {
    return () => {
      if (this.model.isOffline(this.cfg.offlineGraceMs)) throw this.noResponse();
      return fn();
    };
  }

  /** onSet wrapper: refuse while disconnected; log and map failures to "No Response". */
  s(fn) {
    return async (v) => {
      if (!this.model.connected) {
        this.log.warn('[' + this.def.name + '] Not connected to the controller; command not sent.');
        throw this.noResponse();
      }
      let ok;
      try { ok = await fn(v); } catch (e) {
        if (e instanceof this.hap.HapStatusError) throw e;
        this.log.error('[' + this.def.name + '] ' + (e && e.stack || e));
        throw this.noResponse();
      }
      if (ok === false) throw this.noResponse();
    };
  }

  /** Fire-and-forget for long sequences (cycles, setpoint taps) so HomeKit gets an answer at once. */
  background(label, promise) {
    Promise.resolve(promise).then((ok) => {
      if (ok === false) this.log.warn('[' + this.def.name + '] ' + label + ' did not complete.');
      this.safeRefresh();
    }, (e) => this.log.error('[' + this.def.name + '] ' + label + ': ' + (e && e.stack || e)));
  }

  safeRefresh() {
    if (this.model.isOffline(this.cfg.offlineGraceMs)) return;
    try { this.refresh(); } catch (e) { this.log.debug('[' + this.def.name + '] refresh: ' + e); }
  }

  refresh() {}

  upd(service, ch, value) {
    if (value === null || value === undefined || Number.isNaN(value)) return;
    service.updateCharacteristic(ch, value);
  }
}

// ---------------------------------------------------------------- climate

class TemperatureSensor extends Base {
  constructor(p, a, def) {
    super(p, a, def);
    this.id = def.channel;
    this.watch.add(this.id);
    this.svc = this.service(this.S.TemperatureSensor, def.name);
    this.svc.getCharacteristic(this.Ch.CurrentTemperature).setProps({ minValue: -40, maxValue: 120 })
      .onGet(this.g(() => this.value() ?? this.last ?? 0));
    this.prune();
  }
  value() {
    const v = this.model.number(this.id);
    if (v === null) return null;
    this.last = clamp(Math.round(v * 10) / 10, -40, 120);
    return this.last;
  }
  refresh() { this.upd(this.svc, this.Ch.CurrentTemperature, this.value()); }
}

/**
 * Always-visible shared temperature + setpoint (channel 71) thermostat.
 * TargetHeatingCoolingState is fixed to Cool (never Off, never Auto) so the setpoint dial always shows
 * and Apple Home writes changes to TargetTemperature. Changing TargetTemperature taps 61 (+) / 62 (-) once per °F until channel 71
 * matches. CurrentHeatingCoolingState reflects actual heating/cooling demand (callForCool 184,
 * callForHeat 185, else idle). On/off and modes live exclusively on the RV A/C and Timberline TVs.
 */
class Thermostat extends Base {
  constructor(p, a, def) {
    super(p, a, def);
    const D = C.DASH;
    const M = C.AC_MODES;
    [D.interiorTemp, D.setpoint, D.callForCool, D.callForHeat, M.cool, M.heat, 82, 83, 84, D.timberlineElectricAvailable].forEach((i) => this.watch.add(i));
    this.stepF = this.cfg.setpointStepF;
    this.pendingF = null; this.desiredF = null; this.busy = false; this.confirmTimer = null;
    const Ch = this.Ch;
    this.svc = this.service(this.S.Thermostat, def.name);
    this.svc.getCharacteristic(Ch.CurrentTemperature).setProps({ minValue: -40, maxValue: 120 })
      .onGet(this.g(() => this.currentTemp() ?? 0));
    this.svc.getCharacteristic(Ch.TargetTemperature).setProps({ minValue: 10, maxValue: 35, minStep: 0.1 })
      .onGet(this.g(() => this.targetC() ?? 22))
      .onSet(this.s((v) => this.setTarget(v)));
    this.svc.getCharacteristic(Ch.CurrentHeatingCoolingState).onGet(this.g(() => this.currentState()));
    // 0.4.4: TargetHeatingCoolingState follows the real coach state (see targetState()). Mode writes
    // from Home are accepted (all four validValues, so HAP never rejects the write Home sends when the
    // dial is touched, Homebridge #3950), ignored, and snapped back to the real state.
    const T = Ch.TargetHeatingCoolingState;
    this.svc.getCharacteristic(Ch.TargetHeatingCoolingState)
      .setProps({ minValue: T.OFF, maxValue: T.AUTO, validValues: [T.OFF, T.HEAT, T.COOL, T.AUTO] })
      .onGet(this.g(() => this.targetState()))
      .onSet(this.s((v) => this.ignoreMode(v)));
    this.svc.getCharacteristic(Ch.TemperatureDisplayUnits)
      .onGet(() => (this.cfg.temperatureUnit === 'C' ? Ch.TemperatureDisplayUnits.CELSIUS : Ch.TemperatureDisplayUnits.FAHRENHEIT))
      .onSet(() => {});
    this._onSetpoint = (id) => { if (id === C.DASH.setpoint) this.setpointArrived(); };
    this.model.on('update', this._onSetpoint);
    this.prune();
  }

  dispose() {
    super.dispose();
    clearTimeout(this.confirmTimer);
    this.model.removeListener('update', this._onSetpoint);
  }

  currentTemp() { const v = this.model.number(C.DASH.interiorTemp); return v === null ? null : clamp(Math.round(v * 10) / 10, -40, 120); }
  targetC() {
    const f = this.desiredF ?? this.pendingF ?? this.model.setpointF();
    return f === null ? null : clamp(Math.round(fToC(f) * 10) / 10, 10, 35);
  }
  currentState() {
    const S = this.Ch.CurrentHeatingCoolingState;
    if (this.model.isOn(C.DASH.callForCool)) return S.COOL;
    if (this.model.isOn(C.DASH.callForHeat)) return S.HEAT;
    return S.OFF;
  }

  /**
   * Real target mode: HEAT if A/C Heat (74) or any Timberline heating mode is on (Diesel 82,
   * Electric 83, Diesel & Electric 84; the electric modes only count while 90 says 30 A shore is
   * available, as on the Timberline TV tile). Else COOL if A/C Cool (63) is on. Else OFF
   * (A/C off, Dry or Fan Only, and Timberline off). If heating and cooling were both on, HEAT wins.
   */
  targetState() {
    const T = this.Ch.TargetHeatingCoolingState;
    const shore = this.model.state(C.DASH.timberlineElectricAvailable) ? this.model.isAvailable(C.DASH.timberlineElectricAvailable) : true;
    const timberline = this.model.isOn(82) || (shore && (this.model.isOn(83) || this.model.isOn(84)));
    if (this.model.isOn(C.AC_MODES.heat) || timberline) return T.HEAT;
    if (this.model.isOn(C.AC_MODES.cool)) return T.COOL;
    return T.OFF;
  }

  ignoreMode(v) {
    if (v !== this.targetState()) this.log.debug('[' + this.def.name + '] Ignoring mode change (' + v + '); modes are on the RV A/C and Timberline tiles.');
    // Snap back to the real state right away (and again shortly after Home's write has been answered).
    this.upd(this.svc, this.Ch.TargetHeatingCoolingState, this.targetState());
    setTimeout(() => this.upd(this.svc, this.Ch.TargetHeatingCoolingState, this.targetState()), 50).unref?.();
    return true;
  }

  async setTarget(c) {
    const f = Math.round(cToF(c) * 10) / 10;
    if (this.model.setpointF() === null && this.pendingF === null) {
      this.log.warn('[' + this.def.name + '] Setpoint not known yet; cannot nudge it.');
      throw this.notAllowed();
    }
    this.desiredF = f;
    this.log.info('[' + this.def.name + '] Setpoint -> ' + f + ' °F');
    if (!this.busy) this.background('Setpoint change', this.runTaps());
    return true;
  }

  async runTaps() {
    this.busy = true;
    try {
      for (let guard = 0; guard < 40; guard++) {
        const target = this.desiredF;
        const base = this.pendingF ?? this.model.setpointF();
        if (target === null || base === null) break;
        const diff = target - base;
        if (Math.abs(diff) < this.stepF / 2) break;
        const up = diff > 0;
        this.pendingF = base + (up ? this.stepF : -this.stepF); // optimistic, like OptimisticSetpoint.tap
        this.armConfirm();
        if (!(await this.model.tap(up ? C.DASH.setpointUp : C.DASH.setpointDown))) { this.pendingF = null; return false; }
        await sleep(this.cfg.setpointTapGapMs);
      }
      return true;
    } finally {
      this.busy = false;
      this.desiredF = null;
    }
  }

  /** OptimisticSetpoint: keep the pending value until 71 reaches it or ~4 s pass with no progress. */
  armConfirm() {
    clearTimeout(this.confirmTimer);
    this.confirmTimer = setTimeout(() => {
      if (this.busy) { this.armConfirm(); return; }
      if (this.pendingF !== null) this.log.debug('[' + this.def.name + '] Setpoint not confirmed; showing controller value.');
      this.pendingF = null; this.safeRefresh();
    }, this.cfg.setpointConfirmMs);
    if (this.confirmTimer.unref) this.confirmTimer.unref();
  }

  setpointArrived() {
    if (this.pendingF === null) return;
    const cur = this.model.setpointF();
    if (cur !== null && Math.abs(cur - this.pendingF) < this.stepF / 2 && !this.busy) {
      clearTimeout(this.confirmTimer); this.pendingF = null;
    } else this.armConfirm(); // progress: extend the window
  }

  refresh() {
    const Ch = this.Ch;
    this.upd(this.svc, Ch.CurrentTemperature, this.currentTemp());
    this.upd(this.svc, Ch.TargetTemperature, this.targetC());
    this.upd(this.svc, Ch.CurrentHeatingCoolingState, this.currentState());
    this.upd(this.svc, Ch.TargetHeatingCoolingState, this.targetState());
  }
}

/** A/C Dry or Fan Only mode as a switch: on taps the mode, off taps A/C Off (68). */
class AcModeSwitch extends Base {
  constructor(p, a, def) {
    super(p, a, def);
    this.mode = def.mode;
    this.watch.add(this.mode); this.watch.add(C.AC_MODES.off);
    this.svc = this.service(this.S.Switch, def.name);
    this.svc.getCharacteristic(this.Ch.On).onGet(this.g(() => this.model.isOn(this.mode)))
      .onSet(this.s(async (v) => {
        if (v) { this.requestedAt = Date.now(); return this.model.isOn(this.mode) ? true : this.model.tap(this.mode); }
        const recently = this.requestedAt && Date.now() - this.requestedAt < 5000;
        this.requestedAt = 0;
        return this.model.isOn(this.mode) || recently ? this.model.tap(C.AC_MODES.off) : true;
      }));
    this.prune();
  }
  refresh() { this.upd(this.svc, this.Ch.On, this.model.isOn(this.mode)); }
}

/**
 * A/C fan. The fan controls only exist while the A/C runs (72 is unavailable otherwise).
 * Active on = Fan Only mode if the A/C is off; Active off = A/C Off (68).
 * Speed steps the "Fan Mode" cycle button 72 through Auto / Low / High; Swing is switch 75.
 */
class AcFan extends Base {
  constructor(p, a, def) {
    super(p, a, def);
    const F = C.AC_FAN, M = C.AC_MODES;
    [F.cycle, F.swing, ...F.options.map((o) => o.id), M.off, M.cool, M.heat, M.dry, M.fan].forEach((i) => this.watch.add(i));
    const Ch = this.Ch;
    this.svc = this.service(this.S.Fanv2, def.name);
    this.svc.getCharacteristic(Ch.Active).onGet(this.g(() => (this.running() ? 1 : 0)))
      .onSet(this.s(async (v) => {
        if (v === 1 && !this.running()) { this.log.info('[' + def.name + '] A/C off; starting Fan Only mode'); return this.model.tap(M.fan); }
        if (v === 0 && this.running()) { this.log.info('[' + def.name + '] Turning the A/C off'); return this.model.tap(M.off); }
        return true;
      }));
    this.svc.getCharacteristic(Ch.RotationSpeed).setProps({ minValue: 0, maxValue: 100, minStep: 50 })
      .onGet(this.g(() => this.speed()))
      .onSet(this.s(async (v) => {
        if (v <= 0) return true;
        this.background('Fan speed', this.stepTo(v <= 50 ? 66 : 69));
        return true;
      }));
    this.svc.getCharacteristic(Ch.TargetFanState).onGet(this.g(() => (this.option() === 73 ? 1 : 0)))
      .onSet(this.s(async (v) => {
        if (v === 1) this.background('Fan auto', this.stepTo(73));
        else if (this.option() === 73) this.background('Fan manual', this.stepTo(66));
        return true;
      }));
    this.svc.getCharacteristic(Ch.SwingMode).onGet(this.g(() => (this.model.isOn(F.swing) ? 1 : 0)))
      .onSet(this.s((v) => this.model.setSwitch(F.swing, v === 1)));
    this.prune();
  }
  running() { const M = C.AC_MODES; return [M.cool, M.heat, M.dry, M.fan].some((m) => this.model.isOn(m)); }
  option() { const o = this.model.currentOption(C.AC_FAN.options); return o ? o.id : null; }
  speed() { const o = this.option(); return o === 69 ? 100 : 50; }
  async stepTo(optionId) {
    await this.model.waitFor(() => this.model.isAvailable(C.AC_FAN.cycle), 5000);
    if (!this.model.isAvailable(C.AC_FAN.cycle)) { this.log.warn('[' + this.def.name + '] Fan controls are not available (A/C off).'); return false; }
    return this.model.stepCycle(C.AC_FAN.cycle, C.AC_FAN.options, optionId);
  }
  refresh() {
    const Ch = this.Ch;
    this.upd(this.svc, Ch.Active, this.running() ? 1 : 0);
    this.upd(this.svc, Ch.RotationSpeed, this.speed());
    this.upd(this.svc, Ch.TargetFanState, this.option() === 73 ? 1 : 0);
    this.upd(this.svc, Ch.SwingMode, this.model.isOn(C.AC_FAN.swing) ? 1 : 0);
  }
}

/** Turbo (button 67, needs the fan controls, i.e. 72 available). */
class AcTurbo extends Base {
  constructor(p, a, def) {
    super(p, a, def);
    this.watch.add(C.AC_FAN.turbo); this.watch.add(C.AC_FAN.cycle);
    this.svc = this.service(this.S.Switch, def.name);
    this.svc.getCharacteristic(this.Ch.On).onGet(this.g(() => this.model.isOn(C.AC_FAN.turbo)))
      .onSet(this.s(async (v) => {
        if (!this.model.isAvailable(C.AC_FAN.cycle)) { this.log.warn('[' + def.name + '] Turbo is only available while the A/C runs.'); throw this.notAllowed(); }
        if (this.model.isOn(C.AC_FAN.turbo) === !!v) return true;
        return this.model.tap(C.AC_FAN.turbo);
      }));
    this.prune();
  }
  refresh() { this.upd(this.svc, this.Ch.On, this.model.isOn(C.AC_FAN.turbo)); }
}

/** Timberline heat mode (TimberlineStatus logic). On taps the mode button; off taps Off (80). */
class TimberlineMode extends Base {
  constructor(p, a, def) {
    super(p, a, def);
    const T = C.TIMBERLINE;
    [T.off.status, ...T.modes.map((m) => m.status), C.DASH.timberlineElectricAvailable].forEach((i) => this.watch.add(i));
    this.m = def.mode;
    this.svc = this.service(this.S.Switch, def.name);
    this.svc.getCharacteristic(this.Ch.On).onGet(this.g(() => this.mode() === this.m.key))
      .onSet(this.s(async (v) => {
        if (v) {
          if (this.mode() === this.m.key) return true;
          if (this.m.requires && !this.model.isAvailable(this.m.requires)) {
            this.log.warn('[' + def.name + '] Electric heat needs 30 A shore power; the controller has it disabled.');
            throw this.notAllowed();
          }
          return this.model.tap(this.m.button);
        }
        return this.mode() === this.m.key ? this.model.tap(T.off.button) : true;
      }));
    this.prune();
  }
  mode() {
    const lit = (id) => this.model.isOn(id);
    const electricOK = this.model.state(C.DASH.timberlineElectricAvailable) ? this.model.isAvailable(C.DASH.timberlineElectricAvailable) : true;
    if (electricOK && lit(84)) return 'both';
    if (electricOK && lit(83)) return 'electric';
    if (lit(82)) return 'diesel';
    return null;
  }
  refresh() { this.upd(this.svc, this.Ch.On, this.mode() === this.m.key); }
}

/** Plain on/off switch channel (Timberline Heater 87, Hot Water Priority 95). */
class SwitchChannel extends Base {
  constructor(p, a, def) {
    super(p, a, def);
    this.id = def.channel; this.watch.add(this.id);
    this.svc = this.service(this.S.Switch, def.name);
    this.svc.getCharacteristic(this.Ch.On).onGet(this.g(() => this.model.isOn(this.id)))
      .onSet(this.s((v) => this.model.setSwitch(this.id, !!v)));
    this.prune();
  }
  refresh() { this.upd(this.svc, this.Ch.On, this.model.isOn(this.id)); }
}

/**
 * MaxxAir fan: power 24, speed cycle 50 (Off/Low/Medium/High), direction 58 Exhaust / 59 Intake.
 * 0.4.8: the direction is a grouped Switch "MaxxAir Intake" on the same accessory (Off = Exhaust, On = Intake)
 * instead of the Fanv2 RotationDirection control, which the Home app labels Clockwise / Counter-Clockwise.
 */
class MaxxFan extends Base {
  constructor(p, a, def) {
    super(p, a, def);
    const X = C.MAXXAIR;
    [X.power, X.exhaust, X.intake, X.speed.cycle, ...X.speed.options.map((o) => o.id)].forEach((i) => this.watch.add(i));
    const Ch = this.Ch;
    this.svc = this.service(this.S.Fanv2, def.name);
    // 0.4.8: drop the RotationDirection control cached by 0.4.7 and earlier, so the circular-arrow
    // direction control disappears on upgrade without recreating the accessory (same UUID).
    if (this.svc.testCharacteristic(Ch.RotationDirection)) {
      this.svc.removeCharacteristic(this.svc.getCharacteristic(Ch.RotationDirection));
    }
    this.svc.getCharacteristic(Ch.Active).onGet(this.g(() => (this.model.isOn(X.power) ? 1 : 0)))
      .onSet(this.s((v) => this.model.setSwitch(X.power, v === 1)));
    this.svc.getCharacteristic(Ch.RotationSpeed).setProps({ minValue: 0, maxValue: 100, minStep: 1 })
      .onGet(this.g(() => this.speed()))
      .onSet(this.s(async (v) => {
        if (v <= 0) return true;
        const id = v <= 33 ? 51 : v <= 66 ? 52 : 53;
        this.background('MaxxAir speed', this.model.stepCycle(X.speed.cycle, X.speed.options, id));
        return true;
      }));
    // Grouped direction switch: On = Intake (59), Off = Exhaust (58).
    this.intakeSvc = this.service(this.S.Switch, 'MaxxAir Intake', 'intake');
    this.nameIntake();
    this.intakeSvc.getCharacteristic(Ch.On).onGet(this.g(() => this.model.isOn(X.intake)))
      .onSet(this.s((v) => {
        this.log.info('[MaxxAir Fan] ' + (v ? 'Intake' : 'Exhaust'));
        return this.model.setSwitch(v ? X.intake : X.exhaust, true);
      }));
    // Link the switch to the fan so the Home app shows it inside the MaxxAir Fan tile.
    try { if (!this.svc.linkedServices.includes(this.intakeSvc)) this.svc.addLinkedService(this.intakeSvc); } catch (e) { /* older HAP */ }
    this.prune();
  }

  /**
   * Switch has no ConfiguredName by default in HAP-NodeJS, and the Home app uses ConfiguredName to label
   * the individual services of a grouped accessory. Add it and set "MaxxAir Intake" when missing or blank;
   * a rename made in the Home app is kept.
   */
  nameIntake() {
    const cn = this.Ch.ConfiguredName;
    if (!cn) return;
    try {
      if (!this.intakeSvc.testCharacteristic(cn)) this.intakeSvc.addOptionalCharacteristic(cn);
      const c = this.intakeSvc.getCharacteristic(cn);
      const v = c.value === undefined || c.value === null ? '' : String(c.value).trim();
      if (v === '') c.updateValue('MaxxAir Intake');
    } catch (e) { /* older HAP without ConfiguredName */ }
  }

  speed() {
    const o = this.model.currentOption(C.MAXXAIR.speed.options);
    return !o ? 0 : ({ 54: 0, 51: 33, 52: 66, 53: 100 })[o.id];
  }
  refresh() {
    this.upd(this.svc, this.Ch.Active, this.model.isOn(C.MAXXAIR.power) ? 1 : 0);
    this.upd(this.svc, this.Ch.RotationSpeed, this.speed());
    this.upd(this.intakeSvc, this.Ch.On, this.model.isOn(C.MAXXAIR.intake));
  }
}

/**
 * MaxxAir lid as a HomeKit Window: open = button 56, close = button 57 (press + release).
 * The controller has no lid position, so it is assumed from the last command; "Lid Moving" (60,
 * lit while available) or a timer ends the move.
 */
class MaxxLid extends Base {
  constructor(p, a, def) {
    super(p, a, def);
    const X = C.MAXXAIR;
    this.watch.add(X.lidMoving);
    if (typeof a.context.position !== 'number') a.context.position = 0;
    this.moving = null;
    const Ch = this.Ch;
    this.svc = this.service(this.S.Window, def.name);
    this.svc.getCharacteristic(Ch.CurrentPosition).onGet(this.g(() => a.context.position));
    this.svc.getCharacteristic(Ch.PositionState).onGet(this.g(() => this.posState()));
    this.svc.getCharacteristic(Ch.TargetPosition).setProps({ minStep: 100 })
      .onGet(this.g(() => (this.moving ? this.moving.target : a.context.position)))
      .onSet(this.s(async (v) => {
        const target = v >= 50 ? 100 : 0;
        const ok = await this.model.pressRelease(target === 100 ? X.lidOpen : X.lidClose);
        if (!ok) return false;
        clearTimeout(this.moving && this.moving.timer);
        this.moving = { target, sawMoving: false, timer: setTimeout(() => this.finish(), this.cfg.lidTravelMs) };
        this.refresh();
        return true;
      }));
    this.model.on('update', (id) => {
      if (id !== X.lidMoving || !this.moving) return;
      if (this.model.isAvailable(X.lidMoving)) this.moving.sawMoving = true;
      else if (this.moving.sawMoving) this.finish();
    });
    this.prune();
  }
  posState() {
    const P = this.Ch.PositionState;
    if (!this.moving) return P.STOPPED;
    return this.moving.target > this.acc.context.position ? P.INCREASING : P.DECREASING;
  }
  finish() {
    if (!this.moving) return;
    clearTimeout(this.moving.timer);
    this.acc.context.position = this.moving.target;
    this.moving = null;
    this.safeRefresh();
  }
  refresh() {
    this.upd(this.svc, this.Ch.CurrentPosition, this.acc.context.position);
    this.upd(this.svc, this.Ch.TargetPosition, this.moving ? this.moving.target : this.acc.context.position);
    this.upd(this.svc, this.Ch.PositionState, this.posState());
  }
}

// ---------------------------------------------------------------- battery

/**
 * House battery: HomeKit Battery service (level 222, low warning 250 or below the threshold,
 * charging from the sign of 219) plus an optional Humidity sensor tile that shows the charge
 * as a percentage, because the Home app gives a Battery-only accessory no tile of its own.
 */
class HouseBattery extends Base {
  constructor(p, a, def) {
    super(p, a, def);
    const D = C.DASH;
    [D.soc, D.batteryCurrent, D.lowChargeWarning].forEach((i) => this.watch.add(i));
    const Ch = this.Ch;
    if (this.cfg.batteryChargeTile) {
      this.tile = this.service(this.S.HumiditySensor, 'House Battery Charge');
      this.tile.getCharacteristic(Ch.CurrentRelativeHumidity).onGet(this.g(() => this.level() ?? 0));
    }
    this.bat = this.service(this.S.Battery, def.name);
    this.bat.getCharacteristic(Ch.BatteryLevel).onGet(this.g(() => this.level() ?? 0));
    this.bat.getCharacteristic(Ch.StatusLowBattery).onGet(this.g(() => this.low()));
    this.bat.getCharacteristic(Ch.ChargingState).onGet(this.g(() => this.charging()));
    if (this.tile) { try { this.tile.addLinkedService(this.bat); } catch (e) { /* ignore */ } }
    this.prune();
  }
  level() { const v = this.model.number(C.DASH.soc); return v === null ? null : clamp(Math.round(v), 0, 100); }
  low() {
    const L = this.Ch.StatusLowBattery;
    const lvl = this.level();
    if (this.model.isOn(C.DASH.lowChargeWarning)) return L.BATTERY_LEVEL_LOW;
    return lvl !== null && lvl < this.cfg.lowBatteryPercent ? L.BATTERY_LEVEL_LOW : L.BATTERY_LEVEL_NORMAL;
  }
  charging() {
    const S = this.Ch.ChargingState;
    const a = this.model.number(C.DASH.batteryCurrent);
    if (a === null) return S.NOT_CHARGING;
    const charge = this.cfg.chargingCurrentPositive ? a : -a;
    return charge > this.cfg.chargingThresholdAmps ? S.CHARGING : S.NOT_CHARGING;
  }
  refresh() {
    const lvl = this.level();
    if (this.tile) this.upd(this.tile, this.Ch.CurrentRelativeHumidity, lvl);
    this.upd(this.bat, this.Ch.BatteryLevel, lvl);
    this.upd(this.bat, this.Ch.StatusLowBattery, this.low());
    this.upd(this.bat, this.Ch.ChargingState, this.charging());
  }
}

// ---------------------------------------------------------------- lights

/** One light. Switches: own channel (momentary: one press toggles). Dimmers: on/off by the paired button, level 17/3. */
class Light extends Base {
  constructor(p, a, def) {
    super(p, a, def);
    const l = this.l = def.light;
    this.watch.add(l.id); if (l.pair) this.watch.add(l.pair);
    const Ch = this.Ch;
    this.svc = this.service(this.S.Lightbulb, def.name);
    this.svc.getCharacteristic(Ch.On).onGet(this.g(() => this.isOn())).onSet(this.s((v) => this.setOn(!!v)));
    if (l.kind === 'dimmer') {
      this.svc.getCharacteristic(Ch.Brightness).onGet(this.g(() => this.brightness()))
        .onSet(this.s((v) => this.setBrightness(v)));
    } else if (this.svc.testCharacteristic(Ch.Brightness)) {
      this.svc.removeCharacteristic(this.svc.getCharacteristic(Ch.Brightness));
    }
    this.lastOnSent = 0;
    this.prune();
  }
  isOn() { return lightIsOn(this.model, this.l); }
  brightness() {
    const st = this.model.state(this.l.id);
    return st && st.dimLevel !== null ? clamp(Math.round(st.dimLevel / 10), 0, 100) : (this.isOn() ? 100 : 0);
  }
  setOn(on) {
    this.lastOnSent = Date.now();
    if (this.l.kind === 'dimmer') {
      if (this.l.pair) return this.model.setSwitch(this.l.pair, on);
      return this.model.dim(this.l.id, on ? 1000 : 0);
    }
    return this.model.setSwitch(this.l.id, on);
  }
  /** Debounced like RV Remote's slider (it throttles to 0.4 s and always sends the final value). */
  setBrightness(v) {
    clearTimeout(this.dimTimer);
    this.dimTimer = setTimeout(async () => {
      try {
        if (v <= 0) { await this.setOn(false); return; }
        if (!this.isOn() && Date.now() - this.lastOnSent > 1500) await this.setOn(true);
        await this.model.dim(this.l.id, v * 10);
      } catch (e) { this.log.error('[' + this.def.name + '] dim: ' + e); }
    }, this.cfg.dimDebounceMs);
    return true;
  }
  refresh() {
    this.upd(this.svc, this.Ch.On, this.isOn());
    if (this.l.kind === 'dimmer') this.upd(this.svc, this.Ch.Brightness, this.brightness());
  }
}

function lightIsOn(model, l) {
  if (l.kind === 'dimmer') {
    const pair = l.pair && model.state(l.pair);
    if (pair && pair.on !== null) return pair.on === true;
    const st = model.state(l.id);
    return !!(st && st.on);
  }
  return model.isOn(l.id);
}

/**
 * All Interior / All Exterior Lights as a switch. Channels 1-4 never report "on" themselves,
 * so the state is "any light in that area is on" (RV Remote's interiorLightsOn).
 */
class AllLights extends Base {
  constructor(p, a, def) {
    super(p, a, def);
    this.lights = C.LIGHTS.filter((l) => l.area === def.area);
    for (const l of this.lights) { this.watch.add(l.id); if (l.pair) this.watch.add(l.pair); }
    this.svc = this.service(this.S.Switch, def.name);
    this.svc.getCharacteristic(this.Ch.On).onGet(this.g(() => this.anyOn()))
      .onSet(this.s((v) => this.model.tap(v ? def.onId : def.offId)));
    this.prune();
  }
  anyOn() {
    return this.lights.some((l) => {
      if (this.model.installed(l.id) === false) return false;
      const st = this.model.state(l.id);
      if (st && st.unavailable) return false;
      return lightIsOn(this.model, l);
    });
  }
  refresh() { this.upd(this.svc, this.Ch.On, this.anyOn()); }
}

// ---------------------------------------------------------------- blinds

/** A blind as a HomeKit WindowCovering; the motion logic lives in the BlindsCoordinator. */
class Blind extends Base {
  constructor(p, a, def) {
    super(p, a, def);
    this.b = def.blind;
    if (typeof a.context.position !== 'number') a.context.position = 100;
    const Ch = this.Ch;
    this.svc = this.service(this.S.WindowCovering, def.name);
    this.svc.getCharacteristic(Ch.CurrentPosition).onGet(this.g(() => this.p.blinds.currentPosition(this)));
    this.svc.getCharacteristic(Ch.TargetPosition).onGet(this.g(() => this.p.blinds.targetPosition(this)))
      .onSet(this.s((v) => this.p.blinds.request(this, v)));
    this.svc.getCharacteristic(Ch.PositionState).onGet(this.g(() => this.posState()));
    this.svc.getCharacteristic(Ch.HoldPosition).onSet(this.s((v) => (v ? this.p.blinds.hold(this) : true)));
    this.watch.add(this.b.up); this.watch.add(this.b.down);
    this.p.blinds.register(this);
    this.prune();
  }
  posState() {
    const P = this.Ch.PositionState;
    const m = this.p.blinds.motion(this);
    return !m ? P.STOPPED : m.dir === 'up' ? P.INCREASING : P.DECREASING;
  }
  dispose() { super.dispose(); this.p.blinds.unregister(this); }
  refresh() {
    this.upd(this.svc, this.Ch.CurrentPosition, this.p.blinds.currentPosition(this));
    this.upd(this.svc, this.Ch.TargetPosition, this.p.blinds.targetPosition(this));
    this.upd(this.svc, this.Ch.PositionState, this.posState());
  }
}

/**
 * One blind direction as a momentary Switch accessory ("Mid Blind Up", "Lower All Blinds", ...).
 * Mirrors one of RV Remote's explicit Up / Down buttons: turning it on sends the same
 * press + ~150 ms + release of that direction channel, every time, so a second tap while the
 * blind moves stops it exactly as RV Remote does. Turning it off sends nothing. It goes back
 * to off by itself after about 1 s. No position or movement state is kept or shown.
 */
class BlindButton extends Base {
  constructor(p, a, def) {
    super(p, a, def);
    this.channel = def.channel;
    this.timer = null;
    this.svc = this.service(this.S.Switch, def.name);
    this.svc.getCharacteristic(this.Ch.On)
      .onGet(this.g(() => this.timer !== null))
      .onSet(this.s(async (v) => {
        if (!v) { this.reset(); return true; }
        this.log.info('[' + def.name + '] Press');
        const ok = await this.model.pressRelease(this.channel);
        this.armReset(); // back to off after ~1 s, sent or not
        return ok;
      }));
    this.upd(this.svc, this.Ch.On, false);
    this.prune();
  }
  armReset() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.reset(), this.cfg.blindButtonResetMs);
    if (this.timer.unref) this.timer.unref();
  }
  reset() {
    if (this.timer === null) return;
    clearTimeout(this.timer);
    this.timer = null;
    this.upd(this.svc, this.Ch.On, false);
  }
  dispose() { super.dispose(); clearTimeout(this.timer); }
}

/**
 * Default v0.2.0 blind: one WindowCovering tile per blind that shows only the last command.
 * No position is known (the controller doesn't report it) and nothing is estimated, so no timers.
 * - Target 100 (open): press + release Up, then current = target = 100.
 * - Target 0 (closed): press + release Down, then current = target = 0.
 * - Target 1..99 (slider dragged to the middle): Stop = press + release the direction last sent
 *   (as RV Remote stops by tapping again), then current = target = that value.
 * Position state is always Stopped. The last direction and shown value are kept across restarts.
 */
class BlindSimple extends Base {
  constructor(p, a, def) {
    super(p, a, def);
    this.b = def.blind;
    const c = a.context;
    if (typeof c.position !== 'number' || c.position < 0 || c.position > 100) c.position = 100;
    const Ch = this.Ch;
    this.svc = this.service(this.S.WindowCovering, def.name);
    this.svc.getCharacteristic(Ch.CurrentPosition).onGet(this.g(() => c.position));
    this.svc.getCharacteristic(Ch.TargetPosition).onGet(this.g(() => c.position))
      .onSet(this.s((v) => this.setTarget(Number(v))));
    this.svc.getCharacteristic(Ch.PositionState).onGet(this.g(() => Ch.PositionState.STOPPED));
    this.svc.getCharacteristic(Ch.HoldPosition).onSet(this.s(() => this.stop('hold position')));
    this.prune();
    this.show();
  }

  async setTarget(v) {
    if (v >= 100) return this.send('up', 100);
    if (v <= 0) return this.send('down', 0);
    return this.stop('slider at ' + v, v);
  }

  async send(dir, shown) {
    const ch = dir === 'up' ? this.b.up : this.b.down;
    const ok = await this.model.pressRelease(ch);
    if (!ok) return false;
    this.acc.context.lastDir = dir;
    this.acc.context.position = shown;
    this.log.info('[' + this.def.name + '] ' + (dir === 'up' ? 'Up' : 'Down'));
    this.show();
    return true;
  }

  async stop(why, shown) {
    const c = this.acc.context;
    let dir = c.lastDir;
    if (dir !== 'up' && dir !== 'down') {
      // Nothing sent since the plug-in started: if the tile shows fully closed, Up was the last
      // direction that could have run; otherwise assume Down.
      dir = c.position === 0 ? 'up' : 'down';
    }
    const ok = await this.model.pressRelease(dir === 'up' ? this.b.up : this.b.down);
    if (!ok) return false;
    c.lastDir = dir;
    if (typeof shown === 'number') c.position = shown;
    this.log.info('[' + this.def.name + '] Stop (' + why + '): pressed ' + (dir === 'up' ? 'Up' : 'Down') + ' again');
    this.show();
    return true;
  }

  show() {
    const pos = this.acc.context.position;
    this.upd(this.svc, this.Ch.CurrentPosition, pos);
    this.upd(this.svc, this.Ch.TargetPosition, pos);
    this.upd(this.svc, this.Ch.PositionState, this.Ch.PositionState.STOPPED);
  }
  refresh() { this.show(); }
}

/**
 * Default v0.2.0 blind: a rocker. One WindowCovering tile per blind that rests at 50 %
 * (current = target = 50, stopped). Any target above 50 sends Up, any target below 50 sends Down
 * (press + ~150 ms + release, as RV Remote). After ~1 s current and target spring back to 50.
 * Sending the same direction again just sends that press again, which stops a moving blind, as
 * RV Remote does. A target of exactly 50 sends nothing. No position is tracked or estimated.
 */
class BlindRocker extends Base {
  constructor(p, a, def) {
    super(p, a, def);
    this.b = def.blind;
    this.timer = null;
    this.shown = 50;
    const Ch = this.Ch;
    this.svc = this.service(this.S.WindowCovering, def.name);
    this.svc.getCharacteristic(Ch.CurrentPosition).onGet(this.g(() => this.shown));
    this.svc.getCharacteristic(Ch.TargetPosition).onGet(this.g(() => this.shown))
      .onSet(this.s((v) => this.setTarget(Number(v))));
    this.svc.getCharacteristic(Ch.PositionState).onGet(this.g(() => Ch.PositionState.STOPPED));
    this.svc.getCharacteristic(Ch.HoldPosition).onSet(() => { this.spring(); });
    this.prune();
    this.acc.context.position = 50; // drop any v0.1.0 estimate
    this.show();
  }

  async setTarget(v) {
    if (v === 50) { this.spring(); return true; }
    const up = v > 50;
    const ok = await this.model.pressRelease(up ? this.b.up : this.b.down);
    if (!ok) { this.spring(); return false; }
    this.log.info('[' + this.def.name + '] ' + (up ? 'Up' : 'Down'));
    this.shown = up ? 100 : 0;
    this.show();
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.spring(), this.cfg.blindRockerResetMs);
    if (this.timer.unref) this.timer.unref();
    return true;
  }

  spring() {
    clearTimeout(this.timer);
    this.timer = null;
    this.shown = 50;
    this.show();
  }

  show() {
    this.upd(this.svc, this.Ch.CurrentPosition, this.shown);
    this.upd(this.svc, this.Ch.TargetPosition, this.shown);
    this.upd(this.svc, this.Ch.PositionState, this.Ch.PositionState.STOPPED);
  }
  refresh() { this.show(); }
  dispose() { super.dispose(); clearTimeout(this.timer); }
}

/**
 * Default v0.4.0 blind: ONE accessory per blind holding two momentary Switch services, "Up" and "Down".
 * Both rest Off. Turning either On sends the same press + ~150 ms + release RV Remote sends, then
 * flips back to Off after ~1 s (blindButtonResetMs). Tapping a switch again stops a moving blind
 * (no separate Stop button). Turning Off manually sends nothing. Reuses the v0.1.0 blind UUID so
 * room assignments survive upgrades; prune() removes any old WindowCovering service cleanly.
 */
class BlindSwitches extends Base {
  constructor(p, a, def) {
    super(p, a, def);
    this.b = def.blind;
    this.timers = { up: null, down: null };
    this.svcs = {
      up: this.service(this.S.Switch, this.def.name + ' Up', 'up'),
      down: this.service(this.S.Switch, this.def.name + ' Down', 'down'),
    };
    this.bind('up', 'Up', this.b.up);
    this.bind('down', 'Down', this.b.down);
    // 0.4.6: give each Switch its own name ("Up" / "Down") in the Home app. Switch has no ConfiguredName by
    // default in HAP-NodeJS, so Base.service() never set it and Home showed two identical switches.
    this.nameSwitch(this.svcs.up, this.def.name + ' Up', 'Up');
    this.nameSwitch(this.svcs.down, this.def.name + ' Down', 'Down');
    delete a.context.position;
    delete a.context.lastDir;
    this.prune();
  }

  /**
   * Add ConfiguredName to a Switch service and set it to the fully qualified label ("All Blinds Up").
   * Replaced when missing/blank or still the bare 0.4.6 name ("Up" / "Down"); any other name
   * (a rename made in the Home app) is kept.
   */
  nameSwitch(svc, label, bare) {
    const cn = this.Ch.ConfiguredName;
    if (!cn) return;
    try {
      if (!svc.testCharacteristic(cn)) svc.addOptionalCharacteristic(cn);
      const c = svc.getCharacteristic(cn);
      const v = c.value === undefined || c.value === null ? '' : String(c.value).trim();
      if (v === '' || v.toLowerCase() === bare.toLowerCase()) c.updateValue(label);
    } catch (e) { /* older HAP without ConfiguredName */ }
  }

  bind(dir, label, channel) {
    const svc = this.svcs[dir];
    svc.getCharacteristic(this.Ch.On)
      .onGet(this.g(() => this.timers[dir] !== null))
      .onSet(this.s(async (v) => {
        if (!v) { this.reset(dir); return true; }
        this.log.info('[' + this.def.name + '] ' + label);
        const ok = await this.model.pressRelease(channel);
        if (!ok) { this.reset(dir); return false; }
        this.armReset(dir);
        return true;
      }));
    this.upd(svc, this.Ch.On, false);
  }

  armReset(dir) {
    clearTimeout(this.timers[dir]);
    this.timers[dir] = setTimeout(() => this.reset(dir), this.cfg.blindButtonResetMs);
    if (this.timers[dir].unref) this.timers[dir].unref();
  }

  reset(dir) {
    clearTimeout(this.timers[dir]);
    this.timers[dir] = null;
    this.upd(this.svcs[dir], this.Ch.On, false);
  }

  dispose() {
    super.dispose();
    clearTimeout(this.timers.up);
    clearTimeout(this.timers.down);
  }
}

const HANDLERS = {
  temperature: TemperatureSensor, thermostat: Thermostat, acMode: AcModeSwitch, acFan: AcFan, acTurbo: AcTurbo,
  timberlineMode: TimberlineMode, switch: SwitchChannel, maxxFan: MaxxFan, maxxLid: MaxxLid, battery: HouseBattery,
  light: Light, allLights: AllLights, blind: Blind, blindSimple: BlindSimple, blindSwitches: BlindSwitches, blindRocker: BlindRocker, blindButton: BlindButton,
};

/** Home app category per accessory type (for the icon shown while pairing). */
function categoryFor(hap, type) {
  const K = hap.Categories;
  return ({
    temperature: K.SENSOR, thermostat: K.THERMOSTAT, acMode: K.SWITCH, acFan: K.FAN, acTurbo: K.SWITCH,
    timberlineMode: K.SWITCH, switch: K.SWITCH, maxxFan: K.FAN, maxxLid: K.WINDOW, battery: K.SENSOR,
    light: K.LIGHTBULB, allLights: K.SWITCH, blind: K.WINDOW_COVERING, blindSimple: K.WINDOW_COVERING, blindSwitches: K.SWITCH, blindRocker: K.WINDOW_COVERING, blindButton: K.SWITCH, tpms: K.SENSOR,
  })[type] ?? K.OTHER;
}

module.exports = { HANDLERS, categoryFor, lightIsOn, Base };
