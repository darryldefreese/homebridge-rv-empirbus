#!/usr/bin/env node
'use strict';
// Dev only: a fake Grech controller (seeded from the 2026-11-30 capture) for trying the plug-in
// without the coach. Usage: node tools/mock-server.js  -> prints its ws:// URL.
const { MockController } = require('../test/mock-controller');
const { seed, coach } = require('../test/coach');
const m = new MockController({ heartbeatMs: 4000, onCommand: (f, c) => { console.log('cmd', JSON.stringify(f.data), 'type', f.messageType + '/' + f.messageCmd); coach(f, c); } });
m.ready.then(() => { seed(m); console.log('Mock controller at ' + m.url); });
