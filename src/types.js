/**
 * Shared JSDoc typedefs for the status service. No runtime exports.
 */

/** @typedef {'read'|'write'|'readwrite'|'admin'} KeyRole */

/**
 * @typedef {object} ApiKey
 * @property {string} id
 * @property {string} secret
 * @property {KeyRole} role
 */

/**
 * @typedef {object} Seed
 * @property {string} id    Becomes monitors `<id>-health` and `<id>-ready`.
 * @property {string} url   Base URL, no trailing slash.
 */

/**
 * @typedef {object} NotifyTarget
 * @property {string} url
 * @property {string} apiKey
 * @property {string[]} to
 * @property {string} appName
 * @property {number} timeoutMs
 */

/**
 * @typedef {object} Limits
 * @property {number} maxMonitors
 * @property {number} maxConcurrent        Checks running at the same time.
 * @property {number} seedIntervalSec      Interval of monitors created from MONITOR_SEEDS.
 * @property {number} checkRetentionDays
 * @property {number} incidentRetentionDays Closed incidents older than this are deleted.
 * @property {number} tickMs               How often due monitors are looked for.
 */

/**
 * @typedef {object} ConfigValues
 * @property {number} port
 * @property {string} host
 * @property {string} logLevel
 * @property {string[]} trustedProxies  Reverse proxies whose forwarding headers count (`TRUSTED_PROXIES`); [] = none.
 * @property {{ certPath: string, keyPath: string }|null} tls
 * @property {number} auditDrainMs  Budget for delivering the audit backlog at shutdown (`AUDIT_DRAIN_MS`).
 * @property {{ url: string, apiKey: string }|null} audit
 * @property {{ url: string, apiKey: string, timeoutMs: number }|null} webhookOut  atc-webhook-out target for events; null = off.
 * @property {number} bodyLimit
 * @property {string} dbPath
 * @property {string|undefined} dbBackupDir
 * @property {ApiKey[]} apiKeys
 * @property {number} rateLimitMax
 * @property {{ allowHttp: boolean, allowPrivate: boolean, allowedHosts: string[] }} target
 * @property {Seed[]} seeds
 * @property {NotifyTarget|null} notify
 * @property {{ url: string, intervalSec: number }|null} heartbeat  Dead man's switch: this URL is pinged on an interval; null = off.
 * @property {string|null} alertHookSecret  Signing secret of the webhook-out subscription that delivers ops.* events; null = hook disabled.
 * @property {number} alertDedupeMin  Repeats of the same alert inside this window raise a counter instead of another e-mail.
 * @property {Limits} limits
 * @property {{ title: string, cacheSec: number, publicUrl: string|null, maxSubscribers: number }} page
 * @property {string[]} dnsServers
 * @property {number} tlsWarnDays  TLS_WARN_DAYS: a certificate expiring within this many days makes a tls monitor `degraded`.
 * @property {AlertWebhook|null} alertWebhook  Per-monitor alert webhooks; null = off.
 * @property {number} digestHourUtc  DIGEST_HOUR_UTC: when daily and weekly (Monday) digests go out.
 * @property {string|null} subscriberLinkSecret  SUBSCRIBER_LINK_SECRET: HMAC key of subscriber links; null = a key kept in the database.
 */

/**
 * @typedef {object} MonitorRow
 * @property {string} id
 * @property {string} name
 * @property {string} description
 * @property {'http'|'tcp'|'tls'|'dns'|'heartbeat'} kind
 * @property {'A'|'AAAA'|'CNAME'|'MX'|'TXT'|'NS'|null} [dns_type]  dns only: the record type looked up.
 * @property {string} url              http: the URL; tcp and tls: https://host:port; heartbeat: empty.
 * @property {'GET'|'HEAD'} method
 * @property {string|null} expect_text  http: text the first KiB of the body must contain; dns: text one of the records must contain.
 * @property {number|null} warn_days    tls only: fail when the certificate expires within this many days.
 * @property {number|null} grace_sec    heartbeat only: how late a ping may be after its interval.
 * @property {string|null} ping_hash    heartbeat only: SHA-256 of the ping token.
 * @property {number|null} last_ping_at heartbeat only.
 * @property {number} interval_sec
 * @property {number} timeout_ms
 * @property {string} expect_status   JSON array of accepted status codes.
 * @property {number} fail_threshold
 * @property {number} public
 * @property {number} paused
 * @property {'env'|'api'} origin
 * @property {number} consecutive_failures
 * @property {number|null} last_check_at
 * @property {number|null} last_ok          1/0, null before the first check.
 * @property {number|null} last_status
 * @property {number|null} last_latency_ms
 * @property {string|null} last_error
 * @property {number} next_at
 * @property {string} created_by
 * @property {number} created_at
 * @property {number} updated_at
 * @property {string|null} [warning]          tls only: why the last passing check warns (the certificate expires soon); null = no warning.
 * @property {number|null} [cert_expires_at]  tls only: expiry of the certificate seen by the last check.
 * @property {string|null} [tls_alerted]      tls only: SHA-256 fingerprint of the certificate a `tls_expiring` alert was raised for.
 * @property {string|null} [alert_route]      JSON {@link AlertRoute}; null = the global recipients.
 */

/**
 * @typedef {object} AlertRoute
 * @property {string[]} emails          Recipients of this monitor's alerts; empty = ALERT_EMAILS.
 * @property {string|null} webhookUrl   Signed POST per alert (ALERT_WEBHOOK_SECRET); null = none.
 * @property {'all'|'down_only'} severity  `down_only`: only "down" alerts, no recovery or certificate warnings.
 */

/**
 * @typedef {object} CheckRow
 * @property {number} seq
 * @property {string} monitor
 * @property {number} at
 * @property {number} ok
 * @property {number|null} status
 * @property {number} latency_ms
 * @property {string|null} error
 */

/**
 * @typedef {object} IncidentRow
 * @property {string} id
 * @property {string} monitor
 * @property {number} opened_at
 * @property {number|null} closed_at
 * @property {string} cause
 * @property {string|null} [told]    JSON `{ email?: string[], webhook?: string[] }`: digests of who took the opening alert.
 * @property {string|null} last_error
 * @property {number} failures
 * @property {string|null} notify_error
 * @property {string|null} [postmortem]     Plain text, shown on the public page once the incident is closed.
 * @property {number|null} [postmortem_at]
 */

/**
 * @typedef {object} AlertRow
 * @property {string} id
 * @property {string} type
 * @property {string} dedupe_key
 * @property {'warning'|'critical'} severity
 * @property {string} title
 * @property {string} message
 * @property {string} data       JSON.
 * @property {string} source
 * @property {number} count
 * @property {number} first_at
 * @property {number} last_at
 * @property {number|null} acked_at
 * @property {string|null} acked_by
 * @property {string|null} notify_error
 */

/**
 * @typedef {object} CheckResult
 * @property {boolean} ok
 * @property {number|null} status
 * @property {number} latencyMs
 * @property {string|null} error
 * @property {string|null} [warning]          A passing check that still needs attention (tls: the certificate expires soon).
 * @property {number|null} [certExpiresAt]    tls: the certificate's expiry.
 * @property {string|null} [certFingerprint]  tls: SHA-256 fingerprint of the certificate.
 */

/** @typedef {import('fastify').FastifyBaseLogger} Logger */

export {};

/**
 * @typedef {object} MaintenanceRow
 * @property {string} id
 * @property {string} title
 * @property {string} message
 * @property {string|null} monitors   JSON array of monitor ids; null = every monitor.
 * @property {number} starts_at
 * @property {number} ends_at
 * @property {number} plan_starts_at      The times as planned: the next occurrence of a series follows them.
 * @property {number} plan_ends_at
 * @property {string} created_by
 * @property {number} created_at
 * @property {string|null} [recurrence]   JSON {@link Recurrence}; null = a one-off window.
 * @property {string|null} [series]       Id of the first window of a recurring series (its own id otherwise).
 * @property {number} [occurrence]        1 for the first window of a series.
 * @property {string|null} [next_id]      The next occurrence once created; '-' when the series is over.
 * @property {number|null} [updated_at]
 */

/**
 * @typedef {object} Recurrence
 * @property {'day'|'week'|'month'} every
 * @property {number} [count]   Total occurrences, the first included.
 * @property {string} [until]   ISO date-time; no occurrence starts after it.
 */

/**
 * @typedef {object} IncidentUpdateRow
 * @property {number} seq
 * @property {string} incident
 * @property {number} at
 * @property {'investigating'|'identified'|'monitoring'|'resolved'} status
 * @property {string} message
 * @property {string} by
 */

/**
 * @typedef {object} SubscriberRow
 * @property {string} id
 * @property {string} email
 * @property {string} token_hash
 * @property {number|null} token_at  When the confirmation mail was last sent.
 * @property {number|null} confirmed_at
 * @property {number} created_at
 * @property {string|null} monitors  JSON array of public monitor ids to hear about; null = all.
 * @property {'none'|'daily'|'weekly'} digest  `none`: a mail per incident; otherwise one summary per period instead.
 * @property {number|null} digest_at  When the last digest period was handled.
 */

/**
 * @typedef {object} SubscriberMailRow
 * @property {number} seq
 * @property {string} subscriber
 * @property {'incident'|'digest'} kind
 * @property {string} payload   JSON.
 * @property {string} idem_key
 * @property {number} attempts
 * @property {number} next_at
 * @property {number} created_at
 */

/**
 * @typedef {object} AlertDeliveryRow
 * @property {number} seq
 * @property {'email'|'webhook'} channel
 * @property {string} subject   The incident or alert it is about.
 * @property {'opened'|'closed'|'tls_expiring'|'alert'} event
 * @property {string} payload   JSON; no recipient and no URL, the route is looked up when it is sent.
 * @property {string} source    `monitor:<id>` or `alert:<type>`: what the queue bound counts by.
 * @property {string} idem_key
 * @property {number} attempts
 * @property {number|null} refused_at  Since when the receiver answers 4xx.
 * @property {number} next_at
 * @property {number} created_at
 */

/**
 * @typedef {object} AlertWebhook
 * @property {string} secret          ALERT_WEBHOOK_SECRET: signs every delivery (v2).
 * @property {readonly string[]} allowedHosts  ALERT_WEBHOOK_ALLOWED_HOSTS: exact host or parent domain.
 * @property {boolean} allowPrivate   ALERT_WEBHOOK_ALLOW_PRIVATE.
 * @property {boolean} allowHttp      ALLOW_INSECURE_URLS (a local install).
 * @property {number} timeoutMs       ALERT_WEBHOOK_TIMEOUT_MS.
 */
