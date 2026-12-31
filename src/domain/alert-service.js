import { Signer } from '@atc-web/atc-service-core/http';
import { Ids } from '@atc-web/atc-service-core/ids';
import { StatusError } from './errors.js';

/** @typedef {import('../types.js').AlertRow} AlertRow */

/**
 * The platform's alert hub. Services publish `ops.*` events to atc-webhook-out; a seeded
 * subscription delivers them here, signed. Each event becomes an alert. While an alert of the same
 * type and key is unacknowledged, a repeat only raises its counter, however long it stays open (no
 * second e-mail). After the acknowledgement the next repeat raises a new alert; it is e-mailed
 * unless the previous alert of that type and key was raised less than ALERT_DEDUPE_MIN ago (a
 * flapping source does not mail on every acknowledgement). The mail to ALERT_EMAILS is
 * queued with the alert ({@link AlertOutbox}); the alert stays open until acknowledged. The status service raises `tls_expiring`
 * here too, and delivers it by the monitor's own routing.
 */
export class AlertService {
  /** Known ops events: severity and a readable title. Anything else under `ops.` is a warning. */
  static KNOWN = Object.freeze({
    'ops.backup.failed': { severity: 'critical', title: 'Backup failed' },
    'ops.backup.stale': { severity: 'critical', title: 'Backups are stale' },
    'ops.queue.dead_letter': { severity: 'warning', title: 'Messages moved to the dead-letter state' },
    'ops.queue.dead_expired': { severity: 'warning', title: 'Dead messages were deleted at the end of their retention' },
    'ops.scheduler.job_failed': { severity: 'warning', title: 'A scheduled job failed' },
    'ops.scheduler.job_auto_disabled': { severity: 'critical', title: 'A scheduled job was switched off after repeated failures' },
    'ops.webhook.subscription_disabled': { severity: 'warning', title: 'A webhook subscription was disabled' },
    'ops.audit.denied_spike': { severity: 'warning', title: 'Many denied requests' },
    'ops.payments.outbox_dead': { severity: 'critical', title: 'Payment events could not be delivered' },
    'ops.payments.dispute_due': { severity: 'critical', title: 'Evidence for a dispute is due soon' },
    'ops.payments.orphan_intent': { severity: 'critical', title: 'Money was taken without a payment record' },
    'ops.payments.webhook_silent': { severity: 'critical', title: 'No payment webhooks are arriving' },
    tls_expiring: { severity: 'warning', title: 'A TLS certificate expires soon' },
  });

  /**
   * @param {object} deps
   * @param {import('../config.js').Config} deps.config
   * @param {import('../store/status-store.js').StatusStore} deps.store
   * @param {import('./alert-outbox.js').AlertOutbox} deps.outbox
   * @param {() => number} [deps.now]
   * @param {import('../types.js').Logger} [deps.logger]
   */
  constructor({ config, store, outbox, now = Date.now, logger }) {
    this.config = config;
    this.store = store;
    this.outbox = outbox;
    this.now = now;
    this.logger = logger;
  }

  /**
   * Verify a webhook-out delivery (`v2` tags over the method, the request path and the raw body) and raise an
   * alert for an `ops.*` event.
   * @param {string} raw @param {string|undefined} signature
   * @param {{ method: string, path: string }} scope The request's method and path with its query string.
   * @returns {Promise<{ outcome: 'alerted'|'repeated'|'ignored', id: string|null }>}
   */
  async receive(raw, signature, scope) {
    const secret = this.config.alertHookSecret;
    if (!secret) throw new StatusError('HOOK_DISABLED', 'ALERT_HOOK_SECRET is not set; the alert hook is disabled');
    if (!signature || !Signer.verify([secret], raw, signature, { now: this.now(), scope })) throw new StatusError('INVALID_SIGNATURE', 'signature does not match');
    /** @type {any} */
    let event;
    try { event = JSON.parse(raw); } catch { throw new StatusError('INVALID_ARGUMENT', 'body is not JSON'); }
    const type = String(event?.type ?? '');
    if (!/^ops\.[a-z0-9._-]{1,100}$/.test(type)) return { outcome: 'ignored', id: null };
    return this.raise({ type, data: event.data && typeof event.data === 'object' ? event.data : {}, source: String(event.source ?? 'webhook-out') });
  }

  /**
   * @param {{ type: string, data: Record<string, any>, source: string }} a
   * @param {{ notify?: boolean }} [o]  `notify: false`: record only, the caller queues its delivery.
   * @returns {{ outcome: 'alerted'|'repeated', id: string }}
   */
  raise({ type, data, source }, { notify = true } = {}) {
    const known = /** @type {Record<string, { severity: 'warning'|'critical', title: string }>} */ (AlertService.KNOWN)[type];
    const severity = known?.severity ?? 'warning';
    const title = known?.title ?? type;
    const key = AlertService.keyOf(data);
    const message = AlertService.describe(type, data);
    const payload = JSON.stringify(data).slice(0, 4_000);
    const now = this.now();
    const open = this.store.alertOpenOf(type, key);
    if (open) {
      this.store.alertBump(open.id, now, message, payload);
      return { outcome: 'repeated', id: open.id };
    }
    const previous = this.store.alertLatest(type, key);
    const id = Ids.create('alr', now);
    const quiet = notify && previous !== undefined && now - previous.first_at < this.config.alertDedupeMin * 60_000;
    this.store.transaction(() => {
      this.store.alertInsert({ id, type, key, severity, title, message, data: payload, source, at: now });
      if (quiet) this.store.alertNotifyError(id, `not e-mailed: the previous ${type} alert for "${key}" was raised less than ALERT_DEDUPE_MIN ago`);
      else if (notify) this.outbox.queueAlert(/** @type {AlertRow} */ (this.store.alert(id)));
    });
    this.logger?.warn({ alert: id, type, key }, 'alert raised');
    if (notify) this.outbox.kick();
    return { outcome: 'alerted', id };
  }

  /** @param {string} id @param {string} by */
  ack(id, by) {
    const a = this.store.alert(id);
    if (!a) throw new StatusError('ALERT_NOT_FOUND', `no alert "${id}"`);
    this.store.alertAck(id, this.now(), by);
    return /** @type {AlertRow} */ (this.store.alert(id));
  }

  /**
   * What makes two events "the same alert": a queue, a subscription, a source, whatever names it. An event that comes from one
   * source about many things names the thing in `subject`.
   * @param {Record<string, any>} d
   */
  static keyOf(d) {
    for (const k of ['subject', 'queue', 'subscription', 'source', 'job', 'id', 'name']) if (typeof d[k] === 'string' && d[k]) return d[k].slice(0, 120);
    return '-';
  }

  /** One readable line from an event's data. @param {string} type @param {Record<string, any>} d */
  static describe(type, d) {
    const parts = Object.entries(d).filter(([, v]) => ['string', 'number', 'boolean'].includes(typeof v)).slice(0, 8).map(([k, v]) => `${k}: ${String(v).slice(0, 200)}`);
    return `${type}${parts.length ? ` (${parts.join(', ')})` : ''}`;
  }
}
