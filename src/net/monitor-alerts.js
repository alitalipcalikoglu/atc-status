import { CallError, HttpCaller, NetGuard, Signer } from '@atc-web/atc-service-core/http';

/** @typedef {import('../types.js').MonitorRow} MonitorRow */
/** @typedef {import('../types.js').IncidentRow} IncidentRow */
/** @typedef {import('../types.js').AlertRoute} AlertRoute */

/**
 * Delivers one monitor alert by the monitor's routing: e-mail to its own recipients (ALERT_EMAILS
 * when it lists none) through atc-notify, and a signed POST to its webhook when it has one. Both go
 * out at the same time, so an alert takes as long as the slower of the two. `severity: 'down_only'`
 * keeps only the "down" alert (no recovery, no certificate warning).
 *
 * The webhook body is JSON (`type`, `monitor`, `incident` or `certificate`, `at`), signed like
 * atc-webhook-out deliveries: `X-Webhook-Signature: t=<unix>,v2=<hex>` over `"<t>.POST\n<path?query>\n<body>"`
 * with ALERT_WEBHOOK_SECRET. The receiver must be on ALERT_WEBHOOK_ALLOWED_HOSTS, https (http only with
 * ALLOW_INSECURE_URLS=true) and public unless ALERT_WEBHOOK_ALLOW_PRIVATE=true; the vetted address is
 * pinned and redirects are not followed. No retries: a failure is recorded on the incident.
 */
export class MonitorAlerts {
  static HEADER = 'x-webhook-signature';
  static TYPES = Object.freeze({ opened: 'incident.opened', closed: 'incident.closed', tls_expiring: 'monitor.tls_expiring' });

  /**
   * @param {object} o
   * @param {import('./notifier.js').Notifier|null} o.notifier
   * @param {import('../types.js').AlertWebhook|null} o.webhook
   * @param {typeof HttpCaller.send} [o.send]
   * @param {NetGuard} [o.guard]  Tests inject one with a fake resolver.
   * @param {() => number} [o.now]
   */
  constructor({ notifier, webhook, send = HttpCaller.send, guard, now = Date.now }) {
    this.notifier = notifier;
    this.webhook = webhook;
    this.send = send;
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
   * @param {'opened'|'closed'|'tls_expiring'} event
   * @param {MonitorRow} m
   * @param {{ incident?: IncidentRow, alert?: import('../types.js').AlertRow, certificate?: { expiresAt: number|null, warning: string } }} subject
   * @returns {Promise<string|null>} what failed (`email: …; webhook: …`), or null
   */
  async deliver(event, m, subject) {
    const route = MonitorAlerts.routeOf(m);
    if (route?.severity === 'down_only' && event !== 'opened') return null;
    const to = route?.emails.length ? route.emails : undefined;
    /** @type {[string, Promise<unknown>][]} */
    const jobs = [];
    if (this.notifier) {
      if (event === 'tls_expiring' && subject.alert) jobs.push(['email', this.notifier.alert(subject.alert, to)]);
      else if (event !== 'tls_expiring' && subject.incident) jobs.push(['email', this.notifier.incident(event, subject.incident, m, to)]);
    }
    if (route?.webhookUrl && this.webhook) jobs.push(['webhook', this.#post(route.webhookUrl, event, m, subject)]);
    const results = await Promise.allSettled(jobs.map(([, p]) => p));
    const failed = results.flatMap((r, i) => (r.status === 'rejected' ? [`${jobs[i][0]}: ${r.reason instanceof Error ? r.reason.message : String(r.reason)}`] : []));
    return failed.length ? failed.join('; ') : null;
  }

  /**
   * @param {string} url @param {'opened'|'closed'|'tls_expiring'} event @param {MonitorRow} m
   * @param {{ incident?: IncidentRow, certificate?: { expiresAt: number|null, warning: string } }} subject
   */
  async #post(url, event, m, subject) {
    const hook = /** @type {import('../types.js').AlertWebhook} */ (this.webhook);
    const i = subject.incident;
    const body = JSON.stringify({
      type: MonitorAlerts.TYPES[event],
      at: new Date(this.now()).toISOString(),
      monitor: { id: m.id, name: m.name, kind: m.kind },
      ...(i ? { incident: { id: i.id, openedAt: new Date(i.opened_at).toISOString(), closedAt: i.closed_at === null ? null : new Date(i.closed_at).toISOString(), cause: i.cause, failures: Number(i.failures) } } : {}),
      ...(subject.certificate ? { certificate: { expiresAt: subject.certificate.expiresAt === null ? null : new Date(subject.certificate.expiresAt).toISOString(), warning: subject.certificate.warning } } : {}),
    });
    // One budget for the post: the address lookup races it and its time is taken from the request.
    const started = performance.now();
    const vetted = await /** @type {NetGuard} */ (this.guard).resolve(url, { signal: AbortSignal.timeout(hook.timeoutMs) })
      .catch((/** @type {{ code?: string }} */ err) => { throw err.code === 'TIMEOUT' ? new Error(`receiver timed out after ${hook.timeoutMs}ms resolving the address`) : err; });
    const left = Math.floor(hook.timeoutMs - (performance.now() - started));
    if (left <= 0) throw new Error(`receiver timed out after ${hook.timeoutMs}ms resolving the address`);
    const signature = Signer.sign(body, Math.floor(this.now() / 1000), [hook.secret], { method: 'POST', path: `${vetted.url.pathname}${vetted.url.search}` });
    const key = `atc-status:${m.id}:${event}:${i?.id ?? subject.certificate?.expiresAt ?? ''}`;
    try {
      await this.send(vetted, 'POST', { 'content-type': 'application/json', 'user-agent': 'atc-status/1.0', [MonitorAlerts.HEADER]: signature, 'idempotency-key': key, 'content-length': String(Buffer.byteLength(body)) }, body, left, 'receiver');
    } catch (err) {
      if (err instanceof CallError && err.code === 'TIMEOUT') throw new Error(`receiver timed out after ${hook.timeoutMs}ms`);
      throw err instanceof CallError ? new Error(err.message) : err;
    }
  }
}
