import { DeliveryQueue } from './delivery-queue.js';
import { DigestWorker } from './digest-worker.js';

/** @typedef {import('../types.js').SubscriberMailRow} SubscriberMailRow */

/**
 * The subscriber mail queue, apart from the checks: an incident queues one row per subscriber who
 * wants it (one INSERT … SELECT), the digest worker queues one row per digest, and up to
 * CONCURRENCY workers send them through atc-notify (see {@link DeliveryQueue}). A failed send is
 * retried with backoff up to MAX_ATTEMPTS; a 4xx other than 429 (a bad address) is not retried. Links are built
 * when a mail is sent (HMAC-derived; no token is stored, in the queue or anywhere else).
 * Each mail in flight is bounded by NOTIFY_TIMEOUT_MS.
 * @extends {DeliveryQueue<SubscriberMailRow>}
 */
export class SubscriberMailer extends DeliveryQueue {
  static MAX_ATTEMPTS = 5;
  static BACKOFF_MS = Object.freeze([60_000, 300_000, 900_000, 3_600_000]);

  /**
   * @param {object} deps
   * @param {import('../store/status-store.js').StatusStore} deps.store
   * @param {import('../net/notifier.js').Notifier|null} deps.notifier
   * @param {import('./subscriber-links.js').SubscriberLinks} deps.links
   * @param {import('../config.js').Config} deps.config
   * @param {() => number} [deps.now]
   * @param {import('../types.js').Logger} [deps.logger]
   */
  constructor({ store, notifier, links, config, now, logger }) {
    super({ name: 'subscriber mail', now, logger });
    this.store = store;
    this.notifier = notifier;
    this.links = links;
    this.config = config;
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
   * @returns {number} mails queued; the caller kicks the queue once they are committed
   */
  enqueueIncident(event, incident, m) {
    const payload = JSON.stringify({ event, incident: { id: incident.id, opened_at: incident.opened_at, closed_at: incident.closed_at }, monitor: { id: m.id, name: m.name } });
    return this.store.mailEnqueueIncident(incident.id, `atc-status:${incident.id}:${event}`, m.id, payload, this.now());
  }

  /** @param {string} subscriber @param {'daily'|'weekly'} period @param {number} from @param {number} to */
  enqueueDigest(subscriber, period, from, to) {
    return this.store.mailEnqueue(subscriber, 'digest', JSON.stringify({ period, from, to }), `atc-status:digest:${period}:${to}:${subscriber}`, this.now());
  }

  get enabled() { return this.notifier !== null; }

  /** @param {number} now @returns {SubscriberMailRow|undefined} */
  claim(now) { return this.store.mailClaim(now, now + (this.config.notify?.timeoutMs ?? 10_000) + DeliveryQueue.LEASE_MARGIN_MS); }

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

  /** @param {SubscriberMailRow} row */
  async deliver(row) {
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
