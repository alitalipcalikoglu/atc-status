import { MonitorAlerts } from '../net/monitor-alerts.js';
import { DeliveryQueue } from './delivery-queue.js';

/** @typedef {import('../types.js').MonitorRow} MonitorRow */
/** @typedef {import('../types.js').IncidentRow} IncidentRow */
/** @typedef {import('../types.js').AlertRow} AlertRow */
/** @typedef {import('../types.js').AlertDeliveryRow} AlertDeliveryRow */

/**
 * Operator alerts on their way out: e-mails through atc-notify and the monitors' webhooks. A row is
 * queued in the transaction that opens or closes the incident (or raises the alert), so neither a
 * crash nor an outage of atc-notify loses it, and once per incident and event (`idem_key` is unique).
 *
 * By the monitor's routing: e-mail to its own recipients (ALERT_EMAILS when it lists none), a signed
 * POST to its webhook when it has one, and only the "down" alert with `severity: 'down_only'`.
 *
 * A failed delivery is retried after 30 s, 1, 5 and then every 15 minutes, for MAX_AGE_MS; an answer
 * that a repeat cannot change ends it at once. At most MAX_PENDING rows wait. The alerts of one
 * incident leave in order. An incident that ends while its "down" mail is still waiting sends the
 * recovery mail alone, which says how long it was down: a flapping target must not leave a pile of
 * mails for the moment atc-notify is back.
 * @extends {DeliveryQueue<AlertDeliveryRow>}
 */
export class AlertOutbox extends DeliveryQueue {
  static BACKOFF_MS = Object.freeze([30_000, 60_000, 300_000, 900_000]);
  static MAX_AGE_MS = 72 * 3_600_000;
  static MAX_PENDING = 1_000;
  /** Answers a repeat of the same request gets again. */
  static FINAL = new Set([400, 410, 413, 422]);

  /**
   * @param {object} deps
   * @param {import('../store/status-store.js').StatusStore} deps.store
   * @param {import('../net/notifier.js').Notifier|null} deps.notifier
   * @param {MonitorAlerts} deps.webhooks
   * @param {import('../config.js').Config} deps.config
   * @param {() => number} [deps.now]
   * @param {import('../types.js').Logger} [deps.logger]
   */
  constructor({ store, notifier, webhooks, config, now, logger }) {
    super({ name: 'alert delivery', now, logger });
    this.store = store;
    this.notifier = notifier;
    this.webhooks = webhooks;
    this.leaseMs = Math.max(config.notify?.timeoutMs ?? 0, config.alertWebhook?.timeoutMs ?? 0) + DeliveryQueue.LEASE_MARGIN_MS;
    /** Rows this process is sending. @type {Set<number>} */
    this.sending = new Set();
    this.stats = { sent: 0, retried: 0, failed: 0, dropped: 0 };
  }

  get enabled() { return this.notifier !== null || this.webhooks.webhook !== null; }

  /** @param {number} now @returns {AlertDeliveryRow|undefined} */
  claim(now) { return this.store.deliveryClaim(now, now + this.leaseMs); }

  /**
   * Queue the alerts of one incident event; the caller commits, then kicks.
   * @param {'opened'|'closed'} event @param {IncidentRow} incident @param {MonitorRow} m
   */
  queueIncident(event, incident, m) {
    const route = MonitorAlerts.routeOf(m);
    if (route?.severity === 'down_only' && event !== 'opened') return;
    if (this.notifier) {
      if (event === 'closed') this.store.deliverySupersede(incident.id, 'email', 'opened', [...this.sending]);
      this.#add('email', incident.id, event, { to: route?.emails.length ? route.emails : null, incident, monitor: { id: m.id, name: m.name } });
    }
    this.#addWebhook(route, incident.id, event, m, { incident });
  }

  /** Queue the certificate alert of a monitor, by its routing. @param {AlertRow} alert @param {MonitorRow} m @param {{ expiresAt: number|null, warning: string }} certificate */
  queueCertificate(alert, m, certificate) {
    const route = MonitorAlerts.routeOf(m);
    if (route?.severity === 'down_only') return;
    if (this.notifier) this.#add('email', alert.id, 'tls_expiring', { to: route?.emails.length ? route.emails : null, alert }, alert.count);
    this.#addWebhook(route, alert.id, 'tls_expiring', m, { certificate }, alert.count);
  }

  /** Queue the mail of a platform alert, to ALERT_EMAILS. @param {AlertRow} alert */
  queueAlert(alert) {
    if (this.notifier) this.#add('email', alert.id, 'alert', { to: null, alert });
  }

  /**
   * @param {import('../types.js').AlertRoute|null} route @param {string} subject @param {'opened'|'closed'|'tls_expiring'} event @param {MonitorRow} m
   * @param {{ incident?: IncidentRow, certificate?: { expiresAt: number|null, warning: string } }} about @param {number} [n]
   */
  #addWebhook(route, subject, event, m, about, n) {
    if (route?.webhookUrl && this.webhooks.webhook) this.#add('webhook', subject, event, { url: route.webhookUrl, body: this.webhooks.body(event, m, about), key: `atc-status:${m.id}:${event}:${about.certificate ? about.certificate.expiresAt ?? '' : subject}` }, n);
  }

  /**
   * @param {'email'|'webhook'} channel @param {string} subject @param {AlertDeliveryRow['event']} event @param {object} payload
   * @param {number} [n]  Which occurrence of an alert that is still open: another certificate is another mail.
   */
  #add(channel, subject, event, payload, n = 1) {
    if (this.store.deliveryPending() >= AlertOutbox.MAX_PENDING) {
      this.stats.dropped++;
      this.#note({ channel, subject, event }, `not queued, ${AlertOutbox.MAX_PENDING} alerts are waiting already`);
      this.logger?.error({ subject, channel }, 'alert not queued: too many are waiting');
      return;
    }
    this.store.deliveryAdd({ channel, subject, event, payload: JSON.stringify(payload), key: `${subject}:${event}:${channel}:${n}`, at: this.now() });
  }

  /** Record on the incident or alert what went wrong. @param {Pick<AlertDeliveryRow, 'channel'|'subject'|'event'>} row @param {string} problem */
  #note({ channel, subject, event }, problem) {
    const text = `${channel}: ${problem}`;
    if (event === 'opened' || event === 'closed') this.store.setNotifyError(subject, `${event}: ${text}`);
    else this.store.alertNotifyError(subject, text);
  }

  /** Forget a failure of the channel that works again. @param {AlertDeliveryRow} row */
  #clear({ channel, subject, event }) {
    const incident = event === 'opened' || event === 'closed';
    const noted = (incident ? this.store.incident(subject) : this.store.alert(subject))?.notify_error;
    if (!noted || !new RegExp(`^(?:(?:opened|closed): )?${channel}: `).test(noted)) return;
    if (incident) this.store.setNotifyError(subject, null); else this.store.alertNotifyError(subject, null);
  }

  /** @param {AlertDeliveryRow} row */
  async #send(row) {
    const p = JSON.parse(row.payload);
    if (row.channel === 'webhook') return this.webhooks.post(p.url, p.body, p.key);
    if (!this.notifier) throw new Error('atc-notify is not configured');
    const to = p.to ?? undefined;
    if (row.event === 'opened' || row.event === 'closed') return this.notifier.incident(row.event, p.incident, p.monitor, to);
    return this.notifier.alert(p.alert, to);
  }

  /** @param {AlertDeliveryRow} row */
  async deliver(row) {
    this.sending.add(row.seq);
    try {
      await this.#send(row);
      this.store.deliveryDone(row.seq);
      this.#clear(row);
      this.stats.sent++;
    } catch (err) {
      const { status, code, message } = /** @type {{ status?: number, code?: string, message?: string }} */ (err);
      // An earlier attempt that seemed to fail was accepted, and ALERT_EMAILS has changed since.
      if (code === 'IDEMPOTENCY_MISMATCH') { this.store.deliveryDone(row.seq); this.#clear(row); this.stats.sent++; return; }
      const problem = message ?? String(err);
      const final = AlertOutbox.FINAL.has(Number(status)) || this.now() - row.created_at >= AlertOutbox.MAX_AGE_MS;
      if (final) this.store.deliveryDone(row.seq);
      else this.store.deliveryRetry(row.seq, this.now() + AlertOutbox.BACKOFF_MS[Math.min(row.attempts, AlertOutbox.BACKOFF_MS.length) - 1]);
      this.stats[final ? 'failed' : 'retried']++;
      this.#note(row, final ? `${problem} (given up after ${row.attempts} attempts)` : problem);
      this.logger?.[final ? 'error' : 'warn']({ subject: row.subject, event: row.event, channel: row.channel, attempt: row.attempts, error: problem }, final ? 'alert given up' : 'alert delivery failed');
    } finally {
      this.sending.delete(row.seq);
    }
  }

  /** Drop rows nothing sends any more (alerting was switched off). @returns {number} */
  prune() { return this.store.deliveryPrune(this.now() - 2 * AlertOutbox.MAX_AGE_MS); }

  /** Prometheus lines. @returns {string[]} */
  metricLines() {
    return [
      '# HELP status_alert_delivery_pending Operator alerts (e-mails and webhooks) waiting to be sent, or being sent.',
      '# TYPE status_alert_delivery_pending gauge',
      `status_alert_delivery_pending ${this.store.deliveryPending()}`,
      '# HELP status_alert_delivery_total Operator alerts by outcome since start (retried = failed attempts, failed = given up, dropped = the queue was full).',
      '# TYPE status_alert_delivery_total counter',
      ...Object.entries(this.stats).map(([result, n]) => `status_alert_delivery_total{result="${result}"} ${n}`),
    ];
  }
}
