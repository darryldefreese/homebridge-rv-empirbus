'use strict';
/** Minimal Homebridge API stand-in built on the real HAP-NodeJS used by Homebridge 2.x. */
const { EventEmitter } = require('events');
const os = require('os');
const fs = require('fs');
const path = require('path');
const hap = require('@homebridge/hap-nodejs');

class FakePlatformAccessory {
  constructor(displayName, uuid, category) {
    this._a = new hap.Accessory(displayName, uuid);
    this.displayName = displayName; this.UUID = uuid; this.category = category; this.context = {};
  }
  get services() { return this._a.services; }
  getService(t) { return this._a.getService(t); }
  getServiceById(t, s) { return this._a.getServiceById(t, s); }
  addService(...a) { return this._a.addService(...a); }
  removeService(s) { return this._a.removeService(s); }
}

function makeApi() {
  const api = new EventEmitter();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-'));
  api.hap = hap;
  api.platformAccessory = FakePlatformAccessory;
  api.user = { storagePath: () => dir };
  api.registered = new Map();
  api.updated = [];
  api.updatePlatformAccessories = (accs) => { api.updated.push(...accs); };
  api.external = [];
  api.publishExternalAccessories = (plugin, accs) => { api.external.push(...accs); };
  api.registerPlatformAccessories = (plugin, platform, accs) => { for (const a of accs) api.registered.set(a.UUID, a); };
  api.unregisterPlatformAccessories = (plugin, platform, accs) => { for (const a of accs) api.registered.delete(a.UUID); };
  return api;
}

function makeLog() {
  const lines = [];
  const f = (lvl) => (m) => lines.push(lvl + ' ' + m);
  return { lines, info: f('info'), warn: f('warn'), debug: f('debug'), error: f('error'), success: f('info') };
}

module.exports = { makeApi, makeLog, hap, FakePlatformAccessory };
