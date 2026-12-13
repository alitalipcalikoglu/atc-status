import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Feed } from '../src/http/feed.js';
import { ADMIN_KEY, READ_KEY, bearer, buildApp } from './helpers.js';

const FAIL = { ok: false, status: 503, latencyMs: 9, error: 'unexpected status 503 from 10.0.0.7' };
const OK = { ok: true, status: 200, latencyMs: 5, error: null };

test('feed: hand-written RSS escapes text and drops characters XML does not allow', () => {
  const xml = Feed.render({ title: 'A & B <status>', link: 'https://s.example/status?a=1&b=2', updatedAt: 0, entries: [{ id: 'inc_1', title: '"Quoted" <script>alert(1)</script>', description: `line1\nbell\u0007 ]]> 'x'`, at: 86_400_000 }] });
  assert.match(xml, /^<\?xml version="1.0" encoding="UTF-8"\?>\n<rss version="2.0">/);
  assert.match(xml, /<title>A &amp; B &lt;status&gt;<\/title>/);
  assert.match(xml, /<link>https:\/\/s\.example\/status\?a=1&amp;b=2<\/link>/);
  assert.match(xml, /<title>&quot;Quoted&quot; &lt;script&gt;alert\(1\)&lt;\/script&gt;<\/title>/);
  assert.match(xml, /<description>line1\nbell ]]&gt; &apos;x&apos;<\/description>/);
  assert.match(xml, /<pubDate>Fri, 02 Jan 1970 00:00:00 GMT<\/pubDate>/);
  assert.doesNotMatch(xml, /<script>|\u0007/);
});

test('post-mortem: PATCH /v1/incidents/:id (write), plain text, shown on the public page and feed only once resolved; RSS feed is public and cached', async (t) => {
  const { app, service, checker } = await buildApp({ STATUS_PAGE_TITLE: 'Acme <status>', STATUS_PUBLIC_URL: 'https://status.example.test' });
  t.after(() => app.close());
  const h = { ...bearer(ADMIN_KEY), 'content-type': 'application/json' };
  const url = 'https://api.example.com/health';
  service.put('api', { name: 'API & Co', url, failThreshold: 1, public: true }, 'x');
  service.put('secret', { name: 'Internal', url: 'https://internal.example.com/', failThreshold: 1 }, 'x');
  checker.results.set(url, [FAIL]);
  checker.results.set('https://internal.example.com/', [FAIL]);
  await service.checkNow('api');
  await service.checkNow('secret');
  const [incident] = service.store.openAll().filter((i) => i.monitor === 'api');
  const text = 'Root cause: <b>bad</b> deploy.\r\nFix: rollback.\u0000\u001b\n\n- action items';
  const patch = (/** @type {string} */ key, /** @type {unknown} */ body) => app.inject({ method: 'PATCH', url: `/v1/incidents/${incident.id}`, headers: { ...bearer(key), 'content-type': 'application/json' }, payload: JSON.stringify(body) });
  assert.equal((await patch(READ_KEY, { postmortem: 'x' })).statusCode, 403);
  assert.equal((await patch(ADMIN_KEY, { postmortem: 'x'.repeat(20_001) })).statusCode, 400);
  assert.equal((await patch(ADMIN_KEY, {})).statusCode, 400);
  let res = await patch(ADMIN_KEY, { postmortem: text });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().incident.postmortem, 'Root cause: <b>bad</b> deploy.\nFix: rollback.\n\n- action items', 'control characters dropped, line breaks kept');
  assert.equal(typeof res.json().incident.postmortemAt, 'string');
  let page = /** @type {any} */ (service.publicSummary());
  assert.equal(page.incidents[0].postmortem, null, 'not shown while the incident is open');
  checker.results.set(url, [OK]);
  await service.checkNow('api');
  page = /** @type {any} */ (service.publicSummary());
  assert.match(page.incidents[0].postmortem, /^Root cause/);
  const html = (await app.inject({ url: '/status' })).body;
  assert.match(html, /<summary>Post-mortem<\/summary><p class="pm">Root cause: &lt;b&gt;bad&lt;\/b&gt; deploy\.\nFix: rollback\./);
  assert.match(html, /<link rel="alternate" type="application\/rss\+xml" title="Acme &lt;status&gt;" href="status\/feed\.xml">/, 'relative to /status: under the gateway\'s /status prefix');

  const feed = await app.inject({ url: '/feed.xml' });
  assert.deepEqual([feed.statusCode, feed.headers['content-type'], feed.headers['cache-control']], [200, 'application/rss+xml; charset=utf-8', 'public, max-age=60']);
  assert.match(feed.body, /<title>Acme &lt;status&gt;<\/title>/);
  assert.match(feed.body, /<link>https:\/\/status\.example\.test\/status<\/link>/);
  assert.match(feed.body, /<title>Resolved: API &amp; Co<\/title>/);
  assert.match(feed.body, /Post-mortem: Root cause: &lt;b&gt;bad&lt;\/b&gt;/);
  assert.doesNotMatch(feed.body, /Internal|10\.0\.0\.7|api\.example\.com/, 'names only, public monitors only, no error texts or URLs');
  await app.inject({ method: 'POST', url: '/v1/maintenance', headers: h, payload: { title: 'DB upgrade', monitors: ['api'], startsAt: new Date(Date.now() + 3_600_000).toISOString(), endsAt: new Date(Date.now() + 7_200_000).toISOString() } });
  assert.equal((await app.inject({ url: '/feed.xml' })).body, feed.body, 'cached for 60 s');
  assert.equal((await app.inject({ url: '/status/feed.xml' })).body, feed.body, 'the same feed under /status');
  service.feedCache = null;
  assert.match((await app.inject({ url: '/feed.xml' })).body, /<title>Maintenance: DB upgrade<\/title>/);
  res = await patch(ADMIN_KEY, { postmortem: null });
  assert.equal(res.json().incident.postmortem, null, 'null clears it');
  assert.equal((await app.inject({ method: 'PATCH', url: '/v1/incidents/inc_000000aaaaaaaaaaaaaaaa', headers: h, payload: { postmortem: 'x' } })).statusCode, 404);
});
