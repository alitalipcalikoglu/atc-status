import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Signer } from '@atc-web/atc-service-core/http';
import { AlertService } from '../src/domain/alert-service.js';
import { ADMIN_KEY, READ_KEY, bearer, buildApp, manualClock, testService } from './helpers.js';

const SECRET = 'h'.repeat(40);
const code = (/** @type {string} */ c) => (/** @type {any} */ e) => e.code === c;
const SCOPE = { method: 'POST', path: '/v1/hooks/webhook-out' };
/** A webhook-out delivery body, signed the way webhook-out signs it. @param {string} type @param {object} data @param {string} [secret] @param {number} [t] */
const delivery = (type, data, secret = SECRET, t = 1_800_000_000) => {
  const body = JSON.stringify({ id: 'evt_1', type, createdAt: new Date().toISOString(), data });
  return { body, signature: Signer.sign(body, t, [secret], SCOPE) };
};

test('alert hub: signed ops.* events become alerts, the first of a kind is e-mailed, repeats only count', async () => {
  const clock = manualClock();
  /** @type {string[]} */ const mails = [];
  const notifier = { incident: async () => {}, alert: async (/** @type {any} */ a) => { mails.push(`${a.severity}:${a.title}:${a.message}`); } };
  const t = testService({ ALERT_HOOK_SECRET: SECRET, ALERT_DEDUPE_MIN: '15' }, { now: clock.now, notifier });
  let d = delivery('ops.queue.dead_letter', { queue: 'emails', count: 3 });
  assert.deepEqual(await t.alerts.receive(d.body, d.signature, SCOPE).then((r) => r.outcome), 'alerted');
  assert.deepEqual(mails, ['warning:Messages moved to the dead-letter state:ops.queue.dead_letter (queue: emails, count: 3)']);
  clock.advance(60_000);
  d = delivery('ops.queue.dead_letter', { queue: 'emails', count: 5 });
  assert.equal((await t.alerts.receive(d.body, d.signature, SCOPE)).outcome, 'repeated');
  d = delivery('ops.queue.dead_letter', { queue: 'reports', count: 1 });
  assert.equal((await t.alerts.receive(d.body, d.signature, SCOPE)).outcome, 'alerted', 'another queue is another alert');
  assert.equal(mails.length, 2);
  const [open] = t.store.alerts({ state: 'open', limit: 10 }).filter((a) => a.dedupe_key === 'emails');
  assert.deepEqual([open.count, open.message.includes('count: 5')], [2, true]);
  const backup = delivery('ops.backup.failed', { source: 'atc-auth', error: 'disk full' });
  await t.alerts.receive(backup.body, backup.signature, SCOPE);
  await t.outbox.idle();
  assert.equal(mails.at(-1)?.startsWith('critical:Backup failed'), true);
  assert.deepEqual(t.store.alertCounts(), { open: 3, critical: 1 });
  t.alerts.ack(open.id, 'console');
  assert.equal(t.store.alertCounts().open, 2);
  clock.advance(60_000);
  d = delivery('ops.queue.dead_letter', { queue: 'emails', count: 1 });
  assert.equal((await t.alerts.receive(d.body, d.signature, SCOPE)).outcome, 'alerted', 'after an acknowledgement the next one is new again');
  const other = delivery('payment.created', { id: 'pay_1' });
  assert.deepEqual(await t.alerts.receive(other.body, other.signature, SCOPE), { outcome: 'ignored', id: null }, 'only ops.* events are alerts');
});

test('alert hub: bad signature, stale timestamp, wrong secret and a disabled hook are refused; a failed e-mail is recorded', async () => {
  const t = testService({ ALERT_HOOK_SECRET: SECRET }, { now: () => 1_800_000_000_000, notifier: { incident: async () => {}, alert: async () => { throw new Error('atc-notify responded 503'); } } });
  const good = delivery('ops.scheduler.job_failed', { job: 'nightly' });
  await assert.rejects(t.alerts.receive(good.body, undefined, SCOPE), code('INVALID_SIGNATURE'));
  await assert.rejects(t.alerts.receive(good.body.replace('nightly', 'other'), good.signature, SCOPE), code('INVALID_SIGNATURE'));
  const wrong = delivery('ops.scheduler.job_failed', { job: 'nightly' }, 'x'.repeat(40));
  await assert.rejects(t.alerts.receive(wrong.body, wrong.signature, SCOPE), code('INVALID_SIGNATURE'));
  const stale = delivery('ops.scheduler.job_failed', { job: 'nightly' }, SECRET, 1_800_000_000 - 3600);
  await assert.rejects(t.alerts.receive(stale.body, stale.signature, SCOPE), code('INVALID_SIGNATURE'));
  const r = await t.alerts.receive(good.body, good.signature, SCOPE);
  assert.equal(r.outcome, 'alerted', 'the alert exists even though the e-mail failed');
  await t.outbox.idle();
  assert.equal(t.store.alert(/** @type {string} */ (r.id))?.notify_error, 'email: atc-notify responded 503');
  const off = testService({}, { now: () => 1_800_000_000_000 });
  await assert.rejects(off.alerts.receive(good.body, good.signature, SCOPE), code('HOOK_DISABLED'));
  assert.equal(AlertService.keyOf({ subscription: 'x' }), 'x');
  assert.equal(AlertService.keyOf({}), '-');
});

test('API: the hook takes the raw signed body without a key; alerts are listed and acknowledged by admins', async (t) => {
  const { app } = await buildApp({ ALERT_HOOK_SECRET: SECRET });
  t.after(() => app.close());
  const d = delivery('ops.webhook.subscription_disabled', { subscription: 'shop-hook', failures: 10 }, SECRET, Math.floor(Date.now() / 1000));
  const hook = (/** @type {string} */ body, /** @type {string|undefined} */ sig) => app.inject({ method: 'POST', url: '/v1/hooks/webhook-out', payload: body, headers: { 'content-type': 'application/json', ...(sig ? { 'x-webhook-signature': sig } : {}) } });
  assert.equal((await hook(d.body, undefined)).statusCode, 401);
  assert.equal((await hook(d.body, Signer.sign(d.body, Math.floor(Date.now() / 1000), [SECRET], { method: 'POST', path: '/v1/other' }))).statusCode, 401, 'a signature captured for another path does not open this one');
  const t0 = Math.floor(Date.now() / 1000);
  assert.equal((await hook(d.body, `t=${t0},v1=${Signer.digest(SECRET, d.body, t0).toString('hex')}`)).statusCode, 401, 'an unscoped v1 tag is refused');
  const ok = await hook(d.body, d.signature);
  assert.deepEqual([ok.statusCode, JSON.parse(ok.body).outcome], [202, 'alerted']);
  const list = JSON.parse((await app.inject({ url: '/v1/alerts?state=open', headers: bearer(READ_KEY) })).body);
  assert.deepEqual([list.items.length, list.items[0].type, list.items[0].severity, list.items[0].key, list.items[0].data.failures], [1, 'ops.webhook.subscription_disabled', 'warning', 'shop-hook', 10]);
  assert.equal((await app.inject({ method: 'POST', url: `/v1/alerts/${list.items[0].id}/ack`, headers: bearer(READ_KEY) })).statusCode, 403);
  const ack = JSON.parse((await app.inject({ method: 'POST', url: `/v1/alerts/${list.items[0].id}/ack`, headers: bearer(ADMIN_KEY) })).body);
  assert.deepEqual([ack.alert.state, ack.alert.ackedBy], ['acked', 'console']);
  assert.equal(JSON.parse((await app.inject({ url: '/v1/alerts?state=open', headers: bearer(READ_KEY) })).body).items.length, 0);
  assert.equal(JSON.parse((await app.inject({ url: '/v1/stats', headers: bearer(READ_KEY) })).body).openAlerts, 0);
  assert.match((await app.inject({ url: '/metrics', headers: bearer(READ_KEY) })).body, /status_alerts_open\{severity="critical"\} 0/);
  assert.equal((await app.inject({ method: 'POST', url: '/v1/alerts/alr_nope/ack', headers: bearer(ADMIN_KEY) })).statusCode, 400);
});

test('hook: the webhook-out endpoint is rate limited, so a flood of bad signatures is cut off', async (t) => {
  const { app } = await buildApp({ ALERT_HOOK_SECRET: 's'.repeat(40) });
  t.after(() => app.close());
  let last = 0;
  for (let i = 0; i < 301; i++) last = (await app.inject({ method: 'POST', url: '/v1/hooks/webhook-out', payload: '{}', headers: { 'content-type': 'application/json', 'x-webhook-signature': 't=1,v1=bad' } })).statusCode;
  assert.equal(last, 429);
});

test('alert dedupe: an unacknowledged alert absorbs repeats however long it stays open; after the ack a new one is mailed unless the last was inside ALERT_DEDUPE_MIN', async () => {
  const clock = manualClock();
  /** @type {string[]} */ const mails = [];
  const notifier = { incident: async () => {}, alert: async (/** @type {any} */ a) => { mails.push(a.id); } };
  const t = testService({ ALERT_HOOK_SECRET: SECRET, ALERT_DEDUPE_MIN: '15' }, { now: clock.now, notifier });
  const raise = async () => { const r = t.alerts.raise({ type: 'ops.backup.stale', data: { source: 'atc-auth' }, source: 'atc-backup' }); await t.outbox.idle(); return r; };
  const first = await raise();
  for (let i = 0; i < 5; i++) { clock.advance(60 * 60_000); assert.equal((await raise()).outcome, 'repeated'); }
  assert.deepEqual([mails.length, t.store.alert(first.id)?.count], [1, 6], 'five hours open: counted, never mailed again (the old window re-mailed every 15 min)');
  t.alerts.ack(first.id, 'ops');
  clock.advance(60_000);
  const second = await raise();
  assert.deepEqual([second.outcome, mails.length], ['alerted', 2], 'the first alert was raised hours ago: the new one is mailed');
  t.alerts.ack(second.id, 'ops');
  clock.advance(60_000);
  const third = await raise();
  assert.deepEqual([third.outcome, mails.length], ['alerted', 2], 'flapping right after an ack: raised, but not mailed');
  assert.match(String(t.store.alert(third.id)?.notify_error), /not e-mailed/);
});

test('alert hub: events from one source about different subjects are different alerts, the same subject again only counts', async () => {
  /** @type {string[]} */ const mails = [];
  const t = testService({ ALERT_HOOK_SECRET: SECRET }, { now: manualClock().now, notifier: { incident: async () => {}, alert: async (/** @type {any} */ a) => { mails.push(`${a.severity}: ${a.message}`); } } });
  const raise = async (/** @type {string} */ subject) => {
    const d = delivery('ops.payments.dispute_due', { source: 'atc-payments', subject, evidenceDueBy: '2027-01-05T00:00:00.000Z', dispute: { id: subject }, payment: { id: 'pay_1' } });
    return (await t.alerts.receive(d.body, d.signature, SCOPE)).outcome;
  };
  assert.deepEqual([await raise('dsp_1'), await raise('dsp_2'), await raise('dsp_1')], ['alerted', 'alerted', 'repeated']);
  await t.outbox.idle();
  assert.equal(mails.length, 2);
  assert.match(mails[0], /^critical: .*subject: dsp_1, evidenceDueBy: 2027-01-05/);
});
