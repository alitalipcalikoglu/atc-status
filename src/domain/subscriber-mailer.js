import { DigestWorker } from './digest-worker.js';

/** @typedef {import('../types.js').SubscriberMailRow} SubscriberMailRow */

/**
 * The subscriber mail queue, apart from the checks: an incident queues one row per subscriber who
 * wants it (one INSERT … SELECT), the digest worker queues one row per digest, and up to
 * CONCURRENCY workers send them through atc-notify. Rows live in SQLite, so a restart loses
 * nothing: a claimed row is leased and sent again after the lease if the process died meanwhile
 * (atc-notify's Idempotency-Key keeps that from mailing twice). A failed send is retried with
 * backoff up to MAX_ATTEMPTS; a 4xx other than 429 (a bad address) is not retried. Links are built
 * when a mail is sent (HMAC-derived; no token is stored, in the queue or anywhere else).
 * At shutdown `stop()` claims nothing more and `idle()` waits for the mails in flight, each bounded
 * by NOTIFY_TIMEOUT_MS.
 */
export class SubscriberMailer {
  static CONCURRENCY = 4;
  static MAX_ATTEMPTS = 5;
  static BACKOFF_MS = Object.freeze([60_000, 300_000, 900_000, 3_600_000]);
  static POLL_MS = 5_000;
  /** Extra lease time beyond NOTIFY_TIMEOUT_MS before a claimed row counts as abandoned. */
  static LEASE_MARGIN_MS = 60_000;

  /**
   * @param {object} deps
   * @param {import('../store/status-store.js').StatusStore} deps.store
   * @param {import('../net/notifier.js').Notifier|null} deps.notifier
   * @param {import('./subscriber-links.js').SubscriberLinks} deps.links
   * @param {import('../config.js').Config} deps.config
   * @param {() => number} [deps.now]
   * @param {import('../types.js').Logger} [deps.logger]
   */
  constructor({ store, notifier, links, config, now = Date.now, logger }) {
    this.store = store;
    this.notifier = notifier;
    this.links = links;
    this.config = config;
    this.now = now;
    this.logger = logger;
    this.stopped = false;
    /** @type {Set<Promise<void>>} */
    this.workers = new Set();
    /** @type {NodeJS.Timeout|null} */
    this.timer = null;
    this.stats = { sent: 0, retried: 0, failed: 0 };
  }

  /** Mail links of a subscriber. @param {string} id */
  linksOf(id) {
    const base = this.config.page.publicUrl ?? '';
    const token = this.links.token(id);
    return { unsubscribe: `${base}/status/unsubscribe/${token}`, preferences: `${base}/status/preferences/${token}` };
  }

  /**
   * @param {'opened'|'closed'} event @param {import('../types.js').IncidentRow} incident @param {import('../types.js').MonitorRow} m
   * @returns {number} mails queued
   */
  enqueueIncident(event, incident, m) {
    const payload = JSON.stringify({ event, incident: { id: incident.id, opened_at: incident.opened_at, closed_at: incident.closed_at }, monitor: { id: m.id, name: m.name } });
    const n = this.store.mailEnqueueIncident(`atc-status:${incident.id}:${event}`, m.id, payload, this.now());
    if (n) this.kick();
    return n;
  }

  /** @param {string} subscriber @param {'daily'|'weekly'} period @param {number} from @param {number} to */
  enqueueDigest(subscriber, period, from, to) {
    return this.store.mailEnqueue(subscriber, 'digest', JSON.stringify({ period, from, to }), `atc-status:digest:${period}:${to}:${subscriber}`, this.now());
  }

  start() {
    this.timer = setInterval(() => this.kick(), SubscriberMailer.POLL_MS);
    this.timer.unref();
    this.kick();
  }

  /** Claim nothing more. */
  stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Resolves when the mails in flight have finished. */
  async idle() {
    while (this.workers.size) await Promise.allSettled([...this.workers]);
  }

  /** Start workers up to CONCURRENCY; each sends due rows until none is left. */
  kick() {
    if (!this.notifier) return;
    while (!this.stopped && this.workers.size < SubscriberMailer.CONCURRENCY) {
      /** @type {Promise<void>} */
      const w = this.#work().catch((err) => this.logger?.error({ err }, 'subscriber mail worker failed')).finally(() => this.workers.delete(w));
      this.workers.add(w);
    }
  }

  /** Prometheus lines. @returns {string[]} */
  metricLines() {
    return [
      '# HELP status_subscriber_mail_pending Subscriber mails waiting to be sent (or being sent).',
      '# TYPE status_subscriber_mail_pending gauge',
      `status_subscriber_mail_pending ${this.store.mailPending()}`,
      '# HELP status_subscriber_mail_total Subscriber mails by outcome since start (failed = gave up).',
      '# TYPE status_subscriber_mail_total counter',
      `status_subscriber_mail_total{result="sent"} ${this.stats.sent}`,
      `status_subscriber_mail_total{result="retried"} ${this.stats.retried}`,
      `status_subscriber_mail_total{result="failed"} ${this.stats.failed}`,
    ];
  }

  async #work() {
    const timeout = this.config.notify?.timeoutMs ?? 10_000;
    for (;;) {
      if (this.stopped) return;
      const now = this.now();
      const row = this.store.mailClaim(now, now + timeout + SubscriberMailer.LEASE_MARGIN_MS);
      if (!row) return;
      await this.#send(row);
    }
  }

  /** @param {SubscriberMailRow} row */
  async #send(row) {
    const s = this.store.subscriber(row.subscriber);
    if (!s?.confirmed_at || !this.config.page.publicUrl) { this.store.mailDone(row.seq); return; }
    const notifier = /** @type {import('../net/notifier.js').Notifier} */ (this.notifier);
    const title = this.config.page.title;
    try {
      const p = JSON.parse(row.payload);
      if (row.kind === 'incident') {
        await notifier.subscriberIncident(p.event, p.incident, p.monitor, s.email, this.linksOf(s.id), title, row.idem_key);
      } else {
        const content = DigestWorker.content(this.store, s, p.from, p.to, p.to + DigestWorker.PERIOD_MS[/** @type {'daily'|'weekly'} */ (p.period)]);
        await notifier.subscriberDigest(s.email, p.period, content, this.linksOf(s.id), title, row.idem_key);
      }
      this.store.mailDone(row.seq);
      this.stats.sent++;
    } catch (err) {
      const status = /** @type {{ status?: number }} */ (err).status;
      const final = row.attempts >= SubscriberMailer.MAX_ATTEMPTS || (typeof status === 'number' && status >= 400 && status < 500 && status !== 429);
      this.logger?.warn({ subscriber: s.id, attempt: row.attempts, final, error: err instanceof Error ? err.message : String(err) }, 'subscriber mail failed');
      if (final) { this.store.mailDone(row.seq); this.stats.failed++; return; }
      this.store.mailRetry(row.seq, this.now() + SubscriberMailer.BACKOFF_MS[Math.min(row.attempts, SubscriberMailer.BACKOFF_MS.length) - 1]);
      this.stats.retried++;
    }
  }
}
