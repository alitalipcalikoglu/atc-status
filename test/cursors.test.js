import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Ids } from '@atc-web/atc-service-core/ids';
import { ADMIN_KEY, bearer, buildApp, manualClock } from './helpers.js';

const OK = { ok: true, status: 200, latencyMs: 3, error: null };
const enc = (/** @type {object} */ o) => Buffer.from(JSON.stringify(o)).toString('base64url');

/**
 * Pages a list with `limit=1` to its end, then asserts that bad cursors answer `400 INVALID_CURSOR`.
 * @param {import('fastify').FastifyInstance} app @param {string} url @param {number} total @param {string[]} bad
 */
async function pages(app, url, total, bad) {
  const h = bearer(ADMIN_KEY);
  /** @type {string[]} */ const ids = [];
  /** @type {string|null} */ let cursor = null;
  do {
    /** @type {import("light-my-request").Response} */ const res = await app.inject({ url: `${url}${url.includes('?') ? '&' : '?'}limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, headers: h });
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json();
    ids.push(...body.items.map((/** @type {any} */ i) => String(i.id ?? i.seq ?? i.at)));
    cursor = body.nextCursor;
    if (cursor !== null) assert.match(cursor, /^[A-Za-z0-9_-]+$/, `${url}: opaque cursor`);
  } while (cursor !== null && ids.length <= total);
  assert.equal(ids.length, total, `${url}: every item exactly once`);
  assert.equal(new Set(ids).size, total);
  for (const c of bad) {
    /** @type {import("light-my-request").Response} */ const res = await app.inject({ url: `${url}${url.includes('?') ? '&' : '?'}cursor=${encodeURIComponent(c)}`, headers: h });
    assert.deepEqual([res.statusCode, res.json().error.code], [400, 'INVALID_CURSOR'], `${url} cursor ${c}`);
  }
}

test('regression: every paged list uses opaque cursors and answers 400 INVALID_CURSOR on a bad one', async (t) => {
  const clock = manualClock();
  const { app, store, checker } = await buildApp(undefined, {}, { now: clock.now });
  t.after(() => app.close());
  const h = bearer(ADMIN_KEY);
  assert.equal((await app.inject({ method: 'PUT', url: '/v1/monitors/shop', headers: h, payload: { name: 'Shop', url: 'https://shop.example.com/health' } })).statusCode, 201);
  checker.results.set('https://shop.example.com/health', [OK]);
  for (let i = 0; i < 3; i += 1) { clock.advance(1_000); await app.inject({ method: 'POST', url: '/v1/monitors/shop/check', headers: h }); }
  const incidents = [0, 1, 2].map((i) => { const id = Ids.create('inc'); store.openIncident(id, 'shop', clock.now() - 10_000 + i, 'x', 1); store.closeIncident(id, clock.now() - 9_000 + i); return id; });
  for (let i = 0; i < 3; i += 1) store.alertInsert({ id: Ids.create('alr'), type: 'ops.queue.dead_letter', key: `q${i}`, severity: 'warning', title: 't', message: 'm', data: '{}', source: 'test', at: clock.now() + i });
  for (let i = 0; i < 3; i += 1) store.subscriberInsert(Ids.create('sub'), `s${i}@example.com`, `h${i}`, clock.now());

  const garbage = ['nope!', 'bm9wZQ', enc({ seq: 'x' }), enc({ at: 1, id: 'other_1' })];
  await pages(app, '/v1/monitors/shop/checks', 3, [...garbage, '12']);
  await pages(app, '/v1/incidents', 3, [...garbage, `${clock.now()}~${incidents[0]}`, enc({ at: 1, id: incidents[0].replace('inc_', 'alr_') })]);
  await pages(app, '/v1/alerts', 3, [...garbage, `${clock.now()}~alr_m0abcdef0123456789abcdef`]);
  await pages(app, '/v1/subscribers', 3, [...garbage, 'sub_m0abcdef0123456789abcdef']);
});
