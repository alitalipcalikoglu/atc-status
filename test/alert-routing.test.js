import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { Signer } from '@atc-web/atc-service-core/http';
import { Config, ConfigError } from '../src/config.js';
import { StatusApi } from '../src/http/status-api.js';
import { ADMIN_KEY, bearer, buildApp, manualClock, testEnv, testService } from './helpers.js';

const code = (/** @type {string} */ c) => (/** @type {any} */ e) => e.code === c;
const SECRET = 'w'.repeat(40);
const FAIL = { ok: false, status: 503, latencyMs: 9, error: 'unexpected status 503' };
const OK = { ok: true, status: 200, latencyMs: 5, error: null };
const tlsResult = (/** @type {string} */ fp, /** @type {number} */ days) => ({ ok: true, status: null, latencyMs: 4, error: null, warning: `certificate expires in ${days} days`, certExpiresAt: 1_800_000_000_000 + days * 86_400_000, certFingerprint: fp });

/** A receiver that records every request. */
async function receiver() {
  /** @type {{ path: string, headers: import('node:http').IncomingHttpHeaders, body: string }[]} */
  const got = [];
  let status = 204;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => { got.push({ path: String(req.url), headers: req.headers, body }); res.writeHead(status).end(); });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
  const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
  return { got, url: `http://127.0.0.1:${port}/hooks/status?src=atc`, fail: () => { status = 500; }, close: () => new Promise((r) => server.close(() => r(undefined))) };
}

test('Config: alert webhooks need the secret and an allowlist; TLS_WARN_DAYS and DIGEST_HOUR_UTC are validated; the budget takes the longer alert timeout', () => {
  const c = Config.fromEnv(testEnv());
  assert.deepEqual([c.alertWebhook, c.tlsWarnDays, c.digestHourUtc, c.subscriberLinkSecret], [null, 14, 8, null]);
  const on = Config.fromEnv(testEnv({ ALERT_WEBHOOK_SECRET: SECRET, ALERT_WEBHOOK_ALLOWED_HOSTS: 'Hooks.Example.com,10.0.0.5', ALERT_WEBHOOK_TIMEOUT_MS: '3000' }));
  assert.deepEqual([on.alertWebhook?.allowedHosts, on.alertWebhook?.allowPrivate, on.alertWebhook?.timeoutMs], [['hooks.example.com', '10.0.0.5'], false, 3000]);
  assert.throws(() => Config.fromEnv(testEnv({ ALERT_WEBHOOK_SECRET: SECRET })), ConfigError, 'the allowlist is required');
  assert.throws(() => Config.fromEnv(testEnv({ ALERT_WEBHOOK_SECRET: 'short', ALERT_WEBHOOK_ALLOWED_HOSTS: 'a.b' })), ConfigError);
  assert.throws(() => Config.fromEnv(testEnv({ ALERT_WEBHOOK_ALLOWED_HOSTS: 'a.b' })), ConfigError, 'a list without the secret is a mistake');
  assert.throws(() => Config.fromEnv(testEnv({ TLS_WARN_DAYS: '0' })), ConfigError);
  assert.throws(() => Config.fromEnv(testEnv({ DIGEST_HOUR_UTC: '24' })), ConfigError);
  assert.throws(() => Config.fromEnv(testEnv({ SUBSCRIBER_LINK_SECRET: 'short' })), ConfigError);
  assert.equal(Config.fromEnv(testEnv({ ALERT_WEBHOOK_SECRET: SECRET, ALERT_WEBHOOK_ALLOWED_HOSTS: 'a.b', ALERT_WEBHOOK_TIMEOUT_MS: '20000' })).forceExitMs, 60_000 + 20_000 + 5_000 + 5_000 + 5_000, 'a webhook timeout above NOTIFY_TIMEOUT_MS raises the budget');
});

test('per-monitor routing: own recipients, down_only, signed v2 webhook; failures are recorded on the incident', async (t) => {
  const r = await receiver();
  t.after(r.close);
  /** @type {string[]} */ const mails = [];
  const notifier = { target: { to: ['GLOBAL'] }, incident: async (/** @type {string} */ ev, /** @type {any} */ _i, /** @type {any} */ m, /** @type {string[]|undefined} */ to) => { mails.push(`${ev}:${m.id}:${(to ?? ['GLOBAL']).join(',')}`); }, alert: async () => {} };
  const s = testService({ NOTIFY_URL: 'http://notify.test', NOTIFY_API_KEY: 'k', ALERT_EMAILS: 'ops@example.com', ALERT_WEBHOOK_SECRET: SECRET, ALERT_WEBHOOK_ALLOWED_HOSTS: '127.0.0.1', ALERT_WEBHOOK_ALLOW_PRIVATE: 'true' }, { now: () => Date.now(), notifier });
  const url = 'https://api.example.com/health';
  assert.throws(() => s.service.put('bad', { url, alerts: { emails: ['nope'] } }, 'x'), code('INVALID_ARGUMENT'));
  assert.throws(() => s.service.put('bad', { url, alerts: { webhookUrl: 'https://evil.example.com/x' } }, 'x'), code('TARGET_NOT_ALLOWED'));
  assert.throws(() => s.service.put('bad', { url, alerts: { webhookUrl: 'ftp://127.0.0.1/x' } }, 'x'), code('TARGET_NOT_ALLOWED'));
  s.service.put('api', { url, failThreshold: 1, alerts: { emails: ['Team@Example.com', 'team@example.com', 'lead@example.com'], webhookUrl: r.url } }, 'x');
  assert.deepEqual(JSON.parse(String(s.store.monitor('api')?.alert_route)), { emails: ['team@example.com', 'lead@example.com'], webhookUrl: r.url, severity: 'all' }, 'addresses normalised and deduplicated');
  s.service.put('quiet', { url: 'https://quiet.example.com/', failThreshold: 1, alerts: { severity: 'down_only' } }, 'x');
  s.service.put('plain', { url: 'https://plain.example.com/', failThreshold: 1 }, 'x');
  for (const u of [url, 'https://quiet.example.com/', 'https://plain.example.com/']) s.checker.results.set(u, [FAIL, OK]);
  for (let i = 0; i < 2; i++) { for (const id of ['api', 'quiet', 'plain']) await s.service.checkNow(id); await s.outbox.idle(); }
  assert.deepEqual(mails.sort(), ['closed:api:team@example.com,lead@example.com', 'closed:plain:GLOBAL', 'opened:api:team@example.com,lead@example.com', 'opened:plain:GLOBAL', 'opened:quiet:GLOBAL'], 'own recipients; no recovery mail for down_only; the others go to ALERT_EMAILS');
  assert.deepEqual(r.got.map((g) => JSON.parse(g.body).type), ['incident.opened', 'incident.closed']);
  const first = r.got[0];
  assert.equal(first.path, '/hooks/status?src=atc');
  assert.ok(Signer.verify([SECRET], first.body, String(first.headers['x-webhook-signature']), { scope: { method: 'POST', path: first.path } }), 'v2 signature over method, path with query and body');
  assert.deepEqual(Object.keys(JSON.parse(first.body)).sort(), ['at', 'incident', 'monitor', 'type']);
  assert.match(String(first.headers['idempotency-key']), /^atc-status:api:opened:inc_/);

  r.fail();
  s.checker.results.set(url, [FAIL]);
  await s.service.checkNow('api');
  await s.outbox.idle();
  const [open] = s.store.openAll().filter((i) => i.monitor === 'api');
  assert.match(String(open.notify_error), /^opened: webhook: receiver responded 500/, 'the mail went out, the webhook failure is recorded');
  s.service.put('api', { alerts: null }, 'x');
  assert.equal(s.store.monitor('api')?.alert_route, null, 'null goes back to the global recipients');
  const off = testService();
  assert.throws(() => off.service.put('x', { url, alerts: { webhookUrl: 'https://hooks.example.com/' } }, 'x'), code('TARGET_NOT_ALLOWED'), 'webhooks are off without ALERT_WEBHOOK_SECRET');
});

test('TLS expiry: a warning check makes the monitor degraded, raises one tls_expiring alert per certificate, shows on the public page', async () => {
  const clock = manualClock();
  /** @type {string[]} */ const mails = [];
  const notifier = { target: { to: ['GLOBAL'] }, incident: async () => {}, alert: async (/** @type {any} */ a, /** @type {string[]|undefined} */ to) => { mails.push(`${a.type}:${(to ?? ['GLOBAL']).join(',')}`); } };
  /** @type {string[]} */ const events = [];
  const s = testService({ ALERT_DEDUPE_MIN: '15' }, { now: clock.now, notifier, publisher: { publish: (/** @type {string} */ type) => { events.push(type); return true; } } });
  const url = 'https://shop.example.com:443';
  s.service.put('cert', { kind: 'tls', url, public: true, alerts: { emails: ['web@example.com'] } }, 'x');
  s.checker.results.set(url, [tlsResult('AA:01', 10), tlsResult('AA:01', 9), tlsResult('BB:02', 12), OK]);
  await s.service.checkNow('cert');
  const m = s.service.get('cert');
  assert.deepEqual([s.service.stateOf(m), m.warning, m.cert_expires_at, m.tls_alerted], ['degraded', 'certificate expires in 10 days', 1_800_000_000_000 + 10 * 86_400_000, 'AA:01']);
  assert.equal(s.store.openAll().length, 0, 'a warning opens no incident');
  const page = /** @type {any} */ (s.service.publicSummary());
  assert.deepEqual([page.monitors[0].state, page.monitors[0].warning, page.overall], ['degraded', 'tls_expiring', 'degraded']);
  clock.advance(86_400_000);
  await s.service.checkNow('cert');
  assert.deepEqual([mails, events], [['tls_expiring:web@example.com'], ['monitor.tls_expiring']], 'once per certificate, by the monitor\'s routing');
  const alerts = s.store.alerts({ limit: 10 });
  assert.deepEqual([alerts.length, alerts[0].type, alerts[0].dedupe_key, alerts[0].severity], [1, 'tls_expiring', 'cert', 'warning']);
  s.alerts.ack(alerts[0].id, 'ops');
  clock.advance(86_400_000);
  await s.service.checkNow('cert');
  assert.equal(mails.length, 2, 'a renewed certificate that again expires soon is a new alert');
  await s.service.checkNow('cert');
  assert.deepEqual([s.service.stateOf(s.service.get('cert')), s.service.get('cert').warning], ['up', null], 'a check without a warning clears it');
});

test('API: alerts routing on PUT and in the view; the audit event carries counts, not addresses or the URL', async (t) => {
  const { app } = await buildApp({ ALERT_WEBHOOK_SECRET: SECRET, ALERT_WEBHOOK_ALLOWED_HOSTS: 'hooks.example.com' });
  t.after(() => app.close());
  const h = { ...bearer(ADMIN_KEY), 'content-type': 'application/json' };
  let res = await app.inject({ method: 'PUT', url: '/v1/monitors/api', headers: h, payload: { url: 'https://api.example.com/', alerts: { emails: ['a@example.com'], webhookUrl: 'https://hooks.example.com/x?token=abc', severity: 'down_only' } } });
  assert.equal(res.statusCode, 201, res.body);
  assert.deepEqual(res.json().monitor.alerts, { emails: ['a@example.com'], webhookUrl: 'https://hooks.example.com/x?token=abc', severity: 'down_only' });
  assert.deepEqual([res.json().monitor.warning, res.json().monitor.certExpiresAt], [null, null]);
  res = await app.inject({ method: 'PUT', url: '/v1/monitors/api', headers: h, payload: { alerts: { webhookUrl: 'https://other.example.com/' } } });
  assert.deepEqual([res.statusCode, res.json().error.code], [400, 'TARGET_NOT_ALLOWED']);
  res = await app.inject({ method: 'PUT', url: '/v1/monitors/api', headers: h, payload: { alerts: { emails: Array.from({ length: 11 }, (_, i) => `a${i}@example.com`) } } });
  assert.equal(res.statusCode, 400);
  assert.deepEqual(StatusApi.auditSettings({ url: 'u', alerts: { emails: ['a@b.co', 'c@d.co'], webhookUrl: 'https://h/x?token=1' } }), { url: 'u', alerts: { emails: 2, webhook: true, severity: 'all' } });
});
