import assert from 'node:assert/strict';
import { createSocket } from 'node:dgram';
import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { test } from 'node:test';
import { NetGuard } from '@atc-web/atc-service-core/http';
import { Checker } from '../src/net/checker.js';
import { MonitorAlerts } from '../src/net/monitor-alerts.js';

/** A server counting requests, and a guard whose DNS answers 127.0.0.1 only after `delayMs`. @param {number} delayMs */
async function slowDns(delayMs) {
  let hits = 0;
  const server = createServer((_req, res) => { hits += 1; res.writeHead(200).end('ok'); });
  server.on('connection', () => { hits += 1; });
  await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
  const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
  const lookup = /** @type {any} */ (() => new Promise((r) => setTimeout(() => r([{ address: '127.0.0.1', family: 4 }]), delayMs)));
  const guard = new NetGuard({ allowHttp: true, allowPrivate: true, allowedHosts: ['mon.example'], lookup });
  return { guard, url: `http://mon.example:${port}/ok`, hits: () => hits, close: () => { server.closeAllConnections(); server.close(); } };
}

const row = (/** @type {object} */ o) => /** @type {any} */ ({ id: 'x', kind: 'http', url: '', method: 'GET', timeout_ms: 150, expect_status: '[200]', origin: 'api', interval_sec: 60, created_at: 0, ...o });

for (const kind of ['http', 'tcp']) {
  test(`Checker (${kind}): a DNS lookup that outlives the monitor timeout fails the check at the deadline and contacts nothing`, async () => {
    const s = await slowDns(600);
    try {
      const r = await new Checker({ guard: s.guard }).check(row({ kind, url: s.url }));
      assert.equal(r.ok, false);
      assert.equal(r.error, 'timed out after 150ms resolving the address');
      assert.ok(r.latencyMs >= 140 && r.latencyMs < 500, `ended at the 150 ms budget, took ${r.latencyMs} ms`);
      await new Promise((res) => setTimeout(res, 650));
      assert.equal(s.hits(), 0);
    } finally {
      s.close();
    }
  });
}

test('Checker: a lookup inside the budget leaves the rest of it to the check, which passes', async () => {
  const s = await slowDns(20);
  try {
    const r = await new Checker({ guard: s.guard }).check(row({ url: s.url, timeout_ms: 1000 }));
    assert.deepEqual([r.ok, r.status], [true, 200]);
  } finally {
    s.close();
  }
});

test('Checker (tls): a peer that never finishes the handshake is disconnected at the deadline, however long the lookup took', async (t) => {
  let open = 0;
  const server = createTcpServer((socket) => {
    open += 1;
    socket.on('error', () => {}).on('close', () => { open -= 1; }).resume();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
  t.after(() => server.close());
  const lookup = /** @type {any} */ (() => new Promise((r) => setTimeout(() => r([{ address: '127.0.0.1', family: 4 }]), 250)));
  const guard = new NetGuard({ allowPrivate: true, allowedHosts: ['mon.example'], lookup });
  const url = `https://mon.example:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`;
  const r = await new Checker({ guard }).check(row({ kind: 'tls', url, timeout_ms: 400 }));
  assert.deepEqual([r.ok, r.error], [false, 'timed out after 400ms']);
  await new Promise((res) => setTimeout(res, 80));
  assert.equal(open, 0, 'no connection outlives the check');
});

test('Checker (dns): servers that never answer share the monitor timeout', async (t) => {
  const silent = await Promise.all([0, 1, 2].map(() => new Promise((r) => { const s = createSocket('udp4'); s.bind(0, '127.0.0.1', () => r(s)); })));
  t.after(() => { for (const s of silent) s.close(); });
  const checker = new Checker({ guard: new NetGuard(), dnsServers: silent.map((s) => `127.0.0.1:${s.address().port}`) });
  const r = await checker.check(row({ kind: 'dns', url: 'mon.example', dns_type: 'A', timeout_ms: 300 }));
  assert.deepEqual([r.ok, r.error], [false, 'A lookup failed: ETIMEOUT']);
  assert.ok(r.latencyMs < 550, `ended at the 300 ms budget, took ${r.latencyMs} ms`);
});

test('MonitorAlerts: a webhook DNS lookup that outlives ALERT_WEBHOOK_TIMEOUT_MS fails at the deadline and sends nothing', async () => {
  const s = await slowDns(600);
  try {
    const alerts = new MonitorAlerts({ webhook: /** @type {any} */ ({ secret: 's'.repeat(32), timeoutMs: 150, allowHttp: true, allowPrivate: true, allowedHosts: ['mon.example'] }), guard: s.guard });
    const started = performance.now();
    await assert.rejects(alerts.post(s.url.replace('/ok', '/hook'), '{}', 'k'), /^Error: receiver timed out after 150ms resolving the address$/);
    const took = performance.now() - started;
    assert.ok(took >= 140 && took < 500, `ended at the 150 ms budget, took ${Math.round(took)} ms`);
    await new Promise((res) => setTimeout(res, 650));
    assert.equal(s.hits(), 0);
  } finally {
    s.close();
  }
});
