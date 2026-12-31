import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { Ids } from '@atc-web/atc-service-core/ids';
import { Cursor } from '@atc-web/atc-service-core/pagination';
import { PageCursor } from './page-cursor.js';
import { StatusError } from './errors.js';
import { MaintenanceCalendar } from './maintenance-calendar.js';
import { SubscriberLinks } from './subscriber-links.js';

/** @typedef {import('../types.js').MonitorRow} MonitorRow */
/** @typedef {import('../types.js').IncidentRow} IncidentRow */
/** @typedef {import('../types.js').CheckResult} CheckResult */

/**
 * Monitor rules: due checks run with bounded concurrency; `failThreshold` failed checks in a row
 * open an incident (one per monitor at most); the first successful check closes it. Opening and
 * closing an incident alerts by the monitor's routing (its own recipients or ALERT_EMAILS, its
 * webhook) and queues the subscriber mails, which are sent apart from the checks.
 */
export class StatusService {
  static ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
  static DEFAULTS = Object.freeze({ graceSec: 60, description: '', method: 'GET', intervalSec: 60, timeoutMs: 5_000, expectStatus: [200], failThreshold: 2, public: false, paused: false });
  static DAY = 86_400_000;
  /** One confirmation mail per address per this long; unconfirmed sign-ups live this long times 12. */
  static CONFIRM_RESEND_MS = 10 * 60_000;
  static HOSTNAME = /^(?=.{1,253}$)([a-z0-9_]([a-z0-9-_]{0,61}[a-z0-9])?\.)*[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.?$/i;
  static DNS_TYPES = ['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS'];
  static UPDATE_STATUSES = ['investigating', 'identified', 'monitoring', 'resolved'];
  static EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,63}$/;
  /** Characters kept in a post-mortem: printable text, tabs and line breaks. */
  static CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
  static FEED_CACHE_MS = 60_000;
  /** Default `failThreshold` of a heartbeat: one missed ping is a loss, and the next is a whole interval away. */
  static HEARTBEAT_FAIL_THRESHOLD = 1;

  /**
   * @param {object} deps
   * @param {import('../config.js').Config} deps.config
   * @param {import('../store/status-store.js').StatusStore} deps.store
   * @param {import('../net/checker.js').Checker} deps.checker
   * @param {import('../net/notifier.js').Notifier|null} [deps.notifier]
   * @param {{ publish: (type: string, data?: unknown) => boolean }} [deps.publisher]
   * @param {import('./alert-service.js').AlertService} deps.alerts  Records `tls_expiring` alerts.
   * @param {import('./alert-outbox.js').AlertOutbox} deps.outbox  The operator alerts on their way out.
   * @param {import('./subscriber-mailer.js').SubscriberMailer|null} [deps.mailer]  The subscriber mail queue.
   * @param {SubscriberLinks} [deps.links]  Subscriber link tokens.
   * @param {() => number} [deps.now]
   * @param {import('../types.js').Logger} [deps.logger]
   */
  constructor({ config, store, checker, notifier = null, publisher, alerts, outbox, mailer = null, links, now = Date.now, logger }) {
    this.config = config;
    this.store = store;
    this.checker = checker;
    this.notifier = notifier;
    this.publisher = publisher ?? { publish: () => false };
    this.alerts = alerts;
    this.outbox = outbox;
    this.mailer = mailer;
    this.links = links ?? SubscriberLinks.from(config, store);
    this.now = now;
    this.logger = logger;
    this.stopping = new AbortController();
    /** @type {Map<string, Promise<unknown>>} */
    this.inFlight = new Map();
    /** @type {{ at: number, value: unknown }|null} */
    this.pageCache = null;
    /** @type {{ at: number, value: unknown }|null} */
    this.feedCache = null;
  }

  /**
   * Create the `<id>-health` / `<id>-ready` monitors of MONITOR_SEEDS; keep their URL and interval in
   * step with the env. A timeout set by hand that no longer fits a shorter interval is cut to it.
   */
  seed() {
    const now = this.now();
    for (const s of this.config.seeds) {
      for (const kind of ['health', 'ready']) {
        const id = `${s.id}-${kind}`;
        const url = `${s.url}/${kind}`;
        const existing = this.store.monitor(id);
        if (!existing) {
          this.store.insert(/** @type {MonitorRow} */ ({
            id, name: `${s.id} ${kind}`, description: kind === 'health' ? 'Process is up' : 'Dependencies are ready', url, method: 'GET',
            interval_sec: this.config.limits.seedIntervalSec, timeout_ms: StatusService.DEFAULTS.timeoutMs, expect_status: '[200]', fail_threshold: StatusService.DEFAULTS.failThreshold,
            public: 1, paused: 0, origin: 'env', next_at: now, created_by: 'MONITOR_SEEDS', created_at: now, updated_at: now,
          }));
        } else if (existing.origin === 'env') {
          const interval = this.config.limits.seedIntervalSec;
          const timeout = Math.min(existing.timeout_ms, interval * 1000);
          if (existing.url !== url || existing.interval_sec !== interval || existing.timeout_ms !== timeout) this.store.update({ ...existing, url, interval_sec: interval, timeout_ms: timeout, next_at: now, updated_at: now });
        }
      }
    }
  }

  /** @returns {MonitorRow[]} */
  list() { return this.store.monitors(); }

  /** @param {string} id @returns {MonitorRow} */
  get(id) {
    const m = this.store.monitor(id);
    if (!m) throw new StatusError('MONITOR_NOT_FOUND', `no monitor "${id}"`);
    return m;
  }

  /**
   * Create or change a monitor. Omitted fields keep their value (defaults on create). The kind is
   * fixed when the monitor is created. A seeded monitor's URL belongs to MONITOR_SEEDS and cannot be changed here.
   * Creating a heartbeat monitor (or `rotateToken`) returns the ping token once; only its hash is stored.
   * @param {string} id
   * @param {{ kind?: 'http'|'tcp'|'tls'|'dns'|'heartbeat', dnsType?: 'A'|'AAAA'|'CNAME'|'MX'|'TXT'|'NS', name?: string, description?: string, url?: string, method?: 'GET'|'HEAD', expectText?: string|null, warnDays?: number|null, graceSec?: number, rotateToken?: boolean, intervalSec?: number, timeoutMs?: number, expectStatus?: number[], failThreshold?: number, public?: boolean, paused?: boolean, alerts?: { emails?: string[], webhookUrl?: string|null, severity?: 'all'|'down_only' }|null }} body
   * @param {string} by
   * @returns {{ monitor: MonitorRow, created: boolean, pingToken: string|null }}
   */
  put(id, body, by) {
    if (!StatusService.ID_PATTERN.test(id)) throw new StatusError('INVALID_ARGUMENT', 'id must be lowercase letters, digits and dashes');
    const existing = this.store.monitor(id);
    const kind = existing?.kind ?? body.kind ?? 'http';
    if (existing && body.kind !== undefined && body.kind !== existing.kind) throw new StatusError('INVALID_ARGUMENT', 'the kind of a monitor cannot be changed; create another monitor');
    if (kind === 'heartbeat') {
      if (body.url !== undefined || body.method !== undefined || body.expectText != null || body.warnDays != null || body.expectStatus !== undefined) throw new StatusError('INVALID_ARGUMENT', 'a heartbeat monitor has no url, method, expectText, warnDays or expectStatus');
    } else {
      if (!existing && !body.url) throw new StatusError('INVALID_ARGUMENT', 'url is required for a new monitor');
      if (body.graceSec !== undefined || body.rotateToken) throw new StatusError('INVALID_ARGUMENT', 'graceSec and rotateToken belong to heartbeat monitors');
      if (body.expectText != null && kind !== 'http' && kind !== 'dns') throw new StatusError('INVALID_ARGUMENT', 'expectText belongs to http and dns monitors');
      if (body.dnsType !== undefined && kind !== 'dns') throw new StatusError('INVALID_ARGUMENT', 'dnsType belongs to dns monitors');
      if (kind === 'dns' && body.url !== undefined && !StatusService.HOSTNAME.test(body.url)) throw new StatusError('INVALID_ARGUMENT', 'a dns monitor\'s url is a host name, e.g. example.com');
      if (body.warnDays != null && kind !== 'tls') throw new StatusError('INVALID_ARGUMENT', 'warnDays belongs to tls monitors');
      if (kind !== 'http' && (body.method !== undefined || body.expectStatus !== undefined)) throw new StatusError('INVALID_ARGUMENT', 'method and expectStatus belong to http monitors');
    }
    if (!existing && this.store.count() >= this.config.limits.maxMonitors) throw new StatusError('LIMIT_EXCEEDED', `at most ${this.config.limits.maxMonitors} monitors`);
    if (existing?.origin === 'env' && body.url !== undefined && body.url !== existing.url) throw new StatusError('INVALID_ARGUMENT', 'the URL of a monitor from MONITOR_SEEDS is set by that variable');
    if (body.url !== undefined && existing?.origin !== 'env' && kind !== 'dns') {
      try { this.checker.guard.check(body.url); } catch (err) { throw new StatusError('TARGET_NOT_ALLOWED', /** @type {Error} */ (err).message); }
    }
    const route = body.alerts === undefined ? existing?.alert_route ?? null : this.#alertRoute(body.alerts);
    const d = StatusService.DEFAULTS;
    const now = this.now();
    const grace = kind === 'heartbeat' ? body.graceSec ?? existing?.grace_sec ?? d.graceSec : null;
    const interval = body.intervalSec ?? existing?.interval_sec ?? d.intervalSec;
    const timeout = body.timeoutMs ?? existing?.timeout_ms ?? d.timeoutMs;
    if (kind !== 'heartbeat' && timeout > interval * 1000) throw new StatusError('INVALID_ARGUMENT', 'timeoutMs must not exceed the interval');
    const paused = body.paused ?? (existing ? existing.paused === 1 : d.paused);
    // Check soon after creating, unpausing or changing what or how often to check. A heartbeat gets a full interval and its grace first.
    const reschedule = !existing || (existing.paused === 1 && !paused) || (body.url !== undefined && body.url !== existing.url) || interval !== existing.interval_sec || (grace !== null && grace !== existing.grace_sec);
    const token = kind === 'heartbeat' && (!existing || body.rotateToken) ? randomBytes(20).toString('hex') : null;
    /** @type {MonitorRow} */
    const m = /** @type {any} */ ({
      ...(existing ?? { origin: 'api', created_by: by, created_at: now }),
      id,
      kind,
      dns_type: kind === 'dns' ? body.dnsType ?? existing?.dns_type ?? 'A' : null,
      name: body.name ?? existing?.name ?? id,
      description: body.description ?? existing?.description ?? d.description,
      url: kind === 'heartbeat' ? '' : body.url ?? existing?.url,
      method: body.method ?? existing?.method ?? d.method,
      expect_text: body.expectText === undefined ? existing?.expect_text ?? null : body.expectText,
      warn_days: kind === 'tls' ? (body.warnDays === undefined ? existing?.warn_days ?? null : body.warnDays) : null,
      grace_sec: grace,
      ping_hash: token ? StatusService.hashToken(token) : existing?.ping_hash ?? null,
      interval_sec: interval,
      timeout_ms: timeout,
      expect_status: body.expectStatus ? JSON.stringify([...new Set(body.expectStatus)].sort((a, b) => a - b)) : existing?.expect_status ?? JSON.stringify(d.expectStatus),
      fail_threshold: body.failThreshold ?? existing?.fail_threshold ?? (kind === 'heartbeat' ? StatusService.HEARTBEAT_FAIL_THRESHOLD : d.failThreshold),
      public: (body.public ?? (existing ? existing.public === 1 : d.public)) ? 1 : 0,
      paused: paused ? 1 : 0,
      next_at: reschedule ? (grace === null ? now : StatusService.#pingDeadline(now, interval, grace)) : /** @type {MonitorRow} */ (existing).next_at,
      updated_at: now,
      alert_route: route,
    });
    if (m.expect_text !== null && m.method === 'HEAD') throw new StatusError('INVALID_ARGUMENT', 'expectText needs method GET: a HEAD response has no body');
    if (existing) this.store.update(m); else this.store.insert(m);
    this.#changed();
    return { monitor: this.get(id), created: !existing, pingToken: token };
  }

  /**
   * Validate a monitor's alert routing; null clears it (the global recipients again).
   * @param {{ emails?: string[], webhookUrl?: string|null, severity?: 'all'|'down_only' }|null} input @returns {string|null} JSON
   */
  #alertRoute(input) {
    if (input === null) return null;
    const emails = [...new Set((input.emails ?? []).map((e) => e.trim().toLowerCase()))];
    // atc-notify accepts at most 10 recipients per message.
    if (emails.length > 10) throw new StatusError('INVALID_ARGUMENT', 'alerts.emails may list at most 10 addresses');
    for (const e of emails) if (!StatusService.EMAIL.test(e)) throw new StatusError('INVALID_ARGUMENT', `alerts.emails entry "${e}" is not an e-mail address`);
    const webhookUrl = input.webhookUrl ?? null;
    if (webhookUrl !== null) {
      const problem = this.outbox.webhooks.problem(webhookUrl);
      if (problem) throw new StatusError('TARGET_NOT_ALLOWED', problem);
    }
    return JSON.stringify({ emails, webhookUrl, severity: input.severity ?? 'all' });
  }

  /** @param {string} token */
  static hashToken(token) {
    return createHash('sha256').update(token).digest('hex');
  }

  /**
   * A heartbeat arrived. The token is the credential; an unknown monitor and a wrong token answer the same.
   * A monitor with an open incident is checked at once, so it recovers on the ping and not at the next interval.
   * @param {string} id @param {string} token
   */
  async ping(id, token) {
    const m = this.store.monitor(id);
    const given = Buffer.from(StatusService.hashToken(token));
    const want = Buffer.from(m?.ping_hash ?? '0'.repeat(64));
    if (!m || m.kind !== 'heartbeat' || m.paused === 1 || given.length !== want.length || !timingSafeEqual(given, want)) throw new StatusError('MONITOR_NOT_FOUND', 'no such heartbeat monitor');
    this.store.ping(id, this.now());
    if (this.store.openOf(id)) await this.#run(this.get(id));
  }

  /** Whether MONITOR_SEEDS still lists the monitor; one it no longer lists can be deleted. @param {MonitorRow} m */
  seeded(m) {
    return m.origin === 'env' && this.config.seeds.some((s) => m.id === `${s.id}-health` || m.id === `${s.id}-ready`);
  }

  /** The first moment a ping expected since `from` counts as missed. @param {number} from @param {number} intervalSec @param {number} graceSec */
  static #pingDeadline(from, intervalSec, graceSec) {
    return from + (intervalSec + graceSec) * 1000 + 1;
  }

  /**
   * When to check a monitor again: one interval from now. A heartbeat is looked at sooner when its ping is
   * overdue sooner, or a loss would be seen up to an interval late (a day, for a nightly job).
   * @param {MonitorRow} m @param {number} now
   */
  static #nextCheck(m, now) {
    const next = now + m.interval_sec * 1000;
    if (m.kind !== 'heartbeat') return next;
    const deadline = StatusService.#pingDeadline(m.last_ping_at ?? m.created_at, m.interval_sec, m.grace_sec ?? 0);
    return deadline > now ? Math.min(next, deadline) : next;
  }

  /** @param {string} id */
  delete(id) {
    const m = this.get(id);
    if (this.seeded(m)) throw new StatusError('INVALID_STATE', 'this monitor comes from MONITOR_SEEDS and would come back on restart; pause it, or remove it there first');
    this.store.delete(id);
    this.#changed();
  }

  /** Check one monitor now, paused or not. @param {string} id */
  async checkNow(id) {
    const m = this.get(id);
    const result = await this.#run(m);
    return { result, monitor: this.get(id) };
  }

  /** Start the checks that are due, within MAX_CONCURRENT. Resolves when the started checks finish. */
  runDue() {
    if (this.stopping.signal.aborted) return Promise.resolve();
    const free = this.config.limits.maxConcurrent - this.inFlight.size;
    if (free <= 0) return Promise.resolve();
    const now = this.now();
    /** @type {Promise<unknown>[]} */
    const started = [];
    for (const m of this.store.due(now, free + this.inFlight.size)) {
      if (started.length >= free) break;
      if (this.inFlight.has(m.id) || !this.store.claim(m, StatusService.#nextCheck(m, now))) continue;
      started.push(this.#run(m).catch((err) => this.logger?.error({ err, monitor: m.id }, 'check failed to run')));
    }
    return Promise.all(started);
  }

  // ---- maintenance windows

  /**
   * Plan a window. Failures of the listed monitors (every monitor when none are listed) open no
   * incident and send no alert while it is active. With `recurrence` the next occurrence is created
   * when this one ends (see {@link rollMaintenance}).
   * @param {{ title: string, message?: string, monitors?: string[]|null, startsAt: string, endsAt: string, recurrence?: import('../types.js').Recurrence|null }} input @param {string} by
   */
  createMaintenance(input, by) {
    const starts = Date.parse(input.startsAt);
    const ends = Date.parse(input.endsAt);
    if (!Number.isFinite(starts) || !Number.isFinite(ends)) throw new StatusError('INVALID_ARGUMENT', 'startsAt and endsAt must be ISO date-times');
    if (ends <= this.now()) throw new StatusError('INVALID_ARGUMENT', 'the window has already ended');
    this.#checkWindow(starts, ends, input.recurrence ?? null);
    const monitors = this.#windowMonitors(input.monitors);
    const now = this.now();
    const id = Ids.create('mnt', now);
    this.store.maintInsert({ id, title: input.title, message: input.message ?? '', monitors, starts_at: starts, ends_at: ends, plan_starts_at: starts, plan_ends_at: ends, created_by: by, created_at: now, recurrence: input.recurrence ? JSON.stringify(input.recurrence) : null, series: id, occurrence: 1, updated_at: now });
    this.#changed();
    return /** @type {import('../types.js').MaintenanceRow} */ (this.store.maint(id));
  }

  /**
   * Change a window that has not ended. Omitted fields keep their value. An `endsAt` at or before now
   * on an active window ends it now (its history stays, unlike DELETE). A changed `recurrence` applies
   * to the occurrences created from this window on; `null` makes this the last one. Times changed
   * before the window starts move the series with it; those of an active window (ended early, extended)
   * are this occurrence's only.
   * @param {string} id
   * @param {{ title?: string, message?: string, monitors?: string[]|null, startsAt?: string, endsAt?: string, recurrence?: import('../types.js').Recurrence|null }} input
   */
  updateMaintenance(id, input) {
    const w = this.store.maint(id);
    if (!w) throw new StatusError('MAINTENANCE_NOT_FOUND', `no maintenance window "${id}"`);
    const now = this.now();
    if (w.ends_at <= now) throw new StatusError('INVALID_STATE', 'the window has ended; ended windows are history and cannot be changed');
    const active = w.starts_at <= now;
    const starts = input.startsAt === undefined ? w.starts_at : Date.parse(input.startsAt);
    let ends = input.endsAt === undefined ? w.ends_at : Date.parse(input.endsAt);
    if (!Number.isFinite(starts) || !Number.isFinite(ends)) throw new StatusError('INVALID_ARGUMENT', 'startsAt and endsAt must be ISO date-times');
    if (active && input.startsAt !== undefined && starts !== w.starts_at && starts > now) throw new StatusError('INVALID_ARGUMENT', 'an active window cannot be moved into the future; end it and plan another');
    if (ends <= now) {
      if (!active) throw new StatusError('INVALID_ARGUMENT', 'the window would end before it starts; delete it to cancel it');
      ends = now;
    }
    const recurrence = input.recurrence === undefined ? (w.recurrence ? /** @type {import('../types.js').Recurrence} */ (JSON.parse(w.recurrence)) : null) : input.recurrence;
    this.#checkWindow(starts, ends, recurrence);
    const monitors = input.monitors === undefined ? w.monitors : this.#windowMonitors(input.monitors);
    this.store.maintUpdate({ ...w, title: input.title ?? w.title, message: input.message ?? w.message, monitors, starts_at: starts, ends_at: ends, ...(active ? {} : { plan_starts_at: starts, plan_ends_at: ends }), recurrence: recurrence ? JSON.stringify(recurrence) : null, updated_at: now });
    this.#changed();
    return /** @type {import('../types.js').MaintenanceRow} */ (this.store.maint(id));
  }

  /** @param {number} starts @param {number} ends @param {import('../types.js').Recurrence|null} recurrence */
  #checkWindow(starts, ends, recurrence) {
    if (ends <= starts) throw new StatusError('INVALID_ARGUMENT', 'endsAt must be after startsAt');
    if (ends - starts > 30 * StatusService.DAY) throw new StatusError('INVALID_ARGUMENT', 'a window may last at most 30 days');
    const problem = recurrence ? MaintenanceCalendar.problem(recurrence, starts, ends) : null;
    if (problem) throw new StatusError('INVALID_ARGUMENT', problem);
  }

  /** @param {string[]|null|undefined} input @returns {string|null} */
  #windowMonitors(input) {
    const monitors = input?.length ? [...new Set(input)] : null;
    for (const id of monitors ?? []) this.get(id);
    return monitors ? JSON.stringify(monitors) : null;
  }

  /** Something on the public page changed. (The RSS feed is not reset: it is rendered at most once a minute.) */
  #changed() {
    this.pageCache = null;
  }

  /**
   * Create the next occurrence of every recurring window that has ended. Occurrences whose end has
   * already passed (the service was down) are skipped; a series ends at `count` or `until`.
   * @returns {number} windows created
   */
  rollMaintenance() {
    const now = this.now();
    let created = 0;
    for (const w of this.store.maintDue(now)) {
      const rec = /** @type {import('../types.js').Recurrence} */ (JSON.parse(/** @type {string} */ (w.recurrence)));
      const next = MaintenanceCalendar.next({ starts_at: w.plan_starts_at, ends_at: w.plan_ends_at, occurrence: Number(w.occurrence ?? 1) }, rec, now);
      const id = Ids.create('mnt', now);
      const row = next ? { id, title: w.title, message: w.message, monitors: w.monitors, starts_at: next.starts, ends_at: next.ends, plan_starts_at: next.starts, plan_ends_at: next.ends, created_by: w.created_by, created_at: now, recurrence: w.recurrence, series: w.series ?? w.id, occurrence: next.occurrence, updated_at: now } : null;
      if (this.store.maintRoll(w.id, row) && row) created++;
    }
    if (created) this.#changed();
    return created;
  }

  /** Cancel a window (and the series, if it repeats). @param {string} id */
  deleteMaintenance(id) {
    if (!this.store.maintDelete(id)) throw new StatusError('MAINTENANCE_NOT_FOUND', `no maintenance window "${id}"`);
    this.#changed();
  }

  /**
   * One page of windows. The cursor is the opaque `nextCursor` of the previous page (`400 INVALID_CURSOR` otherwise).
   * @param {{ state?: 'current'|'upcoming'|'past', limit?: number, cursor?: string }} q
   */
  listMaintenance(q = {}) {
    const limit = q.limit ?? 50;
    const after = q.cursor !== undefined ? PageCursor.atId(q.cursor, 'mnt') : undefined;
    const rows = this.store.maintPage({ state: q.state, now: this.now(), after, limit: limit + 1 });
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return { items: page, nextCursor: rows.length > limit && last ? Cursor.encode({ at: q.state === 'past' ? last.ends_at : last.starts_at, id: last.id }) : null };
  }

  /** The active window covering a monitor, if any. @param {string} monitor @param {number} at */
  maintenanceOf(monitor, at) {
    return this.store.maintCurrent(at).find((w) => w.starts_at <= at && (w.monitors === null || /** @type {string[]} */ (JSON.parse(w.monitors)).includes(monitor)));
  }

  // ---- incident updates

  /**
   * A written update on an incident. `resolved` on an open incident closes it.
   * @param {string} id @param {{ status: 'investigating'|'identified'|'monitoring'|'resolved', message: string }} input @param {string} by
   */
  updateIncident(id, input, by) {
    const incident = this.store.incident(id);
    if (!incident) throw new StatusError('INCIDENT_NOT_FOUND', `no incident "${id}"`);
    const now = this.now();
    const m = input.status === 'resolved' && incident.closed_at === null ? this.store.monitor(incident.monitor) : undefined;
    const announce = this.store.transaction(() => {
      this.store.addUpdate(id, now, input.status, input.message, by);
      if (!m || !this.store.closeIncident(id, now)) return null;
      // Resolved by hand: the failure streak starts over, so the next failed check does not reopen an incident at once.
      this.store.resetFailures(m.id);
      return this.#record('closed', id, m);
    });
    announce?.();
    this.#sendQueued();
    this.#changed();
    return { incident: /** @type {IncidentRow} */ (this.store.incident(id)), updates: this.store.updates(id) };
  }

  /**
   * Set or clear an incident's post-mortem: plain text (control characters dropped, line breaks
   * kept), escaped wherever it is shown; the public page shows it once the incident is resolved.
   * @param {string} id @param {string|null} text
   */
  setPostmortem(id, text) {
    if (!this.store.incident(id)) throw new StatusError('INCIDENT_NOT_FOUND', `no incident "${id}"`);
    const clean = text === null ? '' : text.replace(/\r\n?/g, '\n').replace(StatusService.CONTROL, '').trim();
    this.store.setPostmortem(id, clean || null, clean ? this.now() : null);
    this.#changed();
    return /** @type {IncidentRow} */ (this.store.incident(id));
  }

  // ---- status page subscribers (double opt-in)

  get subscriptionsEnabled() {
    return Boolean(this.notifier && this.config.page.publicUrl && this.config.page.maxSubscribers > 0);
  }

  /**
   * A sign-up from the status page: a confirmation mail goes out; nothing else is revealed (an
   * address already subscribed gets the same answer and no mail).
   * @param {string} email
   */
  async subscribe(email) {
    if (!this.subscriptionsEnabled || !this.notifier) throw new StatusError('SUBSCRIPTIONS_DISABLED', 'subscriptions need STATUS_PUBLIC_URL and atc-notify');
    const address = email.trim().toLowerCase();
    if (!/^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/.test(address)) throw new StatusError('INVALID_ARGUMENT', 'not an e-mail address');
    const existing = this.store.subscriberByEmail(address);
    const now = this.now();
    if (existing?.confirmed_at) return;
    // One confirmation mail per address per window: the form is public, so repeats must not flood the address.
    if (existing && now - Number(existing.token_at ?? existing.created_at) < StatusService.CONFIRM_RESEND_MS) return;
    // Only confirmed subscribers count toward the quota; unconfirmed sign-ups must not be able to fill it.
    if (!existing && this.store.subscriberCounts().confirmed >= this.config.page.maxSubscribers) throw new StatusError('LIMIT_EXCEEDED', 'the subscriber list is full');
    const token = randomBytes(24).toString('base64url');
    if (existing) this.store.subscriberToken(existing.id, StatusService.hashToken(token), now);
    else {
      const id = Ids.create('sub', now);
      // Nothing is stored for the unsubscribe and preferences links: their token is an HMAC of the id.
      this.store.subscriberInsert(id, address, StatusService.hashToken(token), now);
    }
    try {
      await this.notifier.subscriberConfirm(address, `${this.config.page.publicUrl}/status/subscribe/${token}`, this.config.page.title);
    } catch (err) {
      // atc-notify's per-recipient hourly limit: the address is being hammered; answer as if sent, send nothing more.
      if (/** @type {{ status?: number }} */ (err).status === 429) return;
      // No mail went out: the next try must not be taken for a repeat within CONFIRM_RESEND_MS.
      this.store.subscriberToken(/** @type {import('../types.js').SubscriberRow} */ (this.store.subscriberByEmail(address)).id, StatusService.hashToken(token), 0);
      throw err;
    }
  }

  /** @param {string} token */
  confirmSubscriber(token) {
    const s = this.store.subscriberByToken(StatusService.hashToken(token));
    if (!s) throw new StatusError('SUBSCRIBER_NOT_FOUND', 'this link is not valid');
    this.store.subscriberConfirm(s.id, this.now());
  }

  /**
   * The confirmed subscriber a mail link (HMAC token) names.
   * @param {string} token @returns {import('../types.js').SubscriberRow}
   */
  subscriberOf(token) {
    const id = this.links.parse(token);
    const s = id === null ? undefined : this.store.subscriber(id);
    if (!s?.confirmed_at) throw new StatusError('SUBSCRIBER_NOT_FOUND', 'this link is not valid');
    return s;
  }

  /** @param {string} token @returns {string} the subscriber's id */
  unsubscribe(token) {
    const s = this.subscriberOf(token);
    this.store.subscriberDelete(s.id);
    return s.id;
  }

  /** Public monitors a subscriber can choose from, by name. */
  publicMonitors() {
    return this.list().filter((m) => m.public === 1).map((m) => ({ id: m.id, name: m.name })).sort((a, b) => a.name.localeCompare(b.name));
  }

  /** What a subscriber hears about. @param {import('../types.js').SubscriberRow} s */
  static preferencesOf(s) {
    return { id: s.id, monitors: s.monitors ? /** @type {string[]} */ (JSON.parse(s.monitors)) : null, digest: s.digest ?? 'none' };
  }

  /**
   * Change what a subscriber hears about: `monitors` (public monitor ids; null = all) and `digest`
   * (`none` = a mail per incident; `daily`/`weekly` = one summary per period instead). Omitted fields
   * keep their value. A new digest choice starts its first period now.
   * @param {string} token @param {{ monitors?: string[]|null, digest?: 'none'|'daily'|'weekly' }} input
   */
  setPreferences(token, input) {
    const s = this.subscriberOf(token);
    const current = StatusService.preferencesOf(s);
    let monitors = current.monitors;
    if (input.monitors !== undefined) {
      const publicIds = new Set(this.publicMonitors().map((m) => m.id));
      monitors = input.monitors === null || input.monitors.length === 0 ? null : [...new Set(input.monitors)];
      for (const id of monitors ?? []) if (!publicIds.has(id)) throw new StatusError('INVALID_ARGUMENT', `"${id}" is not a monitor on this status page`);
    }
    const digest = input.digest ?? current.digest;
    if (!['none', 'daily', 'weekly'].includes(digest)) throw new StatusError('INVALID_ARGUMENT', 'digest is none, daily or weekly');
    this.store.subscriberPrefs(s.id, monitors, digest);
    if (digest !== current.digest) this.store.subscriberDigestAt(s.id, this.now());
    return StatusService.preferencesOf(/** @type {import('../types.js').SubscriberRow} */ (this.store.subscriber(s.id)));
  }

  /** @param {string} id */
  deleteSubscriber(id) {
    if (!this.store.subscriberDelete(id)) throw new StatusError('SUBSCRIBER_NOT_FOUND', `no subscriber "${id}"`);
  }

  /** Drop checks and closed incidents past their retention. */
  maintain() {
    const now = this.now();
    return {
      maintenance: this.store.maintPrune(now - this.config.limits.incidentRetentionDays * StatusService.DAY),
      subscribers: this.store.subscribersPrune(now - 12 * StatusService.CONFIRM_RESEND_MS),
      checks: this.store.pruneChecks(now - this.config.limits.checkRetentionDays * StatusService.DAY),
      incidents: this.store.pruneIncidents(now - this.config.limits.incidentRetentionDays * StatusService.DAY),
      deliveries: this.outbox.prune(),
      alerts: this.store.alertsPrune(now - this.config.limits.incidentRetentionDays * StatusService.DAY),
    };
  }

  /** Resolves when every running check has finished. */
  async idle() {
    await Promise.allSettled([...this.inFlight.values()]);
  }

  /**
   * `degraded`: the last check failed below the threshold, or it passed with a warning (a TLS
   * certificate that expires within its warning days).
   * @param {MonitorRow} m @returns {'up'|'down'|'degraded'|'unknown'|'paused'|'maintenance'}
   */
  stateOf(m) {
    if (m.paused === 1) return 'paused';
    if (this.maintenanceOf(m.id, this.now())) return 'maintenance';
    if (this.store.openOf(m.id)) return 'down';
    if (m.last_ok === null) return 'unknown';
    return m.last_ok === 1 && !m.warning ? 'up' : 'degraded';
  }

  /** Merged maintenance spans of a monitor within [from, to]. @param {string} id @param {number} from @param {number} to */
  maintenanceSpans(id, from, to) {
    const spans = this.store.maintOverlapping(from, to).filter((w) => w.monitors === null || /** @type {string[]} */ (JSON.parse(w.monitors)).includes(id)).map((w) => /** @type {[number, number]} */ ([w.starts_at, w.ends_at]));
    return MaintenanceCalendar.merge(spans, from, to);
  }

  /**
   * Uptime and mean latency over the last `days`, leaving out the time the monitor spent inside its
   * maintenance windows. Up to 7 days (and within CHECK_RETENTION_DAYS) it is the share of passing
   * checks; longer windows (30 d) are measured from incident durations, which are kept
   * INCIDENT_RETENTION_DAYS, so brief failures below the threshold do not count there.
   * @param {string} id @param {number} days
   */
  uptime(id, days) {
    const now = this.now();
    const since = now - days * StatusService.DAY;
    const skip = this.maintenanceSpans(id, since, now);
    const w = this.store.window(id, since, skip);
    if (days <= 7 && days <= this.config.limits.checkRetentionDays) return { checks: w.total, uptime: w.total ? Math.round((w.ok / w.total) * 100_000) / 1_000 : null, avgMs: w.avgMs, basis: 'checks' };
    const m = this.store.monitor(id);
    const start = Math.max(since, m?.created_at ?? since);
    const span = now - start - MaintenanceCalendar.covered(skip, start, now);
    let down = 0;
    for (const i of this.store.incidentsOverlapping(id, start)) {
      const from = Math.max(i.opened_at, start);
      const to = Math.min(i.closed_at ?? now, now);
      if (to > from) down += to - from - MaintenanceCalendar.covered(skip, from, to);
    }
    return { checks: w.total, uptime: span > 0 ? Math.round((1 - down / span) * 100_000) / 1_000 : null, avgMs: w.avgMs, basis: 'incidents' };
  }

  stats() {
    const ms = this.list();
    /** @type {Record<string, number>} */
    const by = { up: 0, down: 0, degraded: 0, unknown: 0, paused: 0, maintenance: 0 };
    for (const m of ms) by[this.stateOf(m)]++;
    return { monitors: ms.length, ...by, openIncidents: this.store.openAll().length, incidents24h: this.store.incidentsSince(this.now() - StatusService.DAY), openAlerts: this.store.alertCounts().open, criticalAlerts: this.store.alertCounts().critical, notify: this.notifier !== null };
  }

  /**
   * The public status page data: public monitors only, by name; no URLs, no error texts.
   * Cached for STATUS_PAGE_CACHE_SEC.
   */
  publicSummary() {
    const now = this.now();
    if (this.pageCache && now - this.pageCache.at < this.config.page.cacheSec * 1000) return this.pageCache.value;
    const ms = this.list().filter((m) => m.public === 1);
    const ids = ms.map((m) => m.id);
    const names = new Map(ms.map((m) => [m.id, m.name]));
    const monitors = ms.map((m) => {
      const state = this.stateOf(m);
      return { name: m.name, state, warning: state === 'degraded' && m.last_ok === 1 && m.warning ? 'tls_expiring' : null, uptime24h: this.uptime(m.id, 1).uptime, uptime7d: this.uptime(m.id, 7).uptime, latencyMs: m.last_ok === 1 ? m.last_latency_ms : null, checkedAt: m.last_check_at === null ? null : new Date(m.last_check_at).toISOString() };
    });
    const states = new Set(monitors.map((m) => m.state));
    const overall = states.has('down') ? 'outage' : states.has('degraded') ? 'degraded' : states.has('maintenance') ? 'maintenance' : 'operational';
    const incidents = this.store.incidents({ monitors: ids, limit: 20 }).map((i) => ({
      monitor: names.get(i.monitor) ?? i.monitor, openedAt: new Date(i.opened_at).toISOString(), closedAt: i.closed_at === null ? null : new Date(i.closed_at).toISOString(),
      durationSec: Math.round(((i.closed_at ?? now) - i.opened_at) / 1000),
      postmortem: i.closed_at === null ? null : i.postmortem ?? null,
      updates: this.store.updates(i.id).map((u) => ({ status: u.status, message: u.message, at: new Date(u.at).toISOString() })),
    }));
    const publicIds = new Set(ids);
    const maintenance = this.store.maintCurrent(now).filter((w) => w.starts_at <= now + 14 * StatusService.DAY && (w.monitors === null || /** @type {string[]} */ (JSON.parse(w.monitors)).some((x) => publicIds.has(x)))).map((w) => ({
      title: w.title, message: w.message, startsAt: new Date(w.starts_at).toISOString(), endsAt: new Date(w.ends_at).toISOString(), active: w.starts_at <= now,
      monitors: w.monitors === null ? null : /** @type {string[]} */ (JSON.parse(w.monitors)).filter((x) => publicIds.has(x)).map((x) => names.get(x) ?? x),
    }));
    const value = { title: this.config.page.title, overall, updatedAt: new Date(now).toISOString(), monitors, incidents, maintenance, subscribe: this.subscriptionsEnabled };
    this.pageCache = { at: now, value };
    return value;
  }

  /**
   * Entries of the public RSS feed, newest first: incidents of public monitors (their resolution and
   * post-mortem once closed) and maintenance windows touching them (not ended, or ended within 30 days).
   * Names only, as on the public page.
   * @returns {{ id: string, title: string, description: string, at: number }[]}
   */
  feedEntries() {
    const now = this.now();
    const ms = this.list().filter((m) => m.public === 1);
    const names = new Map(ms.map((m) => [m.id, m.name]));
    const utc = (/** @type {number} */ t) => `${new Date(t).toISOString().replace('T', ' ').slice(0, 16)} UTC`;
    const incidents = this.store.incidents({ monitors: [...names.keys()], limit: 20 }).map((i) => {
      const name = names.get(i.monitor) ?? i.monitor;
      const updates = this.store.updates(i.id);
      const latest = updates.at(-1);
      const parts = [`Down since ${utc(i.opened_at)}.`];
      if (i.closed_at !== null) parts.push(`Resolved at ${utc(i.closed_at)}.`);
      if (latest) parts.push(`${latest.status}: ${latest.message}`);
      if (i.closed_at !== null && i.postmortem) parts.push(`Post-mortem: ${i.postmortem.slice(0, 4_000)}`);
      return { id: i.id, title: `${i.closed_at === null ? 'Ongoing' : 'Resolved'}: ${name}`, description: parts.join('\n\n'), at: Math.max(i.closed_at ?? i.opened_at, latest?.at ?? 0, i.postmortem_at ?? 0) };
    });
    const maintenance = this.store.maintPage({ now, limit: 50 })
      .filter((w) => w.ends_at > now - 30 * StatusService.DAY && (w.monitors === null || /** @type {string[]} */ (JSON.parse(w.monitors)).some((x) => names.has(x))))
      .slice(0, 20)
      .map((w) => {
        const affected = w.monitors === null ? 'all services' : /** @type {string[]} */ (JSON.parse(w.monitors)).filter((x) => names.has(x)).map((x) => names.get(x)).join(', ');
        return { id: w.id, title: `Maintenance: ${w.title}`, description: `${utc(w.starts_at)} to ${utc(w.ends_at)}, ${affected}.${w.message ? `\n\n${w.message}` : ''}`, at: Number(w.updated_at ?? w.created_at) };
      });
    return [...incidents, ...maintenance].sort((a, b) => b.at - a.at).slice(0, 40);
  }

  /** @param {MonitorRow} m @returns {Promise<CheckResult>} */
  #run(m) {
    const running = this.inFlight.get(m.id);
    if (running) return /** @type {Promise<CheckResult>} */ (running);
    const p = (async () => {
      try {
        const result = await this.checker.check(m);
        this.#apply(m.id, result);
        return result;
      } finally {
        this.inFlight.delete(m.id);
      }
    })();
    this.inFlight.set(m.id, p);
    return p;
  }

  /** @param {string} id @param {CheckResult} r */
  #apply(id, r) {
    const m = this.store.monitor(id);
    if (!m) return; // deleted while the check ran
    const at = this.now();
    const failures = r.ok ? 0 : m.consecutive_failures + 1;
    const before = this.#shown(m);
    // The check, the incident and the mails about it are one step: a crash leaves all of them or none.
    const announce = this.store.transaction(() => {
      /** @type {(() => void)[]} */
      const out = [];
      this.store.record(id, at, r, failures);
      const open = this.store.openOf(id);
      if (r.ok && open) {
        if (this.store.closeIncident(open.id, at)) out.push(this.#record('closed', open.id, m));
      } else if (!r.ok && open) {
        this.store.failIncident(open.id, String(r.error));
      } else if (!r.ok && failures >= m.fail_threshold && !this.maintenanceOf(id, at)) {
        const incidentId = Ids.create('inc', at);
        this.store.openIncident(incidentId, id, at, String(r.error), failures);
        out.push(this.#record('opened', incidentId, m));
      }
      if (r.ok && r.warning && r.certFingerprint && r.certFingerprint !== m.tls_alerted) out.push(this.#tlsExpiring(m, r));
      return out;
    });
    for (const f of announce) f();
    // The page is cached for STATUS_PAGE_CACHE_SEC; only a change visitors should see at once ends that early.
    if (m.public === 1 && this.#shown(this.get(id)) !== before) this.#changed();
    this.#sendQueued();
  }

  /** What the public page says about a monitor, apart from its figures. @param {MonitorRow} m */
  #shown(m) {
    return `${this.stateOf(m)}|${this.store.openOf(m.id)?.id ?? ''}`;
  }

  /** Start on the mails and webhooks that were just committed. */
  #sendQueued() {
    this.outbox.kick();
    this.mailer?.kick();
  }

  /**
   * The first check that sees a certificate expiring within its warning days raises one
   * `tls_expiring` alert for that certificate (by fingerprint); a renewed certificate starts over.
   * Runs inside the check's transaction.
   * @param {MonitorRow} m @param {CheckResult} r @returns {() => void} what to do once it is committed
   */
  #tlsExpiring(m, r) {
    this.store.tlsAlerted(m.id, /** @type {string} */ (r.certFingerprint));
    const certificate = { expiresAt: r.certExpiresAt ?? null, warning: /** @type {string} */ (r.warning) };
    const expiresAt = certificate.expiresAt === null ? null : new Date(certificate.expiresAt).toISOString();
    const { id } = this.alerts.raise({ type: 'tls_expiring', data: { id: m.id, name: m.name, warning: r.warning, expiresAt }, source: 'atc-status' }, { notify: false });
    this.outbox.queueCertificate(/** @type {import('../types.js').AlertRow} */ (this.store.alert(id)), m, certificate);
    return () => {
      this.logger?.warn({ monitor: m.id, warning: r.warning }, 'tls certificate expires soon');
      this.publisher.publish('monitor.tls_expiring', { monitor: m.id, name: m.name, expiresAt });
    };
  }

  /**
   * Queue the mails and webhooks about an incident, inside the transaction that opens or closes it.
   * Subscribers of the public page hear about public monitors only.
   * @param {'opened'|'closed'} event @param {string} incidentId @param {MonitorRow} m @returns {() => void} what to do once it is committed
   */
  #record(event, incidentId, m) {
    const incident = /** @type {IncidentRow} */ (this.store.incident(incidentId));
    this.outbox.queueIncident(event, incident, m);
    if (m.public === 1 && this.subscriptionsEnabled) this.mailer?.enqueueIncident(event, incident, m);
    return () => {
      this.logger?.[event === 'opened' ? 'warn' : 'info']({ monitor: m.id, incident: incident.id }, `incident ${event}`);
      this.publisher.publish(`incident.${event}`, { id: incident.id, monitor: m.id, name: m.name, cause: incident.cause, failures: Number(incident.failures) });
    };
  }
}
