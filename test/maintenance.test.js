import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MaintenanceCalendar } from '../src/domain/maintenance-calendar.js';
import { ADMIN_KEY, READ_KEY, bearer, buildApp, manualClock, testService } from './helpers.js';

const code = (/** @type {string} */ c) => (/** @type {any} */ e) => e.code === c;
const iso = (/** @type {number} */ ms) => new Date(ms).toISOString();
const H = 3_600_000;
const DAY = 86_400_000;
const FAIL = { ok: false, status: 503, latencyMs: 9, error: 'unexpected status 503' };
const OK = { ok: true, status: 200, latencyMs: 5, error: null };

test('calendar: month shifts clamp to the last day, next() skips missed occurrences and honours count and until', () => {
  const jan31 = Date.UTC(2027, 0, 31, 2);
  assert.equal(iso(MaintenanceCalendar.shift(jan31, 'month')), '2027-02-28T02:00:00.000Z');
  assert.equal(iso(MaintenanceCalendar.shift(jan31, 'month', 2)), '2027-03-31T02:00:00.000Z', 'shifted from the anchor, the day comes back');
  assert.equal(iso(MaintenanceCalendar.shift(Date.UTC(2027, 11, 15), 'month')), '2028-01-15T00:00:00.000Z');
  const w = { starts_at: Date.UTC(2027, 0, 1, 2), ends_at: Date.UTC(2027, 0, 1, 4), occurrence: 1 };
  assert.deepEqual(MaintenanceCalendar.next(w, { every: 'day' }, w.ends_at), { starts: w.starts_at + DAY, ends: w.ends_at + DAY, occurrence: 2 });
  assert.deepEqual(MaintenanceCalendar.next(w, { every: 'day' }, w.ends_at + 3 * DAY)?.occurrence, 5, 'the service was down for three days: those occurrences are skipped');
  assert.equal(MaintenanceCalendar.next(w, { every: 'day', count: 2 }, w.ends_at + 3 * DAY), null, 'count reached');
  assert.equal(MaintenanceCalendar.next(w, { every: 'week', until: iso(w.starts_at + 6 * DAY) }, w.ends_at), null, 'next start is after until');
  assert.match(String(MaintenanceCalendar.problem({ every: 'day' }, 0, 25 * H)), /at most 1 day/);
  assert.deepEqual(MaintenanceCalendar.merge([[5, 10], [0, 3], [8, 12], [20, 30]], 2, 25), [[2, 3], [5, 12], [20, 25]]);
});

test('maintenance: PATCH edits a window, ends an active one now, refuses ended ones; recurrence creates the next occurrence when one ends', () => {
  const clock = manualClock(Date.UTC(2027, 0, 4, 0));
  const s = testService(undefined, { now: clock.now });
  s.service.put('api', { url: 'https://api.example.com/health' }, 'x');
  const now = clock.now();
  const w = s.service.createMaintenance({ title: 'Nightly', startsAt: iso(now + H), endsAt: iso(now + 2 * H), recurrence: { every: 'day', count: 3 } }, 'ops');
  assert.deepEqual([w.series, w.occurrence, JSON.parse(String(w.recurrence))], [w.id, 1, { every: 'day', count: 3 }]);
  assert.throws(() => s.service.createMaintenance({ title: 'x', startsAt: iso(now + H), endsAt: iso(now + 26 * H), recurrence: { every: 'day' } }, 'ops'), code('INVALID_ARGUMENT'), 'a daily window may not last more than a day');

  const moved = s.service.updateMaintenance(w.id, { title: 'Nightly DB', message: 'Index rebuild', monitors: ['api'], startsAt: iso(now + 2 * H), endsAt: iso(now + 3 * H) });
  assert.deepEqual([moved.title, moved.message, moved.monitors, moved.starts_at, moved.ends_at], ['Nightly DB', 'Index rebuild', '["api"]', now + 2 * H, now + 3 * H]);
  assert.throws(() => s.service.updateMaintenance(w.id, { monitors: ['nope'] }), code('MONITOR_NOT_FOUND'));
  assert.throws(() => s.service.updateMaintenance(w.id, { endsAt: iso(now) }), code('INVALID_ARGUMENT'), 'a planned window cannot end before it starts');
  assert.throws(() => s.service.updateMaintenance('mnt_nope', { title: 'x' }), code('MAINTENANCE_NOT_FOUND'));

  clock.advance(2 * H + 30 * 60_000); // active now
  assert.throws(() => s.service.updateMaintenance(w.id, { startsAt: iso(clock.now() + H) }), code('INVALID_ARGUMENT'), 'an active window is not moved into the future');
  assert.equal(s.service.rollMaintenance(), 0, 'nothing ended yet');
  const ended = s.service.updateMaintenance(w.id, { endsAt: iso(clock.now() - 60_000) });
  assert.equal(ended.ends_at, clock.now(), 'ending an active window in the past ends it now');
  assert.throws(() => s.service.updateMaintenance(w.id, { title: 'late' }), code('INVALID_STATE'), 'ended windows are history');

  assert.equal(s.service.rollMaintenance(), 1);
  assert.equal(s.service.rollMaintenance(), 0, 'rolled once');
  const [second] = s.service.listMaintenance({ state: 'upcoming' }).items;
  assert.deepEqual([second.series, second.occurrence, second.title, second.starts_at, second.ends_at - second.starts_at], [w.id, 2, 'Nightly DB', now + 2 * H + DAY, H], 'one day later as planned, however early this one was ended; same title and monitors');
  assert.equal(s.store.maint(w.id)?.next_id, second.id);

  clock.t = second.starts_at + 1;
  const longer = s.service.updateMaintenance(second.id, { startsAt: iso(second.starts_at - H), endsAt: iso(second.ends_at + 2 * H) });
  assert.equal(longer.ends_at, second.ends_at + 2 * H);
  clock.t = longer.ends_at;
  s.service.rollMaintenance();
  const [third] = s.service.listMaintenance({ state: 'upcoming' }).items;
  assert.deepEqual([third.occurrence, third.starts_at, third.ends_at], [3, second.starts_at + DAY, second.ends_at + DAY], 'neither does an extension of a running window carry over');
  clock.t = third.ends_at;
  assert.equal(s.service.rollMaintenance(), 0, 'count 3: the series is over');
  assert.equal(s.store.maint(third.id)?.next_id, '-');

  // recurrence: null on a window makes it the last one
  const weekly = s.service.createMaintenance({ title: 'Weekly', startsAt: iso(clock.now() + H), endsAt: iso(clock.now() + 2 * H), recurrence: { every: 'week' } }, 'ops');
  s.service.updateMaintenance(weekly.id, { recurrence: null });
  clock.advance(3 * H);
  assert.equal(s.service.rollMaintenance(), 0);
});

test('maintenance list: state filters, keyset cursor, INVALID_CURSOR', () => {
  const clock = manualClock();
  const s = testService(undefined, { now: clock.now });
  const now = clock.now();
  for (let i = 0; i < 5; i++) s.store.maintInsert({ id: `mnt_past0${i}000000000000000${i}`, title: `past${i}`, message: '', monitors: null, starts_at: now - (i + 2) * H, ends_at: now - (i + 1) * H, plan_starts_at: now - (i + 2) * H, plan_ends_at: now - (i + 1) * H, created_by: 'x', created_at: now });
  s.service.createMaintenance({ title: 'now', startsAt: iso(now - 60_000), endsAt: iso(now + H) }, 'x');
  for (let i = 0; i < 3; i++) s.service.createMaintenance({ title: `next${i}`, startsAt: iso(now + (i + 1) * DAY), endsAt: iso(now + (i + 1) * DAY + H) }, 'x');
  const titles = (/** @type {{ items: { title: string }[] }} */ r) => r.items.map((w) => w.title);
  assert.deepEqual(titles(s.service.listMaintenance({ state: 'current' })), ['now']);
  assert.deepEqual(titles(s.service.listMaintenance({ state: 'upcoming' })), ['next0', 'next1', 'next2'], 'soonest first');
  const p1 = s.service.listMaintenance({ state: 'past', limit: 2 });
  assert.deepEqual(titles(p1), ['past0', 'past1']);
  const p2 = s.service.listMaintenance({ state: 'past', limit: 2, cursor: /** @type {string} */ (p1.nextCursor) });
  const p3 = s.service.listMaintenance({ state: 'past', limit: 2, cursor: /** @type {string} */ (p2.nextCursor) });
  assert.deepEqual([titles(p2), titles(p3), p3.nextCursor], [['past2', 'past3'], ['past4'], null]);
  const all = s.service.listMaintenance({ limit: 100 });
  assert.deepEqual([all.items.length, all.items[0].title], [9, 'next2'], 'no state: every window, newest start first');
  assert.throws(() => s.service.listMaintenance({ cursor: 'garbage' }), code('INVALID_CURSOR'));
});

test('uptime leaves out time inside the monitor\'s maintenance windows; 30d comes from incidents minus maintenance', async () => {
  const clock = manualClock();
  const s = testService({ CHECK_RETENTION_DAYS: '60' }, { now: clock.now });
  const url = 'https://api.example.com/health';
  s.service.put('api', { url, failThreshold: 1, intervalSec: 60 }, 'x');
  s.service.put('other', { url: 'https://other.example.com/', intervalSec: 60 }, 'x');
  const created = clock.now();
  // 10 passing checks, then a window for "api" only with 10 failures inside it, then 10 passing checks
  s.checker.results.set(url, [OK]);
  for (let i = 0; i < 10; i++) { clock.advance(60_000); await s.service.checkNow('api'); }
  const startsAt = clock.now() + 30_000;
  s.service.createMaintenance({ title: 'deploy', monitors: ['api'], startsAt: iso(startsAt), endsAt: iso(startsAt + 10 * 60_000) }, 'ops');
  s.service.createMaintenance({ title: 'other only', monitors: ['other'], startsAt: iso(startsAt + 11 * 60_000), endsAt: iso(startsAt + 30 * 60_000) }, 'ops');
  s.checker.results.set(url, [FAIL]);
  for (let i = 0; i < 10; i++) { clock.advance(60_000); await s.service.checkNow('api'); }
  assert.equal(s.store.openAll().length, 0, 'no incident inside the window');
  s.checker.results.set(url, [OK]);
  for (let i = 0; i < 10; i++) { clock.advance(60_000); await s.service.checkNow('api'); }
  const day = s.service.uptime('api', 1);
  assert.deepEqual([day.basis, day.checks, day.uptime], ['checks', 20, 100], 'the ten failed checks inside the window do not count; another monitor\'s window does not matter');

  // 30 d: an incident that ran on into a window counts only outside it
  clock.advance(2 * H);
  const t0 = clock.now();
  s.store.openIncident('inc_a', 'api', t0, 'down', 1);
  s.service.createMaintenance({ title: 'fix', monitors: ['api'], startsAt: iso(t0 + 30 * 60_000), endsAt: iso(t0 + H) }, 'ops');
  clock.advance(2 * H);
  s.store.closeIncident('inc_a', clock.now());
  const month = s.service.uptime('api', 30);
  const span = clock.now() - created - 10 * 60_000 - 30 * 60_000; // both api windows left out of the span
  assert.deepEqual([month.basis, month.uptime], ['incidents', Math.round((1 - (2 * H - 30 * 60_000) / span) * 100_000) / 1_000]);
  assert.equal(s.service.uptime('api', 7).basis, 'checks');
});

test('HTTP: GET /v1/maintenance pages with state and cursor; PATCH needs write; bad cursor is 400 INVALID_CURSOR', async (t) => {
  const { app } = await buildApp();
  t.after(() => app.close());
  const h = { ...bearer(ADMIN_KEY), 'content-type': 'application/json' };
  const now = Date.now();
  /** @type {any[]} */ const created = [];
  for (let i = 0; i < 3; i++) {
    const res = await app.inject({ method: 'POST', url: '/v1/maintenance', headers: h, payload: { title: `w${i}`, startsAt: iso(now + (i + 1) * H), endsAt: iso(now + (i + 2) * H), recurrence: i === 0 ? { every: 'week', until: iso(now + 30 * DAY) } : null } });
    assert.equal(res.statusCode, 201, res.body);
    created.push(res.json().maintenance);
  }
  assert.deepEqual([created[0].recurrence, created[0].occurrence, created[0].nextId, created[1].recurrence], [{ every: 'week', until: iso(now + 30 * DAY) }, 1, null, null]);
  let res = await app.inject({ url: '/v1/maintenance?state=upcoming&limit=2', headers: bearer(READ_KEY) });
  assert.deepEqual([res.statusCode, res.json().items.map((/** @type {any} */ w) => w.title), typeof res.json().nextCursor], [200, ['w0', 'w1'], 'string']);
  res = await app.inject({ url: `/v1/maintenance?state=upcoming&limit=2&cursor=${encodeURIComponent(res.json().nextCursor)}`, headers: bearer(READ_KEY) });
  assert.deepEqual([res.json().items.map((/** @type {any} */ w) => w.title), res.json().nextCursor], [['w2'], null]);
  res = await app.inject({ url: '/v1/maintenance?cursor=nope', headers: bearer(READ_KEY) });
  assert.deepEqual([res.statusCode, res.json().error.code], [400, 'INVALID_CURSOR']);
  assert.equal((await app.inject({ url: '/v1/maintenance?state=old', headers: bearer(READ_KEY) })).statusCode, 400);

  const patch = (/** @type {string} */ key, /** @type {object} */ body) => app.inject({ method: 'PATCH', url: `/v1/maintenance/${created[1].id}`, headers: { ...bearer(key), 'content-type': 'application/json' }, payload: body });
  assert.equal((await patch(READ_KEY, { title: 'x' })).statusCode, 403);
  assert.equal((await patch(ADMIN_KEY, {})).statusCode, 400, 'an empty patch changes nothing');
  assert.equal((await patch(ADMIN_KEY, { note: 'x' })).statusCode, 400, 'unknown fields are refused');
  res = await patch(ADMIN_KEY, { title: 'Router swap', message: 'Short blips expected', endsAt: iso(now + 4 * H), recurrence: { every: 'month', count: 6 } });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual([res.json().maintenance.title, res.json().maintenance.message, res.json().maintenance.endsAt, res.json().maintenance.recurrence], ['Router swap', 'Short blips expected', iso(now + 4 * H), { every: 'month', count: 6 }]);
  assert.equal((await app.inject({ method: 'PATCH', url: '/v1/maintenance/mnt_000000aaaaaaaaaaaaaaaa', headers: h, payload: { title: 'x' } })).statusCode, 404);
});
