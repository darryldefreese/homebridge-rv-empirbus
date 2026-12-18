'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DEFAULT_URL, LOCAL_CONFIG_PATH, localControllerUrl, normalizeConfig } = require('../src/platform');

test('controller URL: "url" in Homebridge config.json always wins (backwards compatible)', () => {
  assert.equal(normalizeConfig({ url: 'ws://127.0.0.1:18888/ws' }).url, 'ws://127.0.0.1:18888/ws');
  assert.equal(normalizeConfig({ url: '192.168.1.100:8888' }).url, 'ws://192.168.1.100:8888');
});

test('controller URL: falls back to local.config.json, then to the generic default', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rv-local-'));
  const f = path.join(dir, 'local.config.json');
  assert.equal(localControllerUrl(f), null, 'missing file');
  fs.writeFileSync(f, '{ not json');
  assert.equal(localControllerUrl(f), null, 'invalid JSON');
  fs.writeFileSync(f, JSON.stringify({ controllerUrl: '   ' }));
  assert.equal(localControllerUrl(f), null, 'blank value');
  fs.writeFileSync(f, JSON.stringify({ controllerUrl: ' ws://192.168.1.100:8888/ws ', deploy: { sshTarget: 'x' } }));
  assert.equal(localControllerUrl(f), 'ws://192.168.1.100:8888/ws');
  fs.rmSync(dir, { recursive: true, force: true });

  assert.equal(DEFAULT_URL, 'ws://empirbus.local:8888/ws');
  // Without "url", the result is the local file's value if the install has one, else the generic default.
  assert.equal(normalizeConfig({}).url, localControllerUrl(LOCAL_CONFIG_PATH) || DEFAULT_URL);
});
