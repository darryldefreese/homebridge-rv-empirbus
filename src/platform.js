'use strict';
const fs = require('fs');
const path = require('path');
const { EmpirBusClient } = require('./client');
const { RVModel } = require('./model');
const { BlindsCoordinator } = require('./blinds');
const { HANDLERS, categoryFor, Base } = require('./accessories');
const { makeTvDefs, makeTvHandler } = require('./tv');
const C = require('./catalog');
const TP = require('./tpms');
HANDLERS.tpms = TP.TpmsSensor; // registered here to avoid a circular require (tpms.js extends accessories.Base)

const PLUGIN_NAME = 'homebridge-rv-empirbus';
const PLATFORM_NAME = 'RVEmpirBus';
// Generic placeholder used when neither Homebridge's config.json ("url") nor a local
// local.config.json ("controllerUrl") gives the controller address.
const DEFAULT_URL = 'ws://empirbus.local:8888/ws';
// Optional, gitignored, per-install file (see local.config.example.json). Never published.
const LOCAL_CONFIG_PATH = path.join(__dirname, '..', 'local.config.json');

/** Controller URL from local.config.json, or null if the file is missing/unreadable/empty. */
function localControllerUrl(file = LOCAL_CONFIG_PATH) {
  try {
    const local = JSON.parse(fs.readFileSync(file, 'utf8'));
    const u = local && typeof local.controllerUrl === 'string' ? local.controllerUrl.trim() : '';
    return u || null;
  } catch (e) {
    return null;
  }
}

function normalizeConfig(config = {}) {
  const num = (v, d, lo, hi) => { const n = Number(v); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : d; };
  const list = (v) => (Array.isArray(v) ? v : typeof v === 'string' && v.trim() ? v.split(',') : []).map((x) => String(x).trim().toLowerCase()).filter(Boolean);
  // Priority: "url" in Homebridge's config.json > controllerUrl in local.config.json > generic default.
  let url = typeof config.url === 'string' && config.url.trim() ? config.url.trim() : (localControllerUrl() || DEFAULT_URL);
  if (!/^wss?:\/\//i.test(url)) url = 'ws://' + url;
  return {
    name: config.name || 'RV',
    url,
    include: list(config.include),
    exclude: list(config.exclude),
    hideUninstalled: config.hideUninstalled !== false,
    temperatureUnit: config.temperatureUnit === 'C' ? 'C' : 'F',
    batteryChargeTile: config.batteryChargeTile !== false,
    lowBatteryPercent: num(config.lowBatteryPercent, 20, 0, 100),
    chargingCurrentPositive: config.chargingCurrentPositive !== false,
    chargingThresholdAmps: num(config.chargingThresholdAmps, 0.3, 0, 50),
    blindStyle: ['switches', 'rocker', 'simple', 'buttons', 'covering'].includes(config.blindStyle) ? config.blindStyle : 'switches',
    blindRockerResetMs: num(config.blindRockerResetSeconds, 1, 0.2, 10) * 1000,
    blindButtonResetMs: num(config.blindButtonResetSeconds, 1, 0.2, 10) * 1000,
    blindTravelSeconds: num(config.blindTravelSeconds, 20, 3, 120),
    blindPartialPositions: config.blindPartialPositions !== false,
    blindBatchMs: num(config.blindBatchMs, 400, 50, 3000),
    lidTravelMs: num(config.lidTravelSeconds, 20, 3, 120) * 1000,
    setpointStepF: num(config.setpointStepF, 1, 0.5, 5),
    setpointTapGapMs: num(config.setpointTapGapMs, 400, 150, 3000),
    setpointConfirmMs: 4000,
    dimDebounceMs: num(config.dimDebounceMs, 300, 0, 2000),
    offlineGraceMs: num(config.offlineGraceSeconds, 15, 0, 600) * 1000,
    connectTimeoutMs: num(config.connectTimeoutSeconds, 8, 2, 60) * 1000,
    silenceTimeoutMs: num(config.silenceTimeoutSeconds, 20, 8, 300) * 1000,
    backoffMaxMs: num(config.maxRetrySeconds, 60, 5, 600) * 1000,
    logFrames: config.logFrames === true,
    // 0.4.9: Mercedes Sprinter TPMS leak sensors, read from the Pi's local rover API.
    tpmsSensors: config.tpmsSensors !== false,
    mercedesUrl: typeof config.mercedesUrl === 'string' && /^https?:\/\//i.test(config.mercedesUrl.trim()) ? config.mercedesUrl.trim() : TP.DEFAULT_MERCEDES_URL,
    tpmsPollMs: num(config.tpmsPollMinutes, 5, 1, 60) * 60 * 1000,
  };
}

/** Accessory definitions after include / exclude (matched on name or key, case-insensitive). */
function selectDefs(cfg, defs = C.accessoryDefs({ blindStyle: cfg.blindStyle })) {
  const hit = (d, l) => l.includes(d.name.toLowerCase()) || l.includes(d.key) || l.includes(d.group) ||
    (d.aliases || []).some((a) => l.includes(a.toLowerCase()));
  return defs.filter((d) => (cfg.include.length === 0 || hit(d, cfg.include)) && !hit(d, cfg.exclude));
}

class RVEmpirBusPlatform {
  constructor(log, config, api) {
    this.log = log;
    this.api = api;
    this.cfg = normalizeConfig(config || {});
    this.version = require('../package.json').version;
    this.cached = new Map(); // uuid -> PlatformAccessory
    this.handlers = new Map(); // uuid -> handler
    this.uninstalled = new Set();
    this.gatesSettled = false;
    this.client = new EmpirBusClient({
      url: this.cfg.url, ids: C.subscribeIDs(), log,
      connectTimeoutMs: this.cfg.connectTimeoutMs, silenceTimeoutMs: this.cfg.silenceTimeoutMs, backoffMaxMs: this.cfg.backoffMaxMs,
    });
    if (this.cfg.logFrames) this.client.on('frame', (dir, text) => log.debug('[EmpirBus] ' + (dir === 'in' ? '<- ' : '-> ') + text));
    this.model = new RVModel(this.client, { log });
    this.blinds = this.cfg.blindStyle === 'covering' ? new BlindsCoordinator(this) : null;
    this.tpms = this.cfg.tpmsSensors ? new TP.TpmsPoller(this) : null;
    this.gateFile = api && api.user && api.user.storagePath ? path.join(api.user.storagePath(), 'rv-empirbus-uninstalled.json') : null;
    this.loadUninstalled();

    if (!api) return;
    api.on('didFinishLaunching', () => {
      try { this.launch(); } catch (e) { log.error('[EmpirBus] Startup failed: ' + (e && e.stack || e)); }
    });
    api.on('shutdown', () => { try { this.client.stop(); } catch (e) { /* ignore */ } try { if (this.tpms) this.tpms.stop(); } catch (e) { /* ignore */ } });
  }

  configureAccessory(accessory) { this.cached.set(accessory.UUID, accessory); }

  uuidFor(def) { return this.api.hap.uuid.generate(PLUGIN_NAME + ':' + def.key); }

  launch() {
    this.log.info('[EmpirBus] Controller ' + this.cfg.url + '. The plug-in only listens and sends commands you make; ' +
      'it should be able to share the controller with the Garmin screen and RV Remote (a second simultaneous connection is not yet confirmed on this coach).');
    this.reconcile();
    this.publishTvs();
    this.model.on('update', (id) => { if (!this.gatesSettled && Object.prototype.hasOwnProperty.call(C.OPTION_GATES, id)) this.maybeSettleGates(); });
    this.model.on('connection', (s) => {
      if (s === 'connected' && !this.gatesSettled) setTimeout(() => this.maybeSettleGates(true), 5000).unref?.();
    });
    this.client.start();
    if (this.tpms) {
      try { this.tpms.start(); } catch (e) { log.error('[TPMS] Could not start polling: ' + (e && e.stack || e)); }
    }
  }

  /**
   * RV A/C and Timberline as Television accessories. Homebridge requires TVs to be published as
   * external accessories (each paired on its own in Home with the bridge's setup code); they are
   * not cached and not passed to registerPlatformAccessories.
   */
  publishTvs() {
    if (!this.api.publishExternalAccessories) { this.log.warn('[EmpirBus] This Homebridge cannot publish external accessories; TV pickers skipped.'); return; }
    const TvPicker = makeTvHandler(Base);
    const accs = [];
    this.tvHandlers = [];
    for (const def of makeTvDefs()) {
      if (this.cfg.exclude.includes(def.name.toLowerCase()) || this.cfg.exclude.includes(def.key) || this.cfg.exclude.includes('climate')) continue;
      if (this.cfg.include.length && !(this.cfg.include.includes(def.name.toLowerCase()) || this.cfg.include.includes(def.key) || this.cfg.include.includes('climate'))) continue;
      const acc = new this.api.platformAccessory(def.name, this.api.hap.uuid.generate(PLUGIN_NAME + ':' + def.key), this.api.hap.Categories.TELEVISION);
      try { this.tvHandlers.push(new TvPicker(this, acc, def)); accs.push(acc); } catch (e) { this.log.error('[EmpirBus] ' + def.name + ': ' + (e && e.stack || e)); }
    }
    if (!accs.length) return;
    this.api.publishExternalAccessories(PLUGIN_NAME, accs);
    this.log.info('[EmpirBus] Published ' + accs.length + ' TV accessories: ' + accs.map((a) => a.displayName).join(', ') +
      '. Add each one in Home (+, Add Accessory, More options) with the bridge setup code.');
  }

  desiredDefs() {
    const tpms = this.cfg.tpmsSensors ? selectDefs(this.cfg, TP.TPMS_DEFS) : [];
    return selectDefs(this.cfg).filter((d) => !(this.cfg.hideUninstalled && this.uninstalled.has(d.key))).concat(tpms);
  }

  reconcile() {
    const want = new Map(this.desiredDefs().map((d) => [this.uuidFor(d), d]));
    const toRegister = [];
    const toUpdate = [];
    const svcSig = (a) => a.services.map((x) => x.UUID + ':' + (x.subtype || '')).sort().join('|');
    for (const [uuid, def] of want) {
      let acc = this.cached.get(uuid);
      const existed = Boolean(acc);
      const beforeSig = existed ? svcSig(acc) : '';
      if (!acc) {
        acc = new this.api.platformAccessory(def.name, uuid, categoryFor(this.api.hap, def.type));
        acc.context.key = def.key;
        this.cached.set(uuid, acc);
        toRegister.push(acc);
      }
      if (!this.handlers.has(uuid)) {
        const H = HANDLERS[def.type];
        try { this.handlers.set(uuid, new H(this, acc, def)); } catch (e) { this.log.error('[EmpirBus] ' + def.name + ': ' + (e && e.stack || e)); }
        if (existed && svcSig(acc) !== beforeSig) toUpdate.push(acc);
      }
    }
    if (toRegister.length) {
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, toRegister);
      this.log.info('[EmpirBus] Added ' + toRegister.length + ' accessories: ' + toRegister.map((a) => a.displayName).join(', '));
    }
    if (toUpdate.length && this.api.updatePlatformAccessories) {
      this.api.updatePlatformAccessories(toUpdate);
      this.log.info('[EmpirBus] Updated ' + toUpdate.length + ' accessories: ' + toUpdate.map((a) => a.displayName).join(', '));
    }
    const toRemove = [];
    for (const [uuid, acc] of this.cached) {
      if (want.has(uuid)) continue;
      const h = this.handlers.get(uuid);
      if (h) { h.dispose(); this.handlers.delete(uuid); }
      toRemove.push(acc);
      this.cached.delete(uuid);
    }
    if (toRemove.length) {
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, toRemove);
      this.log.info('[EmpirBus] Removed ' + toRemove.length + ' accessories: ' + toRemove.map((a) => a.displayName).join(', '));
    }
  }

  /** Once the OEM option channels have reported, hide accessories for options this coach does not have. */
  maybeSettleGates(force = false) {
    if (this.gatesSettled) return;
    const defs = selectDefs(this.cfg);
    const gateIds = new Set();
    for (const d of defs) for (const ch of d.channels) if (C.GATE_OF[ch] !== undefined) gateIds.add(C.GATE_OF[ch]);
    const known = Array.from(gateIds).every((g) => { const st = this.model.state(g); return st && st.on !== null; });
    if (!known && !force) return;
    if (!known) this.log.debug('[EmpirBus] Some option channels did not report; treating them as installed.');
    this.gatesSettled = true;
    const un = new Set();
    for (const d of defs) if (d.channels.some((ch) => this.model.installed(ch) === false)) un.add(d.key);
    const changed = un.size !== this.uninstalled.size || Array.from(un).some((k) => !this.uninstalled.has(k));
    this.uninstalled = un;
    if (un.size) this.log.info('[EmpirBus] Not installed on this coach (per its OEM options): ' + defs.filter((d) => un.has(d.key)).map((d) => d.name).join(', ') + (this.cfg.hideUninstalled ? ' - hidden.' : '.'));
    if (changed) { this.saveUninstalled(); this.reconcile(); }
  }

  loadUninstalled() {
    if (!this.gateFile) return;
    try { this.uninstalled = new Set(JSON.parse(fs.readFileSync(this.gateFile, 'utf8'))); } catch (e) { /* first run */ }
  }
  saveUninstalled() {
    if (!this.gateFile) return;
    try { fs.writeFileSync(this.gateFile, JSON.stringify(Array.from(this.uninstalled))); } catch (e) { this.log.debug('[EmpirBus] Could not save ' + this.gateFile + ': ' + e); }
  }
}

module.exports = { RVEmpirBusPlatform, PLUGIN_NAME, PLATFORM_NAME, DEFAULT_URL, LOCAL_CONFIG_PATH, localControllerUrl, normalizeConfig, selectDefs };
