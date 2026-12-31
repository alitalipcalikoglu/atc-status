import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Notifier } from '../src/net/notifier.js';

test('notifier: generic e-mail per incident event with an idempotency key; errors carry the notify message', async () => {
  /** @type {any[]} */ const calls = [];
  const target = { url: 'http://notify.test', apiKey: 'n'.repeat(40), to: ['ops@example.com'], appName: 'Acme', timeoutMs: 1000 };
  const n = new Notifier(target, /** @type {any} */ (async (/** @type {string} */ url, /** @type {any} */ init) => { calls.push({ url, init, body: JSON.parse(init.body) }); return new Response('{}', { status: 202 }); }));
  const incident = /** @type {any} */ ({ id: 'inc_x', opened_at: 0, closed_at: 125_000, cause: 'unexpected status 503', last_error: 'timed out', failures: 3 });
  const monitor = /** @type {any} */ ({ id: 'shop', name: 'Shop' });
  await n.incident('opened', { ...incident, closed_at: null }, monitor);
  await n.incident('closed', incident, monitor);
  assert.deepEqual(calls.map((c) => [c.url, c.init.headers.authorization, c.body.channel, c.body.template, c.body.to, c.init.headers['idempotency-key'], c.body.data.subject]), [
    ['http://notify.test/v1/messages', `Bearer ${'n'.repeat(40)}`, 'email', 'generic', ['ops@example.com'], 'atc-status:inc_x:opened:af3c8254', 'DOWN: Shop'],
    ['http://notify.test/v1/messages', `Bearer ${'n'.repeat(40)}`, 'email', 'generic', ['ops@example.com'], 'atc-status:inc_x:closed:af3c8254', 'RECOVERED: Shop'],
  ]);
  assert.match(calls[1].body.data.paragraphs[0], /after 2m 5s/);
  const failing = new Notifier(target, /** @type {any} */ (async () => new Response(JSON.stringify({ error: { message: 'template not found' } }), { status: 422 })));
  await assert.rejects(failing.incident('opened', incident, monitor), /atc-notify: template not found/);
});

test('notifier: a digest never has more paragraphs than the template takes, and says what it leaves out', async () => {
  /** @type {any[]} */ const sent = [];
  const n = new Notifier({ url: 'http://notify.test', apiKey: 'n'.repeat(40), to: [], appName: 'Acme', timeoutMs: 1000 }, /** @type {any} */ (async (/** @type {string} */ _url, /** @type {any} */ init) => { sent.push(JSON.parse(init.body).data.paragraphs); return new Response('{}', { status: 202 }); }));
  const links = { unsubscribe: 'https://s.test/u', preferences: 'https://s.test/p' };
  const digest = async (/** @type {number} */ incidents, /** @type {number} */ windows) => {
    await n.subscriberDigest('a@example.com', 'daily', {
      incidents: Array.from({ length: incidents }, (_, i) => ({ monitor: `M${i}`, openedAt: i, closedAt: i + 1 })),
      maintenance: Array.from({ length: windows }, (_, i) => ({ title: `W${i}`, startsAt: i, endsAt: i + 1 })),
    }, links, 'Acme', 'key');
    return /** @type {string[]} */ (sent.at(-1));
  };
  for (const [i, w] of [[0, 0], [17, 0], [18, 0], [12, 5], [13, 5], [200, 40], [0, 40]]) {
    const p = await digest(i, w);
    assert.ok(p.length <= 20, `${i} incidents, ${w} windows: ${p.length}`);
    assert.equal(p[0], i ? `${i} incident(s):` : 'No incidents.');
    assert.match(String(p.at(-1)), /^Unsubscribe/);
  }
  assert.equal((await digest(17, 0)).filter((l) => l.startsWith('M')).length, 17, 'all of them while they fit');
  const cut = await digest(200, 40);
  assert.deepEqual([cut.filter((l) => /^M\d/.test(l)).length, cut.filter((l) => l.startsWith('And'))], [11, ['And 189 more incident(s) on the status page.', 'And 36 more planned window(s) on the status page.']]);
});
