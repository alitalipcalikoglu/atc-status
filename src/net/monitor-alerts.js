import { CallError, NetGuard, OutboundCall, Signer } from '@atc-web/atc-service-core/http';

/** @typedef {import('../types.js').MonitorRow} MonitorRow */
/** @typedef {import('../types.js').IncidentRow} IncidentRow */
/** @typedef {import('../types.js').AlertRoute} AlertRoute */

/**
 * Posts one monitor alert to the webhook its monitor names.
 *
 * The body is JSON (`type`, `monitor`, `incident` or `certificate`, `at`), signed like
 * atc-webhook-out deliveries: `X-Webhook-Signature: t=<unix>,v2=<hex>` over `"<t>.POST\n<path?query>\n<body>"`
 * with ALERT_WEBHOOK_SECRET. The receiver must be on ALERT_WEBHOOK_ALLOWED_HOSTS, https (http only with
 * ALLOW_INSECURE_URLS=true) and public unless ALERT_WEBHOOK_ALLOW_PRIVATE=true; the vetted address is
 * pinned and redirects are not followed. One attempt: `AlertOutbox` queues and retries.
 */
export class MonitorAlerts {
  static HEADER = 'x-webhook-signature';
  static TYPES = Object.freeze({ opened: 'incident.opened', closed: 'incident.closed', tls_expiring: 'monitor.tls_expiring' });

  /**
   * @param {object} o
   * @param {import('../types.js').AlertWebhook|null} o.webhook
   * @param {NetGuard} [o.guard]  Tests inject one with a fake resolver.
   * @param {() => number} [o.now]
   */
  constructor({ webhook, guard, now = Date.now }) {
    this.webhook = webhook;
    this.now = now;
    this.guard = guard ?? (webhook ? new NetGuard({ allowHttp: webhook.allowHttp, allowPrivate: webhook.allowPrivate, allowedHosts: [...webhook.allowedHosts] }) : null);
  }

  /** @param {MonitorRow} m @returns {AlertRoute|null} */
  static routeOf(m) {
    return m.alert_route ? /** @type {AlertRoute} */ (JSON.parse(m.alert_route)) : null;
  }

  /**
   * Static checks of a webhook URL when a monitor is saved: feature on, scheme, host on the list.
   * @param {string} url @returns {string|null} the problem, or null
   */
  problem(url) {
    if (!this.guard) return 'alert webhooks need ALERT_WEBHOOK_SECRET and ALERT_WEBHOOK_ALLOWED_HOSTS';
    try { this.guard.check(url); } catch (err) { return /** @type {Error} */ (err).message.replace('TARGET_ALLOWED_HOSTS', 'ALERT_WEBHOOK_ALLOWED_HOSTS'); }
    return null;
  }

  /**
   * The body of an alert, built once when it is queued, so a repeat sends the same bytes.
   * @param {'opened'|'closed'|'tls_expiring'} event @param {MonitorRow} m
   * @param {{ incident?: IncidentRow, certificate?: { expiresAt: number|null, warning: string } }} subject
   */
  body(event, m, { incident: i, certificate }) {
    return JSON.stringify({
      type: MonitorAlerts.TYPES[event],
      at: new Date(this.now()).toISOString(),
      monitor: { id: m.id, name: m.name, kind: m.kind },
      ...(i ? { incident: { id: i.id, openedAt: new Date(i.opened_at).toISOString(), closedAt: i.closed_at === null ? null : new Date(i.closed_at).toISOString(), cause: i.cause, failures: Number(i.failures) } } : {}),
      ...(certificate ? { certificate: { expiresAt: certificate.expiresAt === null ? null : new Date(certificate.expiresAt).toISOString(), warning: certificate.warning } } : {}),
    });
  }

  /** @param {string} url @param {string} body @param {string} key  The Idempotency-Key. */
  async post(url, body, key) {
    if (!this.webhook || !this.guard) throw new Error('alert webhooks are not configured');
    const hook = this.webhook;
    try {
      await new OutboundCall({ timeoutMs: hook.timeoutMs, label: 'receiver' }).send(this.guard, url, {
        body,
        headers: (target) => ({
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(body)),
          'user-agent': 'atc-status/1.0',
          'idempotency-key': key,
          [MonitorAlerts.HEADER]: Signer.sign(body, Math.floor(this.now() / 1000), [hook.secret], { method: 'POST', path: `${target.url.pathname}${target.url.search}` }),
        }),
      });
    } catch (err) {
      throw err instanceof CallError ? Object.assign(new Error(err.message), { status: err.httpStatus }) : err;
    }
  }
}
