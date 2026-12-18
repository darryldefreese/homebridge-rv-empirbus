'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('net');
const { EmpirBusClient } = require('../src/client');
const { MockController, S } = require('./mock-controller');
const { Commands, encodeFrame } = require('../src/protocol');

const quiet = () => { const lines = []; const f = (lvl) => (m) => lines.push(lvl + ' ' + m); return { lines, info: f('info'), warn: f('warn'), debug: f('debug'), error: f('error') }; };
const until = async (pred, ms = 3000) => { const t0 = Date.now(); while (!pred()) { if (Date.now() - t0 > ms) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 20)); } };

test('bootstrap: subscribe list + N2K, 49/1 twice after first rx, heartbeat acks, statuses', async () => {
  const mock = new MockController({ heartbeatMs: 200 });
  await mock.ready;
  mock.set(S.scalar(94, 0, 22, 294150)).set(S.toggle(68, 1));
  const c = new EmpirBusClient({ url: mock.url, ids: [94, 68, 1], log: quiet(), sessionOptions: { periodicHeartbeat: false } });
  const statuses = [];
  c.on('status', (u) => statuses.push(u));
  c.start();
  await until(() => statuses.length >= 2 && mock.received.filter((f) => f.messageType === 128).length >= 2);
  const out = mock.received.map((f) => encodeFrame(f));
  assert.equal(out[0], encodeFrame(Commands.subscribe([1, 68, 94])));
  assert.equal(out[1], encodeFrame(Commands.subscribeN2K()));
  assert.equal(out.filter((t) => t === encodeFrame(Commands.systemRequest())).length, 2);
  assert.ok(out.includes(encodeFrame(Commands.heartbeatAck())));
  assert.equal(c.state, 'connected');
  assert.deepEqual(statuses.map((u) => u.id).sort((a, b) => a - b), [68, 94]);
  assert.equal(await c.send(Commands.toggle(68, true)), true);
  await until(() => mock.commands().length === 1);
  c.stop();
  assert.equal(await c.send(Commands.toggle(68, true)), false, 'not connected -> false, no throw');
  await mock.close();
});

test('reconnects with backoff after the controller drops the link', async () => {
  const mock = new MockController({ heartbeatMs: 200 });
  await mock.ready;
  const log = quiet();
  const c = new EmpirBusClient({ url: mock.url, ids: [1], log, backoffBaseMs: 100, backoffMaxMs: 400 });
  const states = [];
  c.on('state', (s) => states.push(s));
  c.start();
  await until(() => c.state === 'connected');
  mock.dropAll();
  await until(() => states.includes('waiting'));
  await until(() => c.state === 'connected' && states.filter((s) => s === 'connected').length === 2);
  assert.ok(log.lines.some((l) => l.includes('Lost connection')));
  c.stop();
  await mock.close();
});

test('silent controller is dropped by the watchdog (no data for silenceTimeout)', async () => {
  const mock = new MockController({ heartbeatMs: 100000 });
  await mock.ready;
  const log = quiet();
  const c = new EmpirBusClient({ url: mock.url, ids: [1], log, silenceTimeoutMs: 600, tickMs: 50, backoffBaseMs: 5000 });
  c.start();
  await until(() => c.state === 'connected');
  await until(() => c.state === 'waiting', 3000);
  assert.ok(log.lines.some((l) => l.includes('no data from controller')));
  c.stop();
  await mock.close();
});

test('unreachable controller never throws, logs once, keeps retrying', async () => {
  const srv = net.createServer(); await new Promise((r) => srv.listen(0, r));
  const port = srv.address().port; await new Promise((r) => srv.close(r)); // closed port -> ECONNREFUSED
  const log = quiet();
  const c = new EmpirBusClient({ url: 'ws://127.0.0.1:' + port + '/ws', ids: [1], log, backoffBaseMs: 50, backoffMaxMs: 100 });
  let waits = 0; c.on('state', (s) => { if (s === 'waiting') waits++; });
  c.start();
  await until(() => c.failures >= 4, 5000);
  c.stop();
  const warns = log.lines.filter((l) => l.startsWith('warn'));
  assert.equal(warns.length, 1, 'repeat failures go to debug: ' + warns.join(' | '));
  assert.match(warns[0], /refused/);
  assert.ok(waits >= 1);
});

test('connect timeout when the host accepts TCP but never answers', async () => {
  const srv = net.createServer(() => {}); await new Promise((r) => srv.listen(0, r));
  const log = quiet();
  const c = new EmpirBusClient({ url: 'ws://127.0.0.1:' + srv.address().port + '/ws', ids: [1], log, connectTimeoutMs: 400, tickMs: 50, backoffBaseMs: 10000 });
  c.start();
  await until(() => c.state === 'waiting', 3000);
  c.stop();
  srv.close();
  assert.ok(log.lines.some((l) => /Timed out|timeout/i.test(l)));
});

test('two clients at once (plug-in next to RV Remote) both get statuses; a rejecting controller just retries', async () => {
  const mock = new MockController({ heartbeatMs: 200 });
  await mock.ready;
  mock.set(S.toggle(68, 1));
  const a = new EmpirBusClient({ url: mock.url, ids: [68], log: quiet() });
  const b = new EmpirBusClient({ url: mock.url, ids: [68], log: quiet() });
  let na = 0, nb = 0; a.on('status', () => na++); b.on('status', () => nb++);
  a.start(); b.start();
  await until(() => na > 0 && nb > 0);
  mock.push(S.toggle(68, 0));
  await until(() => na > 1 && nb > 1);
  a.stop(); b.stop();
  await mock.close();

  const busy = new MockController({ heartbeatMs: 200, rejectSecond: true });
  await busy.ready;
  const first = new EmpirBusClient({ url: busy.url, ids: [68], log: quiet() });
  first.start(); await until(() => first.state === 'connected');
  const log = quiet();
  const second = new EmpirBusClient({ url: busy.url, ids: [68], log, backoffBaseMs: 50, backoffMaxMs: 100 });
  second.start();
  await until(() => second.failures >= 2);
  assert.ok(log.lines.some((l) => /closed the connection/.test(l)));
  first.stop(); second.stop();
  await busy.close();
});
