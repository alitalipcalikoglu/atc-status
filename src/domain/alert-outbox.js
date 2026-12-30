import { createHash } from 'node:crypto';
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
 * Who gets it is decided when it is sent, by the monitor's routing at that moment: e-mail to its own
 * recipients (ALERT_EMAILS when it lists none), a signed POST to its webhook when it has one, only the
 * "down" alert with `severity: 'down_only'`, nothing for a deleted monitor. That an incident is over goes
 * to those of them who took its "down" alert (`incidents.told`): someone added since never heard of it.
 *
 * A failed delivery is retried after 30 s, 1, 5 and then every 15 minutes, for MAX_AGE_MS; an answer
 * that a repeat cannot change ends it at once, a webhook receiver that answers any other 4xx for
 * REFUSED_MS is given up. The alerts of one incident leave in order. When an incident ends while its
 * "down" alert still waits, that one is dropped and the recovery alone goes out, to everybody on the
 * route: it is the only news of the outage, and it says how long it lasted.
 *
 * Bounds count per channel, so waiting webhooks never cost a mail: MAX_PER_SOURCE rows for one monitor
 * (or one kind of platform alert), MAX_PENDING in all. The oldest row of the noisiest source makes room.
 * @extends {DeliveryQueue<AlertDeliveryRow>}
 */
export class AlertOutbox extends DeliveryQueue {
  static BACKOFF_MS = Object.freeze([30_000, 60_000, 300_000, 900_000]);
  static MAX_AGE_MS = 72 * 3_600_000;
  static MAX_PER_SOURCE = 50;
  static MAX_PENDING = 1_000;
  /** Answers a repeat of the same request gets again. */
  static FINAL = new Set([400, 410, 413, 422]);
  /** 4xx answers that say "later", not "no". */
  static LATER = new Set([408, 425, 429]);
  /** How long a webhook receiver may answer 4xx: time to fix a path or a token, no more. atc-notify is the operator's own and has MAX_AGE_MS. */
  static REFUSED_MS = 3_600_000;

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
    /** Rows this process is sending, with their channel. @type {Map<number, 'email'|'webhook'>} */
    this.sending = new Map();
    this.stats = { sent: 0, retried: 0, failed: 0, dropped: 0, obsolete: 0 };
  }

  get enabled() { return this.notifier !== null || this.webhooks.webhook !== null; }

  /** The next due row, mails first; slow webhook receivers never take the last worker. @param {number} now @returns {AlertDeliveryRow|undefined} */
  claim(now) {
    const webhooks = [...this.sending.values()].filter((c) => c === 'webhook').length;
    return this.store.deliveryClaim(now, now + this.leaseMs, webhooks < DeliveryQueue.CONCURRENCY - 1);
  }

  /**
   * Queue the alerts of one incident event; the caller commits, then kicks.
   * @param {'opened'|'closed'} event @param {IncidentRow} incident @param {MonitorRow} m
   */
  queueIncident(event, incident, m) {
    const route = MonitorAlerts.routeOf(m);
    if (route?.severity === 'down_only' && event !== 'opened') return;
    const about = { monitor: { id: m.id, name: m.name } };
    if (this.notifier) this.#add('email', incident.id, event, `monitor:${m.id}`, { ...about, incident });
    if (route?.webhookUrl && this.webhooks.webhook) this.#add('webhook', incident.id, event, `monitor:${m.id}`, { ...about, body: this.webhooks.body(event, m, { incident }), key: `atc-status:${m.id}:${event}:${incident.id}` });
  }

  /** Queue the certificate alert of a monitor. @param {AlertRow} alert @param {MonitorRow} m @param {{ expiresAt: number|null, warning: string }} certificate */
  queueCertificate(alert, m, certificate) {
    const route = MonitorAlerts.routeOf(m);
    if (route?.severity === 'down_only') return;
    const about = { monitor: { id: m.id, name: m.name } };
    if (this.notifier) this.#add('email', alert.id, 'tls_expiring', `monitor:${m.id}`, { ...about, alert }, alert.count);
    if (route?.webhookUrl && this.webhooks.webhook) this.#add('webhook', alert.id, 'tls_expiring', `monitor:${m.id}`, { ...about, body: this.webhooks.body('tls_expiring', m, { certificate }), key: `atc-status:${m.id}:tls_expiring:${certificate.expiresAt ?? ''}` }, alert.count);
  }

  /** Queue the mail of a platform alert, to ALERT_EMAILS. @param {AlertRow} alert */
  queueAlert(alert) {
    if (this.notifier) this.#add('email', alert.id, 'alert', `alert:${alert.type}`, { alert });
  }

  /**
   * @param {'email'|'webhook'} channel @param {string} subject @param {AlertDeliveryRow['event']} event @param {string} source @param {object} payload
   * @param {number} [n]  Which occurrence of an alert that is still open: another certificate is another mail.
   */
  #add(channel, subject, event, source, payload, n = 1) {
    const sending = [...this.sending.keys()];
    if (event === 'closed') this.store.deliverySupersede(subject, channel, 'opened', sending);
    if (this.store.deliveryPending(channel, source) >= AlertOutbox.MAX_PER_SOURCE) this.#makeRoom(channel, source, sending);
    else if (this.store.deliveryPending(channel) >= AlertOutbox.MAX_PENDING) this.#makeRoom(channel, String(this.store.deliveryNoisiest(channel)), sending);
    this.store.deliveryAdd({ channel, subject, event, payload: JSON.stringify(payload), source, key: `${subject}:${event}:${channel}:${n}`, at: this.now() });
  }

  /** @param {'email'|'webhook'} channel @param {string} source @param {number[]} sending */
  #makeRoom(channel, source, sending) {
    const gone = this.store.deliveryDropOldest(channel, source, sending);
    if (!gone) return;
    this.stats.dropped++;
    this.#note(gone, 'not sent, too many newer alerts are waiting');
    this.logger?.error({ source, channel, subject: gone.subject, event: gone.event }, 'waiting alert dropped to make room');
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

  /** A receiver as it is remembered on the incident. @param {string} receiver */
  static digest(receiver) { return createHash('sha256').update(receiver).digest('hex').slice(0, 16); }

  /**
   * Who is to get a row now: the current route of its monitor, for a recovery only those who took the
   * "down" alert, if anybody did. Empty = nobody any more.
   * @param {AlertDeliveryRow} row @param {string|undefined} monitor @returns {string[]}
   */
  #receivers(row, monitor) {
    if (monitor === undefined) return this.notifier?.target.to ?? [];
    const m = this.store.monitor(monitor);
    if (!m) return [];
    const route = MonitorAlerts.routeOf(m);
    if (route?.severity === 'down_only' && row.event !== 'opened') return [];
    const now = row.channel === 'webhook' ? (route?.webhookUrl ? [route.webhookUrl] : []) : route?.emails.length ? route.emails : this.notifier?.target.to ?? [];
    if (row.event !== 'closed') return now;
    const told = this.#told(row.subject)[row.channel];
    return told ? now.filter((r) => told.includes(AlertOutbox.digest(r))) : now;
  }

  /** @param {string} incident @returns {{ email?: string[], webhook?: string[] }} */
  #told(incident) { return JSON.parse(this.store.incident(incident)?.told ?? '{}'); }

  /** @param {AlertDeliveryRow} row */
  async deliver(row) {
    const p = JSON.parse(row.payload);
    const to = this.#receivers(row, p.monitor?.id);
    if (!to.length) {
      this.store.deliveryDone(row.seq);
      this.#clear(row);
      this.stats.obsolete++;
      return;
    }
    this.sending.set(row.seq, row.channel);
    try {
      if (row.channel === 'webhook') await this.webhooks.post(to[0], p.body, p.key);
      else if (!this.notifier) throw new Error('atc-notify is not configured');
      else if (row.event === 'opened' || row.event === 'closed') await this.notifier.incident(row.event, p.incident, p.monitor, to);
      else await this.notifier.alert(p.alert, to);
      this.#sent(row, to);
    } catch (err) {
      // An earlier attempt that seemed to fail was accepted, with a mail worded by another version or ALERT_APP_NAME.
      if (/** @type {{ code?: string }} */ (err).code === 'IDEMPOTENCY_MISMATCH') this.#sent(row, to);
      else this.#failed(row, /** @type {{ status?: number, message?: string }} */ (err));
    } finally {
      this.sending.delete(row.seq);
    }
  }

  /** @param {AlertDeliveryRow} row @param {string[]} to */
  #sent(row, to) {
    this.store.transaction(() => {
      if (row.event === 'opened') this.store.incidentTold(row.subject, { ...this.#told(row.subject), [row.channel]: to.map(AlertOutbox.digest) });
      this.store.deliveryDone(row.seq);
      this.#clear(row);
    });
    this.stats.sent++;
  }

  /** @param {AlertDeliveryRow} row @param {{ status?: number, message?: string }} err */
  #failed(row, { status = 0, message }) {
    const now = this.now();
    if (row.event === 'opened' && this.store.deliveryHas(row.subject, row.channel, 'closed')) {
      // The incident ended while this was being sent: the recovery says it all.
      this.store.deliveryDone(row.seq);
      this.stats.obsolete++;
      return;
    }
    const refusedAt = row.channel === 'webhook' && status >= 300 && status < 500 && !AlertOutbox.LATER.has(status) ? row.refused_at ?? now : null;
    const final = AlertOutbox.FINAL.has(status) || (refusedAt !== null && now - refusedAt >= AlertOutbox.REFUSED_MS) || now - row.created_at >= AlertOutbox.MAX_AGE_MS;
    if (final) this.store.deliveryDone(row.seq);
    else this.store.deliveryRetry(row.seq, now + AlertOutbox.BACKOFF_MS[Math.min(row.attempts, AlertOutbox.BACKOFF_MS.length) - 1], refusedAt);
    this.stats[final ? 'failed' : 'retried']++;
    this.#note(row, final ? `${message} (given up after ${row.attempts} attempts)` : String(message));
    this.logger?.[final ? 'error' : 'warn']({ subject: row.subject, event: row.event, channel: row.channel, attempt: row.attempts, error: message }, final ? 'alert given up' : 'alert delivery failed');
  }

  /** Drop rows nothing sends any more (alerting was switched off). @returns {number} */
  prune() { return this.store.deliveryPrune(this.now() - 2 * AlertOutbox.MAX_AGE_MS); }

  /** Prometheus lines. @returns {string[]} */
  metricLines() {
    return [
      '# HELP status_alert_delivery_pending Operator alerts (e-mails and webhooks) waiting to be sent, or being sent.',
      '# TYPE status_alert_delivery_pending gauge',
      `status_alert_delivery_pending{channel="email"} ${this.store.deliveryPending('email')}`,
      `status_alert_delivery_pending{channel="webhook"} ${this.store.deliveryPending('webhook')}`,
      '# HELP status_alert_delivery_total Operator alerts by outcome since start (retried = failed attempts, failed = given up, dropped = made room for newer ones, obsolete = nobody on the route any more).',
      '# TYPE status_alert_delivery_total counter',
      ...Object.entries(this.stats).map(([result, n]) => `status_alert_delivery_total{result="${result}"} ${n}`),
    ];
  }
}
