import { ApiKeyAuth as CoreApiKeyAuth } from '@atc-web/atc-service-core/auth';
import { ConfigError, EnvReader, parseApiKeys, parseAudit, parseTarget, parseTrustProxyHops } from '@atc-web/atc-service-core/config';
import { EventPublisher } from './events/event-publisher.js';

/** @typedef {import('./types.js').ApiKey} ApiKey */
/** @typedef {import('./types.js').KeyRole} KeyRole */
/** @typedef {import('./types.js').Seed} Seed */

export { ConfigError };

/** Validated service configuration. Build with {@link Config.fromEnv}. */
export class Config {
  static MIN_SECRET_LENGTH = 32;
  static SEED_PATTERN = /^[a-z][a-z0-9-]{0,56}$/;
  static EMAIL_PATTERN = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,63}$/;

  /** @param {import('./types.js').ConfigValues} v */
  constructor(v) {
    this.port = v.port;
    this.host = v.host;
    this.logLevel = v.logLevel;
    this.trustProxyHops = v.trustProxyHops;
    this.tls = v.tls;
    this.audit = v.audit;
    this.auditDrainMs = v.auditDrainMs;
    this.webhookOut = v.webhookOut;
    this.bodyLimit = v.bodyLimit;
    this.dbPath = v.dbPath;
    this.dbBackupDir = v.dbBackupDir;
    this.apiKeys = v.apiKeys;
    this.rateLimitMax = v.rateLimitMax;
    this.target = Object.freeze({ ...v.target });
    this.seeds = Object.freeze(v.seeds.map((s) => Object.freeze({ ...s })));
    this.notify = v.notify;
    this.alertHookSecret = v.alertHookSecret;
    this.heartbeat = v.heartbeat;
    this.alertDedupeMin = v.alertDedupeMin;
    this.limits = Object.freeze({ ...v.limits });
    this.page = Object.freeze({ ...v.page });
    this.dnsServers = Object.freeze([...v.dnsServers]);
    this.tlsWarnDays = v.tlsWarnDays;
    this.alertWebhook = v.alertWebhook ? Object.freeze({ ...v.alertWebhook, allowedHosts: Object.freeze([...v.alertWebhook.allowedHosts]) }) : null;
    this.digestHourUtc = v.digestHourUtc;
    this.subscriberLinkSecret = v.subscriberLinkSecret;
    Object.freeze(this);
  }

  /** The longest `timeoutMs` a monitor may set (`Schemas.putMonitor`); a running check is waited for up to this. */
  static CHECK_TIMEOUT_MAX_MS = 60_000;
  /** Default notify timeout, used in the budget when alerts are off so the budget does not shrink when they are turned on. */
  static DEFAULT_NOTIFY_TIMEOUT_MS = 10_000;
  /** Room for the close calls (server, database) after the drains. */
  static SHUTDOWN_MARGIN_MS = 5_000;
  /** How long the event publisher may keep delivering at shutdown when no webhook-out target sets its own timeout. */
  static PUBLISHER_CLOSE_MS = 5_000;
  /** Default per-monitor alert webhook timeout; also its share of the budget when webhooks are off. */
  static DEFAULT_ALERT_WEBHOOK_TIMEOUT_MS = 5_000;

  /** Bound on the event publisher's drain at shutdown: one delivery timeout. */
  get publisherCloseMs() { return this.webhookOut?.timeoutMs ?? Config.PUBLISHER_CLOSE_MS; }

  /**
   * Force-exit budget of a graceful shutdown: the longest running check, then the alert it may be
   * delivering (the e-mail, bounded by `NOTIFY_TIMEOUT_MS`, and the monitor's webhook, bounded by
   * `ALERT_WEBHOOK_TIMEOUT_MS`, go out at the same time, so the longer of the two counts), the event
   * publisher's drain, the audit drain budget and a margin for the close calls. The subscriber mail
   * queue stops claiming at once and its mails in flight (`NOTIFY_TIMEOUT_MS`) end while the checks
   * do; the digest worker only writes rows. PM2's `kill_timeout` in `ecosystem.config.cjs` must exceed it.
   */
  get forceExitMs() {
    const alert = Math.max(this.notify?.timeoutMs ?? Config.DEFAULT_NOTIFY_TIMEOUT_MS, this.alertWebhook?.timeoutMs ?? Config.DEFAULT_ALERT_WEBHOOK_TIMEOUT_MS);
    return Config.CHECK_TIMEOUT_MAX_MS + alert + this.publisherCloseMs + this.auditDrainMs + Config.SHUTDOWN_MARGIN_MS;
  }

  /**
   * Where the public status page is reachable; links in subscriber mails point here. https only; http needs
   * `ALLOW_INSECURE_URLS=true` (a local install).
   * @param {EnvReader} r
   */
  static #publicUrl(r) {
    return r.url('STATUS_PUBLIC_URL') || null;
  }

  /** @param {NodeJS.ProcessEnv} [env] @returns {Config} */
  static fromEnv(env = process.env) {
    const r = new EnvReader(env);
    const certPath = r.optional('TLS_CERT_PATH');
    const keyPath = r.optional('TLS_KEY_PATH');
    if (Boolean(certPath) !== Boolean(keyPath)) throw new ConfigError('TLS_CERT_PATH and TLS_KEY_PATH must be set together');
    return new Config({
      port: r.port('PORT', 3018),
      host: r.optional('HOST') || '0.0.0.0',
      logLevel: r.optional('LOG_LEVEL') || 'info',
      trustProxyHops: parseTrustProxyHops(r),
      tls: certPath ? { certPath, keyPath } : null,
      audit: parseAudit(r),
      auditDrainMs: r.duration('AUDIT_DRAIN_MS', 5_000, { min: 0, max: 60_000 }),
      webhookOut: EventPublisher.parseEnv(r, ConfigError),
      bodyLimit: r.integer('BODY_LIMIT', 16_384, { min: 1_024 }),
      dbPath: r.optional('DB_PATH') || './data/status.db',
      dbBackupDir: r.optional('DB_BACKUP_DIR') || undefined,
      apiKeys: Config.#parseApiKeys(r.required('STATUS_API_KEYS')),
      rateLimitMax: r.integer('RATE_LIMIT_MAX', 600, { min: 1 }),
      target: parseTarget(r),
      seeds: Config.#parseSeeds(r.optional('MONITOR_SEEDS')),
      notify: Config.#parseNotify(r),
      alertHookSecret: Config.#parseSecret(r.optional('ALERT_HOOK_SECRET'), 'ALERT_HOOK_SECRET'),
      heartbeat: Config.#parseHeartbeat(r),
      alertDedupeMin: r.integer('ALERT_DEDUPE_MIN', 15, { min: 1, max: 1_440 }),
      limits: {
        maxMonitors: r.integer('MAX_MONITORS', 500, { min: 1 }),
        maxConcurrent: r.integer('MAX_CONCURRENT', 8, { min: 1, max: 100 }),
        seedIntervalSec: r.integer('SEED_INTERVAL_SEC', 60, { min: 10, max: 86_400 }),
        checkRetentionDays: r.integer('CHECK_RETENTION_DAYS', 14, { min: 1, max: 3_650 }),
        incidentRetentionDays: r.integer('INCIDENT_RETENTION_DAYS', 365, { min: 1, max: 36_500 }),
        tickMs: r.integer('TICK_MS', 1_000, { min: 100 }),
      },
      page: {
        title: r.optional('STATUS_PAGE_TITLE') || 'Service status',
        cacheSec: r.integer('STATUS_PAGE_CACHE_SEC', 15, { min: 0, max: 3_600 }),
        publicUrl: Config.#publicUrl(r),
        maxSubscribers: r.integer('MAX_SUBSCRIBERS', 2_000, { min: 0, max: 100_000 }),
      },
      dnsServers: r.list('DNS_SERVERS'),
      tlsWarnDays: r.integer('TLS_WARN_DAYS', 14, { min: 1, max: 365 }),
      alertWebhook: Config.#parseAlertWebhook(r),
      digestHourUtc: r.integer('DIGEST_HOUR_UTC', 8, { min: 0, max: 23 }),
      subscriberLinkSecret: Config.#parseSecret(r.optional('SUBSCRIBER_LINK_SECRET'), 'SUBSCRIBER_LINK_SECRET'),
    });
  }

  /**
   * Per-monitor alert webhooks: `ALERT_WEBHOOK_SECRET` signs every delivery and turns the feature on;
   * `ALERT_WEBHOOK_ALLOWED_HOSTS` (required with it) lists the receiver hosts a monitor may name.
   * Receivers are https (http with `ALLOW_INSECURE_URLS=true`) on public addresses unless
   * `ALERT_WEBHOOK_ALLOW_PRIVATE=true`.
   * @param {EnvReader} r
   * @returns {import('./types.js').AlertWebhook|null}
   */
  static #parseAlertWebhook(r) {
    const secret = Config.#parseSecret(r.optional('ALERT_WEBHOOK_SECRET'), 'ALERT_WEBHOOK_SECRET');
    const allowedHosts = r.list('ALERT_WEBHOOK_ALLOWED_HOSTS').map((h) => h.toLowerCase());
    const allowPrivate = r.boolean('ALERT_WEBHOOK_ALLOW_PRIVATE', false);
    const timeoutMs = r.integer('ALERT_WEBHOOK_TIMEOUT_MS', Config.DEFAULT_ALERT_WEBHOOK_TIMEOUT_MS, { min: 500, max: 30_000 });
    if (!secret) {
      if (allowedHosts.length || allowPrivate) throw new ConfigError('ALERT_WEBHOOK_ALLOWED_HOSTS and ALERT_WEBHOOK_ALLOW_PRIVATE need ALERT_WEBHOOK_SECRET');
      return null;
    }
    if (!allowedHosts.length) throw new ConfigError('ALERT_WEBHOOK_ALLOWED_HOSTS is required with ALERT_WEBHOOK_SECRET (the hosts a monitor may send alerts to)');
    for (const h of allowedHosts) if (!/^[a-z0-9.-]{1,253}$|^[0-9a-f:]{2,39}$/.test(h)) throw new ConfigError(`ALERT_WEBHOOK_ALLOWED_HOSTS entry "${h}" is not a host name`);
    return { secret, allowedHosts, allowPrivate, allowHttp: r.boolean('ALLOW_INSECURE_URLS', false), timeoutMs };
  }

  /** An optional secret of at least MIN_SECRET_LENGTH characters. @param {string} raw @param {string} name */
  static #parseSecret(raw, name) {
    if (!raw) return null;
    if (raw.length < Config.MIN_SECRET_LENGTH) throw new ConfigError(`${name} must be at least ${Config.MIN_SECRET_LENGTH} characters`);
    return raw;
  }

  /**
   * `id=baseUrl,…`: each becomes two monitors, `<id>-health` and `<id>-ready`. Operator
   * configuration, so these URLs may be private (they are not passed through the SSRF guard).
   * @param {string} raw @returns {Seed[]}
   */
  static #parseSeeds(raw) {
    /** @type {Seed[]} */
    const out = [];
    for (const entry of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
      const at = entry.indexOf('=');
      const id = at > 0 ? entry.slice(0, at).trim() : '';
      const url = at > 0 ? entry.slice(at + 1).trim().replace(/\/+$/, '') : '';
      if (!Config.SEED_PATTERN.test(id)) throw new ConfigError(`MONITOR_SEEDS entry "${entry}" needs id=baseUrl with a lowercase id`);
      let parsed;
      try { parsed = new URL(url); } catch { throw new ConfigError(`MONITOR_SEEDS "${id}" needs an absolute http(s) base URL`); }
      if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) throw new ConfigError(`MONITOR_SEEDS "${id}" needs an absolute http(s) base URL without credentials`);
      if (out.some((s) => s.id === id)) throw new ConfigError(`MONITOR_SEEDS id "${id}" is listed twice`);
      out.push({ id, url });
    }
    return out;
  }

  /** `HEARTBEAT_URL`: pinged every `HEARTBEAT_INTERVAL_SEC` as a dead man's switch; empty = off. @param {EnvReader} r */
  static #parseHeartbeat(r) {
    const url = r.url('HEARTBEAT_URL'); // https only, http with ALLOW_INSECURE_URLS=true (a local install)
    if (!url) return null;
    return { url, intervalSec: r.integer('HEARTBEAT_INTERVAL_SEC', 60, { min: 10, max: 86_400 }) };
  }

  /** @param {EnvReader} r */
  static #parseNotify(r) {
    const url = r.url('NOTIFY_URL'); // https only, http with ALLOW_INSECURE_URLS=true (a local install)
    const apiKey = r.optional('NOTIFY_API_KEY');
    if (!url && !apiKey) return null;
    if (!url || !apiKey) throw new ConfigError('NOTIFY_URL and NOTIFY_API_KEY must be set together');
    const to = r.list('ALERT_EMAILS');
    if (!to.length) throw new ConfigError('ALERT_EMAILS is required when NOTIFY_URL is set');
    // atc-notify accepts at most 10 recipients per message; more would make every alert fail with a 400.
    if (to.length > 10) throw new ConfigError('ALERT_EMAILS may list at most 10 addresses (atc-notify limit per message); use a distribution list');
    for (const e of to) if (!Config.EMAIL_PATTERN.test(e)) throw new ConfigError(`ALERT_EMAILS entry "${e}" is not an e-mail address`);
    return { url, apiKey, to, appName: r.optional('ALERT_APP_NAME') || 'atc-web', timeoutMs: r.integer('NOTIFY_TIMEOUT_MS', 10_000, { min: 500 }) };
  }

  /** `id:secret:role`, role `read` or `admin`. @param {string} raw @returns {ApiKey[]} */
  static #parseApiKeys(raw) {
    return parseApiKeys(raw, 'STATUS_API_KEYS', { roles: [...CoreApiKeyAuth.ROLES], minSecretLength: Config.MIN_SECRET_LENGTH })
      .map(({ id, secret, role }) => ({ id, secret, role: /** @type {KeyRole} */ (role) }));
  }
}
