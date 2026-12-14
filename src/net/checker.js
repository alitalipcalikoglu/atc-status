import { Resolver } from 'node:dns/promises';
import { connect as netConnect } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { CallError, HttpCaller, NetGuard } from '@atc-web/atc-service-core/http';

/** @typedef {import('../types.js').MonitorRow} MonitorRow */
/** @typedef {import('../types.js').CheckResult} CheckResult */

/**
 * Performs one check, by the monitor's kind:
 * - `http`: a request; the status must be expected and, with `expect_text`, the first KiB of the body must contain the text.
 * - `tcp`: the port accepts a connection.
 * - `tls`: the handshake succeeds with a valid, unexpired certificate. One expiring within `warn_days`
 *   (TLS_WARN_DAYS when the monitor sets none) passes with a warning: the monitor shows `degraded`.
 * - `dns`: the name resolves to at least one record of the type; with `expect_text`, one record must contain it.
 * - `heartbeat`: a ping arrived within interval plus grace (nothing is contacted).
 * Targets of monitors created through the API pass the SSRF guard (TARGET_* rules); monitors seeded
 * from MONITOR_SEEDS are operator configuration and may reach private addresses. The vetted address is
 * pinned for the connection; redirects are not followed; the whole check is bounded by the monitor's timeout.
 */
export class Checker {
  static USER_AGENT = 'atc-status/1.0';
  static DAY = 86_400_000;

  /**
   * @param {object} o
   * @param {NetGuard} o.guard     For API monitors.
   * @param {NetGuard} [o.trusted] For seeded monitors.
   * @param {(target: any, method: string, headers: Record<string, string>, body: string, timeoutMs: number, label?: string) => Promise<{ httpStatus: number, response?: string }>} [o.send]
   * @param {import('node:tls').ConnectionOptions} [o.tlsOptions]  Extra TLS options (tests pass a private CA).
   * @param {string[]} [o.dnsServers]  Resolvers for dns monitors (DNS_SERVERS); the system's when empty.
   * @param {number} [o.tlsWarnDays]  TLS_WARN_DAYS: the warning threshold of tls monitors without their own `warn_days`.
   * @param {() => number} [o.now]
   */
  constructor({ guard, trusted = new NetGuard({ allowHttp: true, allowPrivate: true }), send = HttpCaller.send, tlsOptions = {}, dnsServers = [], tlsWarnDays = 14, now = Date.now }) {
    this.tlsWarnDays = tlsWarnDays;
    this.dnsServers = dnsServers;
    this.guard = guard;
    this.trusted = trusted;
    this.send = send;
    this.tlsOptions = tlsOptions;
    this.now = now;
  }

  /** @param {MonitorRow} m @returns {Promise<CheckResult>} */
  async check(m) {
    const started = performance.now();
    /** @type {Omit<CheckResult, 'latencyMs'>} */
    let r;
    if (m.kind === 'heartbeat') r = this.#heartbeat(m);
    else if (m.kind === 'dns') r = await this.#dns(m);
    else {
      /** @type {NodeJS.Timeout|undefined} */ let timer;
      try {
        // The monitor's timeout covers the address lookup too: it races the same deadline, and the
        // connection gets only what the lookup left.
        const vetted = await (m.origin === 'env' ? this.trusted : this.guard).resolve(m.url, { signal: AbortSignal.timeout(m.timeout_ms) })
          .catch((/** @type {{ code?: string }} */ err) => { throw err.code === 'TIMEOUT' ? new CallError(`timed out after ${m.timeout_ms}ms resolving the address`, { retryable: true, code: 'TIMEOUT' }) : err; });
        const left = Math.max(0, Math.floor(m.timeout_ms - (performance.now() - started)));
        const hard = new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new CallError(`timed out after ${m.timeout_ms}ms`, { retryable: true, code: 'TIMEOUT' })), left); });
        r = await Promise.race([m.kind === 'tcp' ? this.#tcp(vetted, m.timeout_ms) : m.kind === 'tls' ? this.#tls(vetted, m) : this.#http(vetted, m), hard]);
      } catch (err) {
        r = { ok: false, status: null, error: String(/** @type {Error} */ (err).message ?? err).slice(0, 300) };
      } finally {
        clearTimeout(timer);
      }
    }
    return { ...r, latencyMs: Math.round(performance.now() - started) };
  }

  /** @param {MonitorRow} m */
  #heartbeat(m) {
    const since = m.last_ping_at ?? m.created_at;
    const late = this.now() - since - (m.interval_sec + (m.grace_sec ?? 0)) * 1000;
    if (late <= 0) return { ok: true, status: null, error: null };
    return { ok: false, status: null, error: m.last_ping_at === null ? 'no ping received yet' : `no ping for ${Math.round((this.now() - since) / 1000)}s (expected every ${m.interval_sec}s)` };
  }

  /** A lookup only: no connection to the target, so the SSRF guard does not apply. @param {MonitorRow} m */
  async #dns(m) {
    const resolver = new Resolver({ timeout: m.timeout_ms, tries: 1 });
    if (this.dnsServers.length) resolver.setServers(this.dnsServers);
    const type = m.dns_type ?? 'A';
    try {
      const raw = /** @type {unknown[]} */ (await resolver.resolve(m.url, type));
      const records = raw.map((x) => (typeof x === 'string' ? x : Array.isArray(x) ? x.join('') : typeof x === 'object' && x && 'exchange' in x ? String(/** @type {any} */ (x).exchange) : JSON.stringify(x)));
      if (!records.length) return { ok: false, status: null, error: `no ${type} records` };
      if (m.expect_text && !records.some((r) => r.includes(/** @type {string} */ (m.expect_text)))) return { ok: false, status: null, error: `no ${type} record contains the expected text (got ${records.slice(0, 3).join(', ').slice(0, 200)})` };
      return { ok: true, status: null, error: null };
    } catch (err) {
      return { ok: false, status: null, error: `${type} lookup failed: ${/** @type {NodeJS.ErrnoException} */ (err).code ?? /** @type {Error} */ (err).message}`.slice(0, 300) };
    } finally {
      resolver.cancel();
    }
  }

  /** @param {import('@atc-web/atc-service-core/http').VettedTarget} vetted @param {MonitorRow} m */
  async #http(vetted, m) {
    const expect = /** @type {number[]} */ (JSON.parse(m.expect_status));
    /** @type {number|null} */ let status = null;
    let snippet = '';
    let error = null;
    try {
      const res = await this.send(vetted, m.method, { accept: '*/*', 'user-agent': Checker.USER_AGENT, 'content-length': '0' }, '', m.timeout_ms, 'monitor');
      status = res.httpStatus;
      snippet = res.response ?? '';
    } catch (err) {
      const e = /** @type {{ httpStatus?: number|null, response?: string, message?: string }} */ (err);
      if (typeof e.httpStatus === 'number') { status = e.httpStatus; snippet = e.response ?? ''; } else error = String(e.message ?? err).slice(0, 300);
    }
    let ok = status !== null && expect.includes(status);
    if (!ok && error === null) error = `unexpected status ${status}`;
    if (ok && m.expect_text && !snippet.includes(m.expect_text)) { ok = false; error = 'expected text not found in the response'; }
    return { ok, status, error };
  }

  /** The port a `tcp` monitor connects to: the URL's own, else the scheme's default. @param {URL} url */
  static portOf(url) {
    return Number(url.port) || (url.protocol === 'http:' ? 80 : 443);
  }

  /** @param {import('@atc-web/atc-service-core/http').VettedTarget} vetted @param {number} timeoutMs @returns {Promise<{ ok: boolean, status: null, error: string|null }>} */
  #tcp(vetted, timeoutMs) {
    return new Promise((resolve) => {
      const socket = netConnect({ host: vetted.address, port: Checker.portOf(vetted.url), family: vetted.family });
      const done = (/** @type {string|null} */ error) => { socket.destroy(); resolve({ ok: error === null, status: null, error }); };
      socket.setTimeout(timeoutMs, () => done(`timed out after ${timeoutMs}ms`));
      socket.once('connect', () => done(null));
      socket.once('error', (err) => done(`connection failed: ${err.message}`.slice(0, 300)));
    });
  }

  /** @param {import('@atc-web/atc-service-core/http').VettedTarget} vetted @param {MonitorRow} m @returns {Promise<Omit<CheckResult, 'latencyMs'>>} */
  #tls(vetted, m) {
    return new Promise((resolve) => {
      const socket = tlsConnect({ host: vetted.address, port: Number(vetted.url.port) || 443, servername: vetted.url.hostname.replace(/^\[|\]$/g, ''), ...this.tlsOptions });
      const done = (/** @type {string|null} */ error, /** @type {Partial<CheckResult>} */ extra = {}) => { socket.destroy(); resolve({ ok: error === null, status: null, error, ...extra }); };
      socket.setTimeout(m.timeout_ms, () => done(`timed out after ${m.timeout_ms}ms`));
      socket.once('secureConnect', () => {
        const cert = socket.getPeerCertificate();
        const expires = Date.parse(cert.valid_to);
        const left = Math.floor((expires - this.now()) / Checker.DAY);
        const seen = { certExpiresAt: Number.isNaN(expires) ? null : expires, certFingerprint: cert.fingerprint256 ?? null };
        if (!socket.authorized) done(`certificate rejected: ${socket.authorizationError}`.slice(0, 300));
        else if (Number.isNaN(left)) done('certificate has no expiry date');
        else if (expires <= this.now()) done('certificate has expired', seen);
        else if (left < (m.warn_days ?? this.tlsWarnDays)) done(null, { ...seen, warning: `certificate expires in ${left} days` });
        else done(null, seen);
      });
      socket.once('error', (err) => done(`handshake failed: ${err.message}`.slice(0, 300)));
    });
  }
}
