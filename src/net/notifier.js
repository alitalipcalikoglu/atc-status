import { createHash } from 'node:crypto';
/**
 * Incident e-mails through atc-notify's `generic` template. Idempotent per incident and event, so
 * a repeated send never mails twice.
 */
export class Notifier {
  /**
   * @param {import('../types.js').NotifyTarget} target
   * @param {typeof fetch} [fetchImpl]
   */
  constructor(target, fetchImpl = fetch) {
    this.target = target;
    this.fetch = fetchImpl;
  }

  /**
   * @param {'opened'|'closed'} event
   * @param {import('../types.js').IncidentRow} incident
   * @param {{ id: string, name: string }} monitor
   * @param {string[]} [to]  The monitor's own recipients; ALERT_EMAILS by default.
   */
  async incident(event, incident, monitor, to = this.target.to) {
    const opened = event === 'opened';
    const downFor = incident.closed_at ? Notifier.duration(incident.closed_at - incident.opened_at) : null;
    const res = await this.fetch(`${this.target.url}/v1/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${this.target.apiKey}`, 'content-type': 'application/json', 'idempotency-key': `atc-status:${incident.id}:${event}:${Notifier.#set(to)}` },
      redirect: 'error',
      signal: AbortSignal.timeout(this.target.timeoutMs),
      body: JSON.stringify({
        channel: 'email',
        template: 'generic',
        to,
        data: {
          locale: 'en',
          appName: this.target.appName,
          subject: opened ? `DOWN: ${monitor.name}` : `RECOVERED: ${monitor.name}`,
          title: opened ? `${monitor.name} is down` : `${monitor.name} is back up`,
          paragraphs: opened
            ? [`The monitor ${monitor.id} failed ${incident.failures} checks in a row since ${new Date(incident.opened_at).toISOString()}.`, `Cause: ${incident.cause}`]
            : [`The monitor ${monitor.id} recovered at ${new Date(/** @type {number} */ (incident.closed_at)).toISOString()} after ${downFor}.`, `Incident ${incident.id}. Last error: ${incident.last_error ?? incident.cause}`],
        },
      }),
    });
    if (!res.ok) throw await Notifier.#failure(res);
  }

  /** @param {import('../types.js').AlertRow} alert @param {string[]} [to]  ALERT_EMAILS by default. */
  async alert(alert, to = this.target.to) {
    const res = await this.fetch(`${this.target.url}/v1/messages`, {
      method: 'POST',
      // A certificate warning can come again while its alert is open: that is another mail.
      headers: { authorization: `Bearer ${this.target.apiKey}`, 'content-type': 'application/json', 'idempotency-key': `atc-status:${alert.id}${alert.count > 1 ? `:${alert.count}` : ''}:${Notifier.#set(to)}` },
      redirect: 'error',
      signal: AbortSignal.timeout(this.target.timeoutMs),
      body: JSON.stringify({
        channel: 'email',
        template: 'generic',
        to,
        data: {
          locale: 'en',
          appName: this.target.appName,
          subject: `${alert.severity === 'critical' ? 'CRITICAL' : 'ALERT'}: ${alert.title}`.slice(0, 200),
          title: alert.title.slice(0, 200),
          paragraphs: [alert.message.slice(0, 1_900), `Type ${alert.type}, from ${alert.source}. Acknowledge it in the console to clear it.`],
        },
      }),
    });
    if (!res.ok) throw await Notifier.#failure(res);
  }

  /** @param {string} to @param {string} confirmUrl @param {string} pageTitle */
  async subscriberConfirm(to, confirmUrl, pageTitle) {
    await this.#generic(to, null, {
      subject: `Confirm your subscription to ${pageTitle}`.slice(0, 200),
      title: 'Confirm your subscription',
      paragraphs: [`Someone (hopefully you) asked to get an e-mail when something on "${pageTitle}" goes down or recovers.`, 'If that was not you, ignore this message; nothing happens without the click.'],
      button: { label: 'Confirm subscription', url: confirmUrl },
    });
  }

  /**
   * @param {'opened'|'closed'} event @param {{ id: string, opened_at: number, closed_at: number|null }} incident @param {{ name: string }} monitor
   * @param {string} to @param {{ unsubscribe: string, preferences: string }} links @param {string} pageTitle @param {string} idempotencyKey
   */
  async subscriberIncident(event, incident, monitor, to, links, pageTitle, idempotencyKey) {
    const opened = event === 'opened';
    await this.#generic(to, idempotencyKey, {
      subject: `${opened ? 'Outage' : 'Resolved'}: ${monitor.name}`.slice(0, 200),
      title: opened ? `${monitor.name} is having problems` : `${monitor.name} is working again`,
      paragraphs: [
        opened ? `We noticed a problem with ${monitor.name} at ${Notifier.utc(incident.opened_at)} UTC and are looking into it.` : `${monitor.name} recovered at ${Notifier.utc(/** @type {number} */ (incident.closed_at))} UTC.`,
        ...Notifier.#footer(pageTitle, links),
      ],
    });
  }

  /**
   * One summary per period for a digest subscriber.
   * @param {string} to @param {'daily'|'weekly'} period
   * @param {{ incidents: { monitor: string, openedAt: number, closedAt: number|null }[], maintenance: { title: string, startsAt: number, endsAt: number }[] }} content
   * @param {{ unsubscribe: string, preferences: string }} links @param {string} pageTitle @param {string} idempotencyKey
   */
  async subscriberDigest(to, period, content, links, pageTitle, idempotencyKey) {
    const lines = content.incidents.slice(0, 30).map((i) => `${i.monitor}: down at ${Notifier.utc(i.openedAt)} UTC, ${i.closedAt === null ? 'still ongoing' : `back after ${Notifier.duration(i.closedAt - i.openedAt)}`}.`);
    const planned = content.maintenance.slice(0, 10).map((w) => `Planned maintenance "${w.title}": ${Notifier.utc(w.startsAt)} to ${Notifier.utc(w.endsAt)} UTC.`);
    await this.#generic(to, idempotencyKey, {
      subject: `${period === 'daily' ? 'Daily' : 'Weekly'} status summary: ${pageTitle}`.slice(0, 200),
      title: `${period === 'daily' ? 'The last day' : 'The last week'} on ${pageTitle}`.slice(0, 200),
      paragraphs: [
        lines.length ? `${lines.length} incident(s):` : 'No incidents.',
        ...lines,
        ...(content.incidents.length > lines.length ? [`And ${content.incidents.length - lines.length} more on the status page.`] : []),
        ...planned,
        ...Notifier.#footer(pageTitle, links),
      ].map((p) => p.slice(0, 1_900)),
    });
  }

  /** @param {string} pageTitle @param {{ unsubscribe: string, preferences: string }} links */
  static #footer(pageTitle, links) {
    return [`You get this because you subscribed to ${pageTitle}. Choose services or a daily or weekly summary: ${links.preferences}`, `Unsubscribe: ${links.unsubscribe}`];
  }

  /** @param {number} t */
  static utc(t) {
    return new Date(t).toISOString().replace('T', ' ').slice(0, 16);
  }

  /** @param {string} to @param {string|null} idempotencyKey @param {Record<string, unknown>} data */
  async #generic(to, idempotencyKey, data) {
    const res = await this.fetch(`${this.target.url}/v1/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${this.target.apiKey}`, 'content-type': 'application/json', ...(idempotencyKey ? { 'idempotency-key': idempotencyKey.slice(0, 255) } : {}) },
      redirect: 'error',
      signal: AbortSignal.timeout(this.target.timeoutMs),
      body: JSON.stringify({ channel: 'email', template: 'generic', to: [to], data: { locale: 'en', appName: this.target.appName, ...data } }),
    });
    if (!res.ok) throw await Notifier.#failure(res);
  }

  /** Names a set of recipients in an Idempotency-Key: after a route change a repeat is another message. @param {readonly string[]} to */
  static #set(to) { return createHash('sha256').update([...to].sort().join('\n')).digest('hex').slice(0, 8); }

  /** What went wrong, with the `status` and the error `code` of the answer. @param {Response} res */
  static async #failure(res) {
    const text = await res.text().catch(() => '');
    let message = `atc-notify responded ${res.status}`;
    /** @type {string|undefined} */ let code;
    try {
      const { error } = JSON.parse(text);
      if (error?.message) message = `atc-notify: ${error.message}`;
      if (typeof error?.code === 'string') code = error.code;
    } catch { /* not JSON */ }
    return Object.assign(new Error(message), { status: res.status, code });
  }

  /** @param {number} ms */
  static duration(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    if (s < 60) return `${s}s`;
    if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
    return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  }
}
