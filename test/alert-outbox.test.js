import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Database } from '../src/db.js';
import { AlertOutbox } from '../src/domain/alert-outbox.js';
import { DeliveryQueue } from '../src/domain/delivery-queue.js';
import { Notifier } from '../src/net/notifier.js';
import { buildApp, manualClock, testService } from './helpers.js';

const URL_ = 'https://api.example.com/health';
const FAIL = { ok: false, status: 503, latencyMs: 4, error: 'unexpected status 503' };
const OK = { ok: true, status: 200, latencyMs: 4, error: null };

/** atc-notify as a fetch: `state.answer` decides, `state.keys` is what it accepted, once per key. */
function notify() {
  /** @type {{ answer: () => Response, tries: number, accepted: string[], to: string[][] }} */
  const state = { answer: () => new Response('{}', { status: 202 }), tries: 0, accepted: [], to: [] };
  const fetch = /** @type {any} */ (async (/** @type {string} */ _url, /** @type {any} */ init) => {
    state.tries++;
    const res = state.answer();
    if (res.ok) { state.accepted.push(init.headers['idempotency-key']); state.to.push(JSON.parse(init.body).to); }
    return res;
  });
  return { state, notifier: new Notifier({ url: 'http://notify.test', apiKey: 'k', timeoutMs: 1000, to: ['ops@example.com'], appName: 'T' }, fetch) };
}
const down = () => new Response(JSON.stringify({ error: { code: 'NOT_READY', message: 'starting' } }), { status: 503 });
const ok = () => new Response('{}', { status: 202 });
const HOOK = { ALERT_WEBHOOK_SECRET: 'w'.repeat(32), ALERT_WEBHOOK_ALLOWED_HOSTS: 'hooks.example.com' };

test('operator mail survives an outage of atc-notify and a restart, and is sent once per incident event', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'atc-status-outbox-'));
  try {
    const clock = manualClock();
    const n = notify();
    n.state.answer = down;
    const file = join(dir, 'status.db');
    const a = testService(undefined, { now: clock.now, notifier: n.notifier, db: new Database(file) });
    a.service.put('api', { url: URL_, failThreshold: 1 }, 'x');
    a.checker.results.set(URL_, [FAIL]);
    await a.service.checkNow('api');
    await a.outbox.idle();
    const [open] = a.store.openAll();
    assert.deepEqual([n.state.tries, a.store.deliveryPending('email')], [1, 1]);
    assert.equal(a.store.incident(open.id)?.notify_error, 'opened: email: atc-notify: starting');
    a.db.close();

    const b = testService(undefined, { now: clock.now, notifier: n.notifier, db: new Database(file) });
    b.outbox.kick();
    await b.outbox.idle();
    assert.equal(n.state.tries, 1, 'not before the backoff');
    for (const ms of [30_000, 60_000, 300_000, 900_000, 900_000]) {
      clock.advance(ms);
      b.outbox.kick();
      await b.outbox.idle();
    }
    assert.equal(n.state.tries, 6);
    n.state.answer = () => new Response('{}', { status: 202 });
    clock.advance(900_000);
    b.outbox.kick();
    await b.outbox.idle();
    assert.deepEqual(n.state.accepted.map((k) => k.slice(0, -9)), [`atc-status:${open.id}:opened`]);
    assert.deepEqual([b.store.deliveryPending('email'), b.store.incident(open.id)?.notify_error], [0, null]);
    b.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an incident that ends while its mail waits sends the recovery alone; order holds per incident', async () => {
  const clock = manualClock();
  const n = notify();
  n.state.answer = down;
  const t = testService(undefined, { now: clock.now, notifier: n.notifier });
  t.service.put('api', { url: URL_, failThreshold: 1 }, 'x');
  t.checker.results.set(URL_, [FAIL, OK, FAIL, OK]);
  for (let i = 0; i < 4; i++) { await t.service.checkNow('api'); await t.outbox.idle(); clock.advance(1_000); }
  assert.equal(t.store.deliveryPending('email'), 2, 'one per incident, not two');
  n.state.answer = () => new Response('{}', { status: 202 });
  clock.advance(60_000);
  t.outbox.kick();
  await t.outbox.idle();
  assert.deepEqual(n.state.accepted.map((k) => k.split(':')[2]), ['closed', 'closed']);
});

test('what a repeat cannot change is given up at once; the rest after MAX_AGE_MS; the queue is bounded', async () => {
  const clock = manualClock();
  const n = notify();
  n.state.answer = () => new Response(JSON.stringify({ error: { code: 'INVALID_REQUEST', message: 'bad recipient' } }), { status: 400 });
  const t = testService(undefined, { now: clock.now, notifier: n.notifier });
  const first = t.alerts.raise({ type: 'ops.x', data: { source: 'a' }, source: 's' });
  await t.outbox.idle();
  assert.deepEqual([t.store.deliveryPending('email'), t.store.alert(first.id)?.notify_error], [0, 'email: atc-notify: bad recipient (given up after 1 attempts)']);
  n.state.answer = down;
  t.alerts.raise({ type: 'ops.x', data: { source: 'b' }, source: 's' });
  await t.outbox.idle();
  clock.advance(AlertOutbox.MAX_AGE_MS);
  t.outbox.kick();
  await t.outbox.idle();
  assert.deepEqual([t.store.deliveryPending('email'), t.outbox.stats.failed], [0, 2]);
});

test('bounds: a noisy monitor drops its own oldest alerts, waiting webhooks never cost a mail, a full channel makes room at the noisiest source', () => {
  const n = notify();
  const t = testService({ ...HOOK, MAX_MONITORS: '500' }, { notifier: n.notifier });
  t.outbox.stop();
  /** @type {any[]} */ const logged = [];
  t.outbox.logger = /** @type {any} */ ({ error: (/** @type {any} */ o) => logged.push(o) });
  t.service.put('noisy', { url: URL_, failThreshold: 1, alerts: { emails: [], webhookUrl: 'https://hooks.example.com/a', severity: 'all' } }, 'x');
  t.service.put('calm', { url: URL_, failThreshold: 1 }, 'x');
  const incident = (/** @type {string} */ monitor, /** @type {number} */ i) => {
    const id = `inc_${monitor}${i}`;
    t.store.openIncident(id, monitor, i, 'down', 1);
    t.store.closeIncident(id, i + 1);
    const m = t.service.get(monitor);
    const row = /** @type {any} */ (t.store.incident(id));
    t.outbox.queueIncident('opened', row, m);
    t.outbox.queueIncident('closed', row, m);
  };
  incident('calm', 0);
  for (let i = 0; i <= AlertOutbox.MAX_PER_SOURCE; i++) incident('noisy', i);
  const P = AlertOutbox.MAX_PER_SOURCE;
  assert.deepEqual([t.store.deliveryPending('email'), t.store.deliveryPending('webhook'), t.store.deliveryPending('email', 'monitor:calm')], [P + 1, P, 1]);
  assert.equal(t.outbox.stats.dropped, 2);
  assert.deepEqual(logged[0], { source: 'monitor:noisy', channel: 'email', subject: 'inc_noisy0', event: 'closed' });
  assert.match(String(t.store.incident('inc_noisy0')?.notify_error), /not sent, too many newer/);
  // Fill the mail channel with one alert each of many kinds; the noisy monitor pays, the newcomer stays.
  for (let i = P + 1; i < AlertOutbox.MAX_PENDING; i++) t.alerts.raise({ type: `ops.k${i}`, data: {}, source: 's' });
  assert.equal(t.store.deliveryPending('email'), AlertOutbox.MAX_PENDING);
  t.alerts.raise({ type: 'ops.newest', data: {}, source: 's' });
  assert.deepEqual([t.store.deliveryPending('email'), t.store.deliveryPending('email', 'monitor:noisy'), t.store.deliveryPending('email', 'alert:ops.newest'), t.store.deliveryPending('email', 'monitor:calm')], [AlertOutbox.MAX_PENDING, P - 1, 1, 1]);
  assert.match(t.outbox.metricLines().join('\n'), /pending{channel="email"} 1000\n[\s\S]*result="dropped"} 3/);
});

test('webhook receivers that hang leave a worker for mail', async () => {
  const n = notify();
  /** @type {(() => void)[]} */ const hanging = [];
  const webhooks = /** @type {any} */ ({ webhook: {}, problem: () => null, body: () => '{}', post: () => new Promise((res) => { hanging.push(() => res(undefined)); }) });
  const t = testService(undefined, { notifier: n.notifier, webhooks });
  for (let i = 0; i < 6; i++) t.service.put(`m${i}`, { url: URL_, failThreshold: 1, alerts: { emails: [], webhookUrl: `https://hooks.example.com/${i}`, severity: 'all' } }, 'x');
  t.checker.results.set(URL_, [FAIL]);
  for (let i = 0; i < 6; i++) await t.service.checkNow(`m${i}`);
  await new Promise((r) => { setImmediate(r); });
  assert.deepEqual([hanging.length, n.state.accepted.length], [DeliveryQueue.CONCURRENCY - 1, 6]);
  t.outbox.stop();
  for (const f of hanging) f();
  await t.outbox.idle();
});

test('a webhook receiver that keeps answering 4xx is given up after an hour of it, 5xx and 429 do not count', async () => {
  const clock = manualClock();
  let status = 503;
  const webhooks = /** @type {any} */ ({ webhook: {}, problem: () => null, body: () => '{}', post: async () => { throw Object.assign(new Error(`receiver responded ${status}`), { status }); } });
  const t = testService(undefined, { now: clock.now, webhooks });
  t.service.put('api', { url: URL_, failThreshold: 1, alerts: { emails: [], webhookUrl: 'https://hooks.example.com/a', severity: 'all' } }, 'x');
  t.checker.results.set(URL_, [FAIL]);
  await t.service.checkNow('api');
  const run = async (/** @type {number} */ s, /** @type {number} */ minutes) => {
    status = s;
    for (let i = 0; i < minutes; i += 15) { clock.advance(15 * 60_000); t.outbox.kick(); await t.outbox.idle(); }
    return t.store.deliveryPending('webhook');
  };
  await t.outbox.idle();
  assert.equal(await run(503, 240), 1);
  assert.equal(await run(404, 60), 1, '45 minutes of 404');
  assert.equal(await run(429, 60), 1, 'the hour starts over');
  assert.equal(await run(404, 60), 1);
  assert.equal(await run(404, 15), 0);
  assert.equal(t.outbox.stats.failed, 1);
});

test('routing is looked up when an alert is sent: a removed recipient, a changed webhook and a deleted monitor get nothing', async () => {
  const clock = manualClock();
  const n = notify();
  /** @type {string[]} */ const posted = [];
  let up = false;
  const webhooks = /** @type {any} */ ({ webhook: {}, problem: () => null, body: (/** @type {string} */ ev) => ev, post: async (/** @type {string} */ url, /** @type {string} */ body) => { if (!up) throw new Error('down'); posted.push(`${body} ${url}`); } });
  const t = testService(undefined, { now: clock.now, notifier: n.notifier, webhooks });
  const route = (/** @type {string[]} */ emails, /** @type {string|null} */ hook) => ({ alerts: { emails, webhookUrl: hook, severity: /** @type {const} */ ('all') } });
  const again = async () => { clock.advance(900_000); t.outbox.kick(); await t.outbox.idle(); };
  n.state.answer = down;
  t.checker.results.set(URL_, [FAIL]);
  t.service.put('api', { url: URL_, failThreshold: 1, ...route(['a@example.com', 'b@example.com'], 'https://hooks.example.com/old') }, 'x');
  t.service.put('gone', { url: URL_, failThreshold: 1 }, 'x');
  await t.service.checkNow('api');
  await t.service.checkNow('gone');
  await t.outbox.idle();
  t.service.put('api', route(['b@example.com', 'c@example.com'], 'https://hooks.example.com/new'), 'x');
  t.service.delete('gone');
  assert.equal(t.store.deliveryPending('email'), 1, 'the deleted monitor takes its alerts along');
  up = true;
  n.state.answer = ok;
  await again();
  assert.deepEqual([n.state.to, posted], [[['b@example.com', 'c@example.com']], ['opened https://hooks.example.com/new']]);

  // c took the "down" mail and left, d came later: the recovery is for b alone, the new webhook never heard of it.
  t.service.put('api', route(['b@example.com', 'd@example.com'], 'https://hooks.example.com/newer'), 'x');
  t.checker.results.set(URL_, [OK]);
  await t.service.checkNow('api');
  await t.outbox.idle();
  assert.deepEqual([n.state.to[1], posted.length, t.store.deliveryPending('email'), t.store.deliveryPending('webhook'), t.outbox.stats.obsolete], [['b@example.com'], 1, 0, 0, 1]);
  const told = String(t.store.openAll().length ? '' : t.db.raw.prepare('SELECT told FROM incidents').get()?.told);
  assert.doesNotMatch(told, /example/);
});

test('an outage nobody was told of is reported by its recovery, to whoever is on the route by then', async () => {
  const clock = manualClock();
  const n = notify();
  n.state.answer = down;
  const t = testService(undefined, { now: clock.now, notifier: n.notifier });
  t.service.put('api', { url: URL_, failThreshold: 1, alerts: { emails: ['a@example.com'], webhookUrl: null, severity: 'all' } }, 'x');
  t.checker.results.set(URL_, [FAIL, OK]);
  await t.service.checkNow('api');
  await t.service.checkNow('api');
  await t.outbox.idle();
  t.service.put('api', { alerts: { emails: ['z@example.com'], webhookUrl: null, severity: 'all' } }, 'x');
  n.state.answer = ok;
  clock.advance(60_000);
  t.outbox.kick();
  await t.outbox.idle();
  assert.deepEqual([n.state.to, n.state.accepted.map((k) => k.split(':')[2])], [[['z@example.com']], ['closed']]);
});

test('an earlier attempt that was accepted after all counts as sent', async () => {
  const n = notify();
  n.state.answer = () => new Response(JSON.stringify({ error: { code: 'IDEMPOTENCY_MISMATCH', message: 'used' } }), { status: 409 });
  const t = testService(undefined, { notifier: n.notifier });
  const a = t.alerts.raise({ type: 'ops.x', data: {}, source: 's' });
  await t.outbox.idle();
  assert.deepEqual([t.store.deliveryPending('email'), t.store.alert(a.id)?.notify_error, t.outbox.stats.sent], [0, null, 1]);
});

test('the check, its incident and its mail are one transaction: a crash in between leaves none of them', async () => {
  const n = notify();
  const t = testService(undefined, { notifier: n.notifier });
  t.service.put('api', { url: URL_, failThreshold: 1 }, 'x');
  t.checker.results.set(URL_, [FAIL]);
  t.store.deliveryAdd = () => { throw new Error('disk full'); };
  await assert.rejects(t.service.checkNow('api'), /disk full/);
  assert.deepEqual([t.store.openAll().length, t.service.get('api').consecutive_failures], [0, 0], 'the next check opens the incident with its mail');
});

test('DeliveryQueue: a row announced while the last workers are finishing is not left for the next poll', async () => {
  /** @type {number[]} */ const rows = [1];
  /** @type {number[]} */ const done = [];
  /** @extends {DeliveryQueue<number>} */
  class Q extends DeliveryQueue {
    claim() { return rows.shift(); }
    async deliver(/** @type {number} */ row) { done.push(row); }
  }
  const q = new Q({ name: 'q' });
  q.kick();
  rows.push(2);
  q.kick();
  rows.push(3);
  q.kick();
  await q.idle();
  assert.deepEqual(done.sort(), [1, 2, 3]);
});

test('heartbeat: a missed ping opens the incident at its deadline, not up to an interval later', async () => {
  const H = 3_600_000;
  const clock = manualClock();
  const t = testService(undefined, { now: clock.now });
  const { Checker } = await import('../src/net/checker.js');
  const { NetGuard } = await import('@atc-web/atc-service-core/http');
  t.service.checker = new Checker({ guard: new NetGuard({}), now: clock.now });
  t.service.put('job', { kind: 'heartbeat', intervalSec: 86_400, graceSec: 3_600 }, 'x');
  assert.equal(t.service.get('job').fail_threshold, 1);
  const token = String(t.service.put('job', { rotateToken: true }, 'x').pingToken);
  const last = clock.now() + 23 * H;
  for (let h = 0; h < 80; h++) {
    if (clock.now() === last) await t.service.ping('job', token);
    await t.service.runDue();
    const [open] = t.store.openAll();
    if (open) {
      const late = open.opened_at - last - 25 * H;
      assert.ok(late > 0 && late <= H, `opened ${late / H} h after the deadline`);
      return;
    }
    clock.advance(H);
  }
  assert.fail('never noticed');
});

test('heartbeat: a longer grace moves the next look; an explicit threshold is kept', () => {
  const clock = manualClock();
  const t = testService(undefined, { now: clock.now });
  t.service.put('job', { kind: 'heartbeat', intervalSec: 3_600, graceSec: 60, failThreshold: 3 }, 'x');
  t.service.put('job', { graceSec: 7_200 }, 'x');
  const m = t.service.get('job');
  assert.deepEqual([m.next_at, m.fail_threshold], [clock.now() + 10_800_001, 3]);
});

test('a monitor MONITOR_SEEDS no longer lists can be deleted; a listed one cannot', () => {
  const db = new Database(':memory:');
  const seeds = (/** @type {string} */ v) => testService({ MONITOR_SEEDS: v }, { db });
  const one = seeds('auth=https://auth.example.com,geo=https://geo.example.com');
  one.service.seed();
  assert.throws(() => one.service.delete('geo-health'), (/** @type {any} */ e) => e.code === 'INVALID_STATE');
  const two = seeds('auth=https://auth.example.com');
  two.service.seed();
  for (const id of ['geo-health', 'geo-ready']) two.service.delete(id);
  assert.throws(() => two.service.delete('auth-ready'), (/** @type {any} */ e) => e.code === 'INVALID_STATE');
  assert.deepEqual(two.store.monitors().map((m) => m.id).sort(), ['auth-health', 'auth-ready']);
});

test('public page: a check that changes nothing visitors see leaves the cached page alone; a state change ends it', async () => {
  const clock = manualClock();
  const t = testService({ STATUS_PAGE_CACHE_SEC: '15' }, { now: clock.now });
  t.service.put('api', { url: URL_, failThreshold: 1, public: true }, 'x');
  t.service.put('inner', { url: 'https://inner.example.com/', failThreshold: 1 }, 'x');
  await t.service.checkNow('api');
  const page = t.service.publicSummary();
  await t.service.checkNow('api');
  assert.equal(t.service.publicSummary(), page, 'another passing check');
  t.checker.results.set('https://inner.example.com/', [FAIL]);
  await t.service.checkNow('inner');
  assert.equal(t.service.publicSummary(), page, 'a private monitor');
  t.checker.results.set(URL_, [FAIL, OK]);
  await t.service.checkNow('api');
  const broken = t.service.publicSummary();
  assert.notEqual(broken, page);
  assert.equal(/** @type {any} */ (broken).incidents.length, 1);
  clock.advance(15_001);
  assert.notEqual(t.service.publicSummary(), broken, 'the figures still move with STATUS_PAGE_CACHE_SEC');
});

test('public forms: visitors behind a trusted gateway have a limit each; its forwarding header counts for nobody else', async () => {
  const post = async (/** @type {string} */ trusted) => {
    const { app } = await buildApp({ TRUSTED_PROXIES: trusted, STATUS_PUBLIC_URL: 'https://status.example.test' }, {}, { notifier: { subscriberConfirm: async () => {} } });
    const hit = async (/** @type {string} */ ip) => (await app.inject({ method: 'GET', url: `/status/subscribe/${'x'.repeat(32)}`, headers: { 'x-forwarded-for': ip } })).statusCode;
    for (let i = 0; i < 10; i++) await hit('198.51.100.1');
    const out = [await hit('198.51.100.1') === 429, await hit('198.51.100.2') === 429];
    await app.close();
    return out;
  };
  assert.deepEqual(await post('127.0.0.1'), [true, false]);
  assert.deepEqual(await post(''), [true, true]);
});

test('migration v5: a heartbeat on the old default threshold reports the first missed ping; other values stay', () => {
  const dir = mkdtempSync(join(tmpdir(), 'atc-status-v5-'));
  const file = join(dir, 'status.db');
  try {
    class Old extends Database { static MIGRATIONS = Database.MIGRATIONS.slice(0, 4); }
    const old = new Old(file);
    const add = old.raw.prepare("INSERT INTO monitors (id, name, kind, url, method, interval_sec, timeout_ms, expect_status, fail_threshold, origin, next_at, created_by, created_at, updated_at) VALUES (?, ?, ?, 'https://x.example.com/', 'GET', 60, 1000, '[200]', ?, 'api', 0, 'x', 0, 0)");
    add.run('hb', 'hb', 'heartbeat', 2);
    add.run('hb5', 'hb5', 'heartbeat', 5);
    add.run('web', 'web', 'http', 2);
    old.close();
    const db = new Database(file);
    assert.deepEqual(db.raw.prepare('SELECT id, fail_threshold AS n FROM monitors ORDER BY id').all().map((r) => [r.id, r.n]), [['hb', 1], ['hb5', 5], ['web', 2]]);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
