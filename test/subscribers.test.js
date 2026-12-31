import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { Database as CoreDatabase } from '@atc-web/atc-service-core/db';
import { Database } from '../src/db.js';
import { DigestWorker } from '../src/domain/digest-worker.js';
import { SubscriberLinks } from '../src/domain/subscriber-links.js';
import { SubscriberMailer } from '../src/domain/subscriber-mailer.js';
import { buildApp, manualClock, testService } from './helpers.js';

const dir = mkdtempSync(join(tmpdir(), 'status-subs-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const code = (/** @type {string} */ c) => (/** @type {any} */ e) => e.code === c;
const FAIL = { ok: false, status: 503, latencyMs: 9, error: 'unexpected status 503' };
const OK = { ok: true, status: 200, latencyMs: 5, error: null };
const PUBLIC = { STATUS_PUBLIC_URL: 'https://status.example.test' };

/** A notifier that records what it is asked to send. */
function recorder() {
  /** @type {{ kind: string, to: string, event?: string, links?: { unsubscribe: string, preferences: string }, content?: any, key?: string }[]} */
  const sent = [];
  /** @type {string[]} */ const confirms = [];
  return {
    sent, confirms,
    incident: async () => {},
    alert: async () => {},
    subscriberConfirm: async (/** @type {string} */ _to, /** @type {string} */ link) => { confirms.push(link); },
    /** @type {(...a: any[]) => Promise<void>} */
    subscriberIncident: async (event, _i, _m, to, links, _title, key) => { sent.push({ kind: 'incident', event, to, links, key }); },
    /** @type {(...a: any[]) => Promise<void>} */
    subscriberDigest: async (to, _period, content, links, _title, key) => { sent.push({ kind: 'digest', to, content, links, key }); },
  };
}

/** @param {ReturnType<typeof testService>} s @param {ReturnType<typeof recorder>} n @param {string} email */
async function confirmed(s, n, email) {
  await s.service.subscribe(email);
  s.service.confirmSubscriber(/** @type {string} */ (n.confirms.at(-1)?.split('/').pop()));
  return /** @type {import('../src/types.js').SubscriberRow} */ (s.store.subscriberByEmail(email));
}

test('links: HMAC tokens are verified, never stored; a forged or foreign-key token is refused', async () => {
  const n = recorder();
  const s = testService(PUBLIC, { notifier: n });
  const sub = await confirmed(s, n, 'a@example.com');
  const token = s.links.token(sub.id);
  assert.match(token, SubscriberLinks.TOKEN);
  assert.equal(JSON.stringify(s.store.raw.prepare('SELECT * FROM subscribers').all()).includes(token.split('.')[1]), false, 'the token is nowhere in the table');
  assert.equal(Object.keys(/** @type {object} */ (s.store.subscriber(sub.id))).some((k) => k.startsWith('unsub')), false, 'nothing about the link is stored');
  assert.equal(s.links.parse(token), sub.id);
  assert.equal(s.links.parse(`${sub.id}.${'A'.repeat(32)}`), null);
  assert.equal(new SubscriberLinks('k'.repeat(40)).parse(token), null, 'another key does not accept it');
  assert.throws(() => s.service.subscriberOf(`${sub.id}.${'A'.repeat(32)}`), code('SUBSCRIBER_NOT_FOUND'));
  assert.equal(s.store.setting(SubscriberLinks.SETTING)?.length, 64, 'without SUBSCRIBER_LINK_SECRET a random key is kept in the database');
  const keyed = testService({ ...PUBLIC, SUBSCRIBER_LINK_SECRET: 's'.repeat(40) });
  assert.equal(keyed.links.key, 's'.repeat(40));
  assert.equal(keyed.store.setting(SubscriberLinks.SETTING), undefined, 'with the secret nothing is stored');
  // an unconfirmed sign-up has no working link
  await s.service.subscribe('pending@example.com');
  assert.throws(() => s.service.subscriberOf(s.links.token(/** @type {string} */ (s.store.subscriberByEmail('pending@example.com')?.id))), code('SUBSCRIBER_NOT_FOUND'));
  s.service.unsubscribe(token);
  assert.equal(s.store.subscriber(sub.id), undefined);
});

test('migration v4: stored unsubscribe tokens are removed, queued mails survive, only HMAC links open', () => {
  const path = join(dir, 'v2.db');
  class V2 extends CoreDatabase { static MIGRATIONS = Database.MIGRATIONS.slice(0, 2); }
  class V3 extends CoreDatabase { static MIGRATIONS = Database.MIGRATIONS.slice(0, 3); }
  const old = new V2(path);
  const plaintext = 'L'.repeat(16) + 'egacyToken_-0123';
  old.raw.prepare('INSERT INTO subscribers (id, email, token_hash, unsub_token, confirmed_at, created_at, token_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run('sub_000000aaaaaaaaaaaaaaaa', 'old@example.com', 'f'.repeat(64), plaintext, 1, 1, 1);
  old.raw.prepare('INSERT INTO maintenance (id, title, message, monitors, starts_at, ends_at, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('mnt_000000aaaaaaaaaaaaaaaa', 'w', '', null, 1, 2, 'x', 1);
  old.close();
  const v3 = new V3(path, { backupDir: dir });
  v3.raw.prepare("UPDATE subscribers SET monitors = '[\"api\"]', digest = 'daily' WHERE id = ?").run('sub_000000aaaaaaaaaaaaaaaa');
  v3.raw.prepare("INSERT INTO subscriber_mails (subscriber, kind, payload, idem_key, next_at, created_at) VALUES (?, 'incident', '{}', 'k1', 5, 5)").run('sub_000000aaaaaaaaaaaaaaaa');
  v3.close();
  const db = new Database(path, { backupDir: dir });
  assert.equal(db.schemaVersion, Database.MIGRATIONS.length);
  const row = /** @type {any} */ (db.raw.prepare('SELECT * FROM subscribers').get());
  assert.deepEqual([row.id, row.email, row.confirmed_at, row.monitors, row.digest, 'unsub_hash' in row], ['sub_000000aaaaaaaaaaaaaaaa', 'old@example.com', 1, '["api"]', 'daily', false]);
  assert.deepEqual(/** @type {any} */ ({ ...db.raw.prepare('SELECT subscriber, idem_key FROM subscriber_mails').get() }), { subscriber: 'sub_000000aaaaaaaaaaaaaaaa', idem_key: 'k1' }, 'the queued mail is not cascaded away');
  assert.deepEqual(/** @type {any} */ ({ ...db.raw.prepare('SELECT series, occurrence, updated_at FROM maintenance').get() }), { series: 'mnt_000000aaaaaaaaaaaaaaaa', occurrence: 1, updated_at: 1 });
  assert.equal(db.raw.prepare('PRAGMA foreign_key_check').all().length, 0);
  db.close();
  assert.equal(readFileSync(path).includes(plaintext), false, 'no old token is left in the database file');
  const s = testService(PUBLIC, { db: new Database(path) });
  assert.throws(() => s.service.subscriberOf(plaintext), code('SUBSCRIBER_NOT_FOUND'), 'regression: a pre-v3 random token no longer opens anything');
  assert.equal(SubscriberLinks.wellFormed(plaintext), false);
  assert.equal(s.service.subscriberOf(s.links.token('sub_000000aaaaaaaaaaaaaaaa')).email, 'old@example.com');
  s.service.unsubscribe(s.links.token('sub_000000aaaaaaaaaaaaaaaa'));
  assert.equal(s.store.subscriberCounts().total, 0);
  s.db.close();
});

test('mail queue: incident mails go to subscribers who follow the monitor and want them, survive a restart, retry with backoff, drop bad addresses', async () => {
  const clock = manualClock();
  const n = recorder();
  const path = join(dir, 'queue.db');
  const s = testService(PUBLIC, { now: clock.now, notifier: n, db: new Database(path) });
  const url = 'https://api.example.com/health';
  s.service.put('api', { url, failThreshold: 1, public: true }, 'x');
  s.service.put('web', { url: 'https://web.example.com/', failThreshold: 1, public: true }, 'x');
  s.service.put('hidden', { url: 'https://hidden.example.com/', failThreshold: 1 }, 'x');
  const all = await confirmed(s, n, 'all@example.com');
  const webOnly = await confirmed(s, n, 'web@example.com');
  const digest = await confirmed(s, n, 'digest@example.com');
  s.service.setPreferences(s.links.token(webOnly.id), { monitors: ['web'] });
  s.service.setPreferences(s.links.token(digest.id), { digest: 'daily' });
  assert.throws(() => s.service.setPreferences(s.links.token(all.id), { monitors: ['hidden'] }), code('INVALID_ARGUMENT'), 'only public monitors can be chosen');
  assert.throws(() => s.service.setPreferences(s.links.token(all.id), { digest: /** @type {any} */ ('hourly') }), code('INVALID_ARGUMENT'));
  s.mailer.stop(); // nothing is sent: the rows stay queued, as at a shutdown
  s.checker.results.set(url, [FAIL]);
  s.checker.results.set('https://hidden.example.com/', [FAIL]);
  await s.service.checkNow('api');
  await s.service.checkNow('hidden');
  assert.equal(s.store.mailPending(), 1, 'one row: all@ follows api; web@ chose web only; digest@ takes summaries; hidden monitors mail nobody');
  s.db.close();

  // restart: a new process sends what was queued
  const s2 = testService(PUBLIC, { now: clock.now, notifier: n, db: new Database(path) });
  s2.mailer.kick();
  await s2.mailer.idle();
  assert.deepEqual(n.sent.map((m) => `${m.kind}:${m.event}:${m.to}`), ['incident:opened:all@example.com']);
  assert.equal(n.sent[0].links?.unsubscribe, `https://status.example.test/status/unsubscribe/${s2.links.token(all.id)}`);
  assert.equal(n.sent[0].links?.preferences, `https://status.example.test/status/preferences/${s2.links.token(all.id)}`);
  assert.match(String(n.sent[0].key), new RegExp(`^atc-status:inc_[0-9a-z]+:opened:${all.id}$`));

  // a failing send is retried after the backoff; a 4xx (bad address) is dropped
  let fails = 2;
  n.subscriberIncident = async (...a) => { if (fails-- > 0) throw Object.assign(new Error('atc-notify responded 503'), { status: 503 }); n.sent.push({ kind: 'incident', event: a[0], to: a[3] }); };
  s2.checker.results.set(url, [OK]);
  await s2.service.checkNow('api');
  await s2.mailer.idle();
  assert.deepEqual([s2.store.mailPending(), s2.mailer.stats.retried], [1, 1]);
  s2.mailer.kick(); await s2.mailer.idle();
  assert.equal(s2.mailer.stats.retried, 1, 'not due again before the backoff');
  clock.advance(SubscriberMailer.BACKOFF_MS[0]);
  s2.mailer.kick(); await s2.mailer.idle();
  clock.advance(SubscriberMailer.BACKOFF_MS[1]);
  s2.mailer.kick(); await s2.mailer.idle();
  assert.deepEqual([n.sent.at(-1)?.event, s2.store.mailPending(), s2.mailer.stats.sent], ['closed', 0, 2]);
  n.subscriberIncident = async () => { throw Object.assign(new Error('atc-notify: invalid recipient'), { status: 400 }); };
  s2.checker.results.set(url, [FAIL]);
  await s2.service.checkNow('api');
  await s2.mailer.idle();
  assert.deepEqual([s2.store.mailPending(), s2.mailer.stats.failed], [0, 1], 'a 400 is not retried');
  assert.match(s2.mailer.metricLines().join('\n'), /status_subscriber_mail_total\{result="failed"\} 1/);
  s2.db.close();
});

test('digest: daily and weekly summaries at DIGEST_HOUR_UTC, only with something to report, of the chosen monitors', async () => {
  assert.equal(new Date(DigestWorker.periodStart('daily', Date.UTC(2027, 0, 6, 7), 8)).toISOString(), '2027-01-05T08:00:00.000Z');
  assert.equal(new Date(DigestWorker.periodStart('daily', Date.UTC(2027, 0, 6, 9), 8)).toISOString(), '2027-01-06T08:00:00.000Z');
  assert.equal(new Date(DigestWorker.periodStart('weekly', Date.UTC(2027, 0, 6, 9), 8)).toISOString(), '2027-01-04T08:00:00.000Z', 'Wednesday: the Monday before');
  assert.equal(new Date(DigestWorker.periodStart('weekly', Date.UTC(2027, 0, 4, 7), 8)).toISOString(), '2026-12-28T08:00:00.000Z', 'Monday before the hour: the week before');

  const clock = manualClock(Date.UTC(2027, 0, 4, 9)); // Monday 09:00
  const n = recorder();
  const s = testService({ ...PUBLIC, DIGEST_HOUR_UTC: '8' }, { now: clock.now, notifier: n });
  const worker = new DigestWorker({ store: s.store, mailer: s.mailer, hourUtc: 8, now: clock.now });
  const url = 'https://api.example.com/health';
  s.service.put('api', { name: 'API', url, failThreshold: 1, public: true }, 'x');
  s.service.put('web', { name: 'Web', url: 'https://web.example.com/', failThreshold: 1, public: true }, 'x');
  const daily = await confirmed(s, n, 'daily@example.com');
  const weekly = await confirmed(s, n, 'weekly@example.com');
  const quiet = await confirmed(s, n, 'quiet@example.com');
  s.service.setPreferences(s.links.token(daily.id), { digest: 'daily' });
  s.service.setPreferences(s.links.token(weekly.id), { digest: 'weekly' });
  s.service.setPreferences(s.links.token(quiet.id), { digest: 'daily', monitors: ['web'] });
  assert.deepEqual(worker.run(), { queued: 0, skipped: 0 }, 'chosen after this period started: first digest next period');

  clock.advance(3_600_000);
  s.checker.results.set(url, [FAIL, OK]);
  await s.service.checkNow('api');
  clock.advance(1_800_000);
  await s.service.checkNow('api');
  await s.mailer.idle();
  assert.equal(n.sent.length, 0, 'digest subscribers get no mail per incident');

  clock.t = Date.UTC(2027, 0, 5, 8, 1); // Tuesday 08:01
  assert.deepEqual(worker.run(), { queued: 1, skipped: 1 }, 'daily@ gets the API incident; quiet@ follows Web only, nothing to report');
  assert.deepEqual(worker.run(), { queued: 0, skipped: 0 }, 'once per period');
  await s.mailer.idle();
  assert.deepEqual(n.sent.map((m) => [m.kind, m.to, m.content.incidents.map((/** @type {any} */ i) => [i.monitor, i.closedAt !== null])]), [['digest', 'daily@example.com', [['API', true]]]]);
  assert.match(String(n.sent[0].key), /^atc-status:digest:daily:\d+:sub_/);

  clock.t = Date.UTC(2027, 0, 11, 8, 30); // next Monday
  assert.deepEqual(worker.run(), { queued: 1, skipped: 2 }, 'weekly@ gets the week; daily@ and quiet@ had nothing new since Tuesday');
  await s.mailer.idle();
  assert.equal(n.sent.at(-1)?.to, 'weekly@example.com');
});

test('HTTP: preferences page, form and JSON under /status/preferences/:token, unsubscribe with the new link', async (t) => {
  const n = recorder();
  const { app, service, store, links } = await buildApp(PUBLIC, {}, { notifier: n });
  t.after(() => app.close());
  service.put('api', { name: 'Public API', url: 'https://api.example.com/', public: true }, 'x');
  service.put('internal', { name: 'Internal', url: 'https://internal.example.com/' }, 'x');
  await service.subscribe('reader@example.com');
  service.confirmSubscriber(/** @type {string} */ (n.confirms.at(-1)?.split('/').pop()));
  const sub = /** @type {import('../src/types.js').SubscriberRow} */ (store.subscriberByEmail('reader@example.com'));
  const token = links.token(sub.id);
  let res = await app.inject({ url: `/status/preferences/${token}` });
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /<input type="checkbox" name="monitor" value="api"> Public API/);
  assert.doesNotMatch(res.body, /Internal/, 'only public monitors are offered');
  assert.match(res.body, /value="none" checked/);
  res = await app.inject({ method: 'POST', url: `/status/preferences/${token}`, payload: 'monitor=api&digest=weekly', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.match(res.body, /Saved/);
  assert.deepEqual([store.subscriber(sub.id)?.monitors, store.subscriber(sub.id)?.digest], ['["api"]', 'weekly']);
  res = await app.inject({ method: 'POST', url: `/status/preferences/${token}`, payload: 'monitor=internal', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(res.statusCode, 400);
  assert.equal((await app.inject({ url: `/status/preferences/${sub.id}.${'x'.repeat(32)}` })).statusCode, 404);

  const patch = (/** @type {string} */ tk, /** @type {unknown} */ body) => app.inject({ method: 'POST', url: `/status/preferences/${tk}`, headers: { 'content-type': 'application/json' }, payload: JSON.stringify(body) });
  // Regression: the JSON form lives under the public /status prefix only; the /v1 duplicate is gone.
  assert.equal((await app.inject({ method: 'PATCH', url: `/v1/subscribers/${token}/preferences`, headers: { 'content-type': 'application/json' }, payload: '{"digest":"none"}' })).statusCode, 404);
  res = await patch(token, { monitors: null, digest: 'daily' });
  assert.deepEqual([res.statusCode, res.json()], [200, { id: sub.id, monitors: null, digest: 'daily' }]);
  assert.equal((await patch(token, { digest: 'hourly' })).statusCode, 400);
  assert.equal((await patch(token, { extra: 1 })).statusCode, 400);
  assert.equal((await patch(token, {})).statusCode, 400);
  assert.equal((await patch(`${sub.id}.${'y'.repeat(32)}`, { digest: 'none' })).json().error.code, 'SUBSCRIBER_NOT_FOUND');
  assert.equal((await patch(token, { monitors: ['internal'] })).json().error.code, 'INVALID_ARGUMENT', 'JSON errors answer the JSON envelope');
  assert.equal((await app.inject({ method: 'POST', url: `/status/preferences/${token}`, headers: { 'content-type': 'text/plain' }, payload: 'x' })).statusCode, 415);
  let last = 0;
  for (let i = 0; i < 10; i++) last = (await patch(token, { digest: 'none' })).statusCode;
  assert.equal(last, 429, 'the token route is rate limited');

  res = await app.inject({ url: `/status/unsubscribe/${token}` });
  assert.match(res.body, /<form method="post">/);
  res = await app.inject({ method: 'POST', url: `/status/unsubscribe/${token}` });
  assert.match(res.body, /Unsubscribed/);
  assert.equal(store.subscriber(sub.id), undefined);
});

test('subscriber mails: "resolved" waits for an "outage" that is still being retried; other incidents do not', async () => {
  const clock = manualClock();
  const n = recorder();
  const s = testService(PUBLIC, { now: clock.now, notifier: n });
  for (const id of ['api', 'web']) s.service.put(id, { url: `https://${id}.example.com/health`, public: true }, 'x');
  await confirmed(s, n, 'a@example.com');
  /** @type {string[]} */ const got = [];
  let down = true;
  n.subscriberIncident = async (event, _i, m) => { if (down) throw Object.assign(new Error('unavailable'), { status: 503 }); got.push(`${m.id} ${event}`); };
  const incident = (/** @type {string} */ id, /** @type {number|null} */ closed) => /** @type {any} */ ({ id: `inc_${id}`, opened_at: clock.now(), closed_at: closed });
  const m = (/** @type {string} */ id) => /** @type {any} */ (s.store.monitor(id));
  s.mailer.enqueueIncident('opened', incident('api', null), m('api'));
  s.mailer.kick();
  await s.mailer.idle();
  down = false;
  clock.advance(5_000);
  s.mailer.enqueueIncident('closed', incident('api', clock.now()), m('api'));
  s.mailer.enqueueIncident('opened', incident('web', null), m('web'));
  s.mailer.kick();
  await s.mailer.idle();
  assert.deepEqual(got, ['web opened']);
  clock.advance(60_000);
  s.mailer.kick();
  await s.mailer.idle();
  assert.deepEqual(got, ['web opened', 'api opened', 'api closed']);
});

test('subscribers: an unconfirmed sign-up is kept while its latest link is fresh', async () => {
  const clock = manualClock();
  const n = recorder();
  const s = testService(PUBLIC, { now: clock.now, notifier: n });
  await s.service.subscribe('late@example.com');
  clock.advance(119 * 60_000);
  await s.service.subscribe('late@example.com');
  clock.advance(2 * 60_000);
  assert.equal(s.service.maintain().subscribers, 0);
  s.service.confirmSubscriber(/** @type {string} */ (n.confirms.at(-1)?.split('/').pop()));
  await s.service.subscribe('gone@example.com');
  clock.advance(121 * 60_000);
  assert.equal(s.service.maintain().subscribers, 1);
});
