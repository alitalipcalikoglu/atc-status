# `atc-status` readiness contract

## Purpose
Uptime monitoring: HTTP checks of URLs (the platform's `/health` and `/ready` included), automatic
incidents, e-mail alerts through atc-notify and a public status page.

## Dependencies
`atc-notify` (optional, incident alerts, subscriber confirmation, incident and digest mail), per-monitor alert
webhooks (optional, receivers on `ALERT_WEBHOOK_ALLOWED_HOSTS`, signed, one attempt), `atc-audit` (optional,
audit events), `atc-webhook-out` (optional, `incident.*` events through a publish-role key,
best effort from a bounded in-memory queue). DNS monitors resolve through `DNS_SERVERS` (the
system's resolvers when empty). The monitored URLs are not
dependencies: an unreachable target is a failed check, never a failed service.

## Persistence
SQLite at `DB_PATH` (`./data/status.db`; Docker `/data/status.db`), WAL. Tables: `monitors`,
`checks` (kept `CHECK_RETENTION_DAYS`), `incidents` (closed ones kept `INCIDENT_RETENTION_DAYS`;
a partial unique index allows one open incident per monitor; optional post-mortem), `alerts`, `maintenance`
(recurrence, series links), `incident_updates`, `subscribers` (preferences, digest state, SHA-256 of an
unsubscribe token only), `subscriber_mails` (the subscriber mail queue), `settings` (the subscriber link
key when `SUBSCRIBER_LINK_SECRET` is not set). Migrations: 5 so far (v1 all tables, v2 the subscriber
notification columns, v3 recurring maintenance, TLS warning and alert routing columns, post-mortems,
subscriber preferences and the mail queue; right after it the stored plaintext unsubscribe tokens are
replaced by their SHA-256 in place, with `secure_delete`; v4 HMAC links only; v5 the operator alert queue
`alert_deliveries` and `incidents.told`, `failThreshold` 1 for heartbeats that had the old default 2, a covering index for uptime), by `user_version`, snapshot before upgrading, no
down migrations.

## Health / readiness
`/health` no I/O. `/ready` database ping cached 10 s; the body names the monitor count, checker
state and whether alerts are enabled. A failure answers `503 { status: 'unavailable', error: 'a dependency
is not ready' }` and logs the cause (never returned: the route needs no credentials).

## Graceful shutdown
`SIGTERM`: no new checks, the alert queue, the subscriber mail queue and the digest worker claim nothing
more, HTTP drains, running checks finish (each bounded by its timeout, at most 60 s) while the alerts and
subscriber mails in flight end (the longer of `NOTIFY_TIMEOUT_MS` and `ALERT_WEBHOOK_TIMEOUT_MS`; queued rows,
and the alert a last check queues, stay for the next start),
`publisher.close(publisherCloseMs)` drains the webhook-out events for at most one delivery timeout,
`audit.drain({ timeoutMs: AUDIT_DRAIN_MS })` (keeps delivering the buffered audit events with backoff until the buffer is empty or the budget is spent) → `audit.close()` (one last request per pending batch, no backoff; what still fails is lost and logged once), database closes. The force-exit budget is derived, not fixed: `Config.forceExitMs` = 60 000 (the
longest monitor timeout the schema allows) + max(`NOTIFY_TIMEOUT_MS` (10 000, also the bound when alerts are
off), `ALERT_WEBHOOK_TIMEOUT_MS` (5 000, also the bound when webhooks are off)) + `WEBHOOK_OUT_TIMEOUT_MS` (5 000, also the bound when events are off) + `AUDIT_DRAIN_MS` (5 000) +
5 000 margin = 85 000 ms by default; PM2 `kill_timeout` is 90 s and must stay above it
(`test/shutdown.test.js` checks the default and that the schema maximum and the budget agree). An
unhandled rejection runs the same steps and exits 1.

## Resource limits
`MAX_MONITORS` 500, `MAX_CONCURRENT` 8 checks, interval 10 s to 24 h, timeout 0.5-60 s (not more
than the interval), response bodies are drained and discarded (bounded by the timeout), `RATE_LIMIT_MAX` 600/min
per key, `BODY_LIMIT` 16 KiB.

## Timeouts
Per monitor `timeoutMs` for DNS, connect and response together. Alerts `NOTIFY_TIMEOUT_MS` 10 s; alert
webhooks `ALERT_WEBHOOK_TIMEOUT_MS` 5 s.

## Retry policy
None inside a check: a failed check counts, the next one runs at the next interval. Operator
alerts (e-mail and webhook) wait in `alert_deliveries` and are retried after 30 s, 1 and 5 minutes, then
every 15 minutes for up to 72 h; 400, 410, 413 and 422 end them at once, and a webhook receiver that answers any
other 3xx or 4xx (408, 425 and 429 aside) for an hour is given up. Recipients and URL come from the routing at send time;
a recovery goes to those who took the "down" alert (`incidents.told`, digests). Bounds per channel: 50 rows per
monitor or kind of platform alert, 1000 in all; the oldest row of the noisiest source makes room (`dropped`,
a log line and the subject's `notifyError`). At most 3 of the 4 senders work on webhooks. `notifyError` holds the latest
failure until a delivery succeeds. Subscriber mails are
retried from the queue after 1, 5, 15 and 60 minutes (five attempts; a 4xx other than 429 is dropped).

## Background work
Check loop (`TICK_MS`), retention (hourly), recurring maintenance (every minute: the next occurrence of
an ended window), operator alert and subscriber mail queues (polled every 5 s and on enqueue, 4 at once each), digest worker (every
minute, queues daily/weekly digests at `DIGEST_HOUR_UTC`).

## Idempotency
One open incident per monitor (enforced by the database). Alerts are
queued once per incident event and channel and carry `atc-status:<incident>:<opened|closed>:<digest of the recipients>` as the notify
`Idempotency-Key` header, so a retry after a lost answer mails once. Monitor PUT is
idempotent. Incident updates, maintenance creation and alert acks honour `Idempotency-Key` (core
`Idempotency`, 24 h, per API key and caller): a repeat replays the first 2xx answer.

## Backup / restore
The SQLite file. After a restore, monitors continue at their next due time; an incident open at
backup time closes at the next passing check.

## Metrics
`status_monitor_up{monitor}`, `status_check_latency_ms{monitor}`, `status_incident_open{monitor}`,
`status_subscriber_mail_pending`, `status_subscriber_mail_total{result}`, `status_alert_delivery_pending{channel}`,
`status_alert_delivery_total{result}` (`sent`, `retried`, `failed`, `dropped`, `obsolete` = nobody on the route any more; alert on a pending count that
does not drain, through a channel other than this service), `status_process_uptime_seconds`.

`audit_forward_enabled`, `audit_forward_events_total{result}`, `audit_forward_pending` and
`audit_forward_refused_status` cover audit forwarding (process-local, reset on restart):
alert on a rising `dropped`, a `pending` that does not drain or a non-zero `refused_status`.

## Logging / tracing

Request lines name the route (`req.url` is its pattern, with generated ids filled in), never the URL: no query string,
address, search term or token. Error texts lose credentials, path and query of URLs, e-mail addresses and quoted JSON
input (service-core `LogFields`).

Fastify request logs with request id and trace context, `authorization` redacted; incidents
opening and closing are logged.

## Security model
Bearer keys with the platform roles. Subscriber links carry an HMAC of the subscriber id
(`SUBSCRIBER_LINK_SECRET`, else a key in the database); no token is stored. Per-monitor alert webhooks
are https, allowlisted, public addresses by default, pinned, signed v2. Monitors created through the API pass the SSRF guard (https,
public addresses, optional host allowlist; the resolved address is pinned; no redirects).
Monitors from `MONITOR_SEEDS` are operator configuration and may be private. The public page and
JSON show public monitors by name only: no URLs, no error texts; the HTML has no scripts and a
strict CSP.

## Scaling model
**B — single-node stateful.** One process per SQLite file (`instances: 1`); two processes would
check every monitor twice.

## Known failure modes
- The checker host loses its network: every monitor fails and incidents open for all of them.
- atc-notify is down: operator alerts wait and are retried for 72 h; what opened and closed meanwhile sends
  the recovery mail alone.
- A slow target holds one of `MAX_CONCURRENT` slots for up to its timeout; others wait.
