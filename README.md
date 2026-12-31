# atc-status

Uptime monitoring for the platform and anything else with a URL. HTTP checks on an interval with expected statuses and timeouts, automatic incidents (opened after N failures in a row, closed by the first passing check), e-mail alerts through atc-notify, uptime and latency history, and a public status page (HTML and JSON) that shows public monitors by name only. The `/health` and `/ready` of every service come from one variable. HTTP only.

Runtime dependencies: `fastify`, `@fastify/rate-limit`, `@atc-web/atc-service-core`. Storage is SQLite via `node:sqlite` (Node 22.13+).

## Run

```bash
cp .env.example .env        # set STATUS_API_KEYS (and MONITOR_SEEDS)
npm ci
npm run dev
```

Production: `npm ci --omit=dev && pm2 start ecosystem.config.cjs`, or `docker build -t atc-status . && docker run -p 3018:3018 -v atc-status-data:/data --env-file .env atc-status`.

Tests and type check: `npm test`, `npm run typecheck`.

## Model

- **Monitor**: id, name, `kind`, target, `intervalSec`, `timeoutMs`, `failThreshold`, `public`, `paused`, `alerts` (its own routing); `origin` `api` or `env` (from `MONITOR_SEEDS`). Kinds: `http` (`GET`/`HEAD`, `expectStatus`, optional `expectText`), `tcp` (port accepts a connection; the port defaults to 80 for `http://`, 443 for `https://`), `tls` (valid, unexpired certificate; one expiring within `warnDays`, `TLS_WARN_DAYS` by default, is a warning), `heartbeat` (a job pings `/v1/ping/:id/:token` within `intervalSec` plus `graceSec`).
- **Check**: one probe by kind; passes within the timeout. Redirects are not followed.
- **State**: `up`, `degraded` (failing below the threshold, or a TLS certificate expiring soon), `down` (open incident), `unknown`, `paused`, `maintenance`.
- **Incident**: opened by `failThreshold` failed checks in a row, one per monitor at most, closed by the first passing check; alerts on open and close by the monitor's routing; an optional post-mortem shown once resolved.
- **Uptime**: 24 h and 7 d from the checks, 30 d from incident durations; both leave out the time the monitor spent in its maintenance windows.
- **Maintenance window**: one-off or recurring (`every` day, week or month, optional `count`/`until`); while active, failures open no incident.

## API

| Method | Path | Role | Purpose |
|---|---|---|---|
| GET | `/health`, `/ready`, `/v1/info` | none | Probes, identity |
| GET | `/status`, `/status/summary.json` | none | Public status page and its data |
| GET | `/metrics` | read | Prometheus text |
| GET | `/v1/monitors` | read | Monitors with state, last check, 24 h uptime |
| PUT / GET / DELETE | `/v1/monitors/:id` | write / read / admin | Create or change (with `alerts` routing); detail with 24 h, 7 d, 30 d uptime and the open incident; delete. 30 d is measured from incident durations (`basis: "incidents"`), 24 h and 7 d from the checks; maintenance time is left out of all three |
| POST | `/v1/monitors/:id/check` | write | Check now |
| GET | `/v1/monitors/:id/checks` | read | Check history, cursor paging |
| GET | `/v1/incidents`, `/v1/incidents/:id` | read | Incidents by monitor and state |
| PATCH | `/v1/incidents/:id` | write | Set or clear the post-mortem (`postmortem`, plain text, at most 20 000 characters) |
| GET / POST | `/v1/ping/:id/:token` | token | Heartbeat of a monitored job |
| POST | `/v1/hooks/webhook-out` | signature | atc-webhook-out delivery; `ops.*` events become alerts |
| GET | `/v1/alerts` | read | Operational alerts by state |
| POST | `/v1/alerts/:id/ack` | write | Acknowledge an alert |
| POST | `/v1/incidents/:id/updates` | write | Written update (`investigating`, `identified`, `monitoring`, `resolved`); `resolved` closes an open incident |
| GET / POST | `/v1/maintenance` | read / write | Windows as `{ items, nextCursor }` with `?state=current\|upcoming\|past`, `limit`, `cursor`; plan one (optional `recurrence`) |
| PATCH | `/v1/maintenance/:id` | write | Change a window that has not ended (`title`, `message`, `monitors`, `startsAt`, `endsAt`, `recurrence`); `endsAt` in the past ends an active window now |
| DELETE | `/v1/maintenance/:id` | admin | Cancel a window (and its series) |
| GET | `/v1/subscribers` | admin | Status page subscribers (`limit`, `cursor`) and totals |
| DELETE | `/v1/subscribers/:id` | admin | Remove a subscriber |
| POST | `/status/subscribe` | none | Subscription form of the public page (double opt-in) |
| GET / POST | `/status/subscribe/:token`, `/status/unsubscribe/:token` | link | Confirm; leave the list (GET shows a button, POST acts) |
| GET / POST | `/status/preferences/:token` | link | Subscriber preferences: services to follow, a mail per incident or a daily/weekly digest. `POST` takes the page's form (answers HTML) or JSON `{ monitors?, digest? }` (answers `{ id, monitors, digest }`) |
| GET | `/feed.xml`, `/status/feed.xml` | none | RSS 2.0 of incidents and maintenance on public monitors (cached 60 s); the second path is under the gateway's `/status` route |
| GET | `/v1/stats` | read | Monitors by state, open and recent incidents |

Errors: `{ "error": { "code", "message" } }` — `VALIDATION_FAILED`, `INVALID_ARGUMENT`, `INVALID_CURSOR`, `TARGET_NOT_ALLOWED` (400); `UNAUTHORIZED`, `INVALID_SIGNATURE` (401); `FORBIDDEN` (403); `MONITOR_NOT_FOUND`, `INCIDENT_NOT_FOUND`, `ALERT_NOT_FOUND`, `MAINTENANCE_NOT_FOUND`, `SUBSCRIBER_NOT_FOUND`, `NOT_FOUND` (404); `INVALID_STATE`, `LIMIT_EXCEEDED`, `IDEMPOTENCY_MISMATCH`, `IDEMPOTENCY_IN_PROGRESS` (409); `RATE_LIMITED` (429); `HOOK_DISABLED`, `SUBSCRIPTIONS_DISABLED` (503). Full contract: [openapi.yaml](openapi.yaml).

## Conventions

- Lists answer `{ items, nextCursor }`; pass `nextCursor` back as `cursor`. Cursors are opaque; one that was not issued by that list is `400 INVALID_CURSOR` on every list. Monitors are a complete list (`nextCursor: null`); maintenance pages by state; incidents, alerts and subscribers page newest first. Incidents, alerts, maintenance windows and subscribers have `<prefix>_<time><random>` ids (the platform's one id format); monitor ids are natural keys.
- Incident updates, maintenance creation and alert acks honour `Idempotency-Key`: a repeat with the same key (per API key and caller — the console's `X-Actor` counts — for 24 h) replays the first 2xx answer with `Idempotent-Replayed: true`; another body is `409 IDEMPOTENCY_MISMATCH`. Monitor PUT is never cached because it can return a ping token.

## Maintenance, uptime and post-mortems

- `PATCH /v1/maintenance/:id` changes a window that has not ended; ended windows are history (`409 INVALID_STATE`). Setting `endsAt` at or before now on an active window ends it now and keeps it, unlike `DELETE`, which removes it (its time counts toward uptime again).
- `recurrence: { every: 'day'|'week'|'month', count?, until? }`: when a window ends (checked every minute) its next occurrence is created with the same length, title, note and monitors. `count` is the total number of occurrences; no occurrence starts after `until`. Occurrences missed while the service was down are skipped. Monthly windows keep their day, on the month's last day when it is shorter. A window may not last longer than its period. Deleting a recurring window ends the series; `recurrence: null` makes the window the last one.
- Uptime leaves out the time a monitor spent inside its maintenance windows (windows listing other monitors do not count). 30 d is measured from incident durations, so it no longer depends on `CHECK_RETENTION_DAYS`.
- `PATCH /v1/incidents/:id { postmortem }`: plain text, up to 20 000 characters, control characters dropped, line breaks kept, escaped everywhere (markdown shows as typed). The public page, its JSON and the feed show it once the incident is resolved.
- `GET /feed.xml` (also `/status/feed.xml`, reachable through the gateway's `/status` route): RSS 2.0 of the 20 latest incidents of public monitors and maintenance windows touching them (names only, no URLs or error texts), hand-written XML with every value escaped, rendered at most once a minute (`cache-control: public, max-age=60`). Item links point at `STATUS_PUBLIC_URL/status`.

## TLS warnings and alert routing

- A `tls` monitor whose certificate expires within its `warnDays` (`TLS_WARN_DAYS`, 14, when it sets none) passes with a warning: the monitor is `degraded`, the public page shows "Certificate expires soon", and one `tls_expiring` alert is raised per certificate (by SHA-256 fingerprint; a renewed certificate starts over). An expired or invalid certificate fails the check as before.
- `alerts: { emails, webhookUrl, severity }` on a monitor routes its incident and certificate alerts: `emails` replace `ALERT_EMAILS` (empty = `ALERT_EMAILS`), `webhookUrl` gets a signed POST per alert, `severity: 'down_only'` keeps only the "down" alert. `alerts: null` goes back to the global recipients. The e-mail and the webhook go out at the same time; a failure is shown in the incident's `notifyError` until a retry succeeds.
- Alerts are queued in the database together with the incident, so an outage of atc-notify or a restart loses none: a failed delivery is retried after 30 s, 1 and 5 minutes, then every 15 minutes for up to three days (an answer that says the request itself is wrong ends it at once). Each incident event leaves once per channel, in order; an incident that ended while its "down" mail was still waiting sends the recovery mail alone. Who gets an alert is decided when it is sent, by the monitor's routing (and `ALERT_EMAILS`) at that moment: a removed recipient, a replaced webhook URL or a deleted monitor gets nothing more. That an incident is over goes only to those on the route who took its "down" alert; someone added during the incident never heard of it. If nobody did, because the incident ended while that alert was still waiting, the recovery goes to everybody on the route: it is the only news of the outage. At most 50 alerts wait per monitor (or kind of platform alert) and channel and 1000 per channel; beyond that the oldest of the noisiest source is dropped. A webhook receiver that answers 4xx for an hour is given up.
- Webhooks need `ALERT_WEBHOOK_SECRET` and `ALERT_WEBHOOK_ALLOWED_HOSTS`; the receiver must be https (http only with `ALLOW_INSECURE_URLS=true`) on a listed host and a public address (`ALERT_WEBHOOK_ALLOW_PRIVATE=true` for an internal one). The body is JSON (`type`: `incident.opened`, `incident.closed`, `monitor.tls_expiring`; `monitor`; `incident` or `certificate`; `at`), signed as `X-Webhook-Signature: t=<unix>,v2=<hex>` over `"<t>.POST\n<path?query>\n<body>"` like atc-webhook-out deliveries, with an `Idempotency-Key` that stays the same over retries.
- Platform alerts (`ops.*`): while an alert is unacknowledged, repeats only raise its counter (no second e-mail, however long it stays open). After the acknowledgement the next repeat is a new alert, e-mailed unless the previous one of that type and key was raised less than `ALERT_DEDUPE_MIN` ago.

## Subscribers

- Double opt-in as before. Every subscriber mail links to `/status/preferences/<token>` and `/status/unsubscribe/<token>`. A subscriber picks the public services to follow (none ticked = all) and `digest`: `none` (a mail per incident), `daily` or `weekly` (one summary per period instead, at `DIGEST_HOUR_UTC`, weekly on Mondays; nothing to report = no mail).
- Link tokens are `<subscriber id>.<HMAC>` with `SUBSCRIBER_LINK_SECRET` (or a random key kept in the database when it is not set); no token is stored. Changing the secret invalidates the links already mailed.
- Subscriber mails go through a queue in the database, apart from the checks: an incident queues one row per subscriber who wants it, up to four are sent at once, failures are retried with backoff (1, 5, 15, 60 min; five attempts), a 4xx other than 429 is dropped. A mail waits for the earlier ones about the same incident, so "resolved" never arrives before "outage". The queue survives a restart.

## Examples

Monitors, seeded monitors, incidents, alerts, the status page and the gateway route, the SSRF guard, maintenance and recurring windows, post-mortems and the feed, alert routing and TLS warnings, subscriber preferences and digests: [examples/README.md](examples/README.md).

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `PORT`, `HOST` | `3018`, `0.0.0.0` | Listen address |
| `STATUS_API_KEYS` | required | `id:secret[:role]`; the platform roles `read`, `write`, `readwrite` (default), `admin`: `write` creates and changes monitors, checks now, posts updates, plans maintenance and acknowledges alerts; `admin` alone deletes and handles subscribers. A key without the role gets `403 FORBIDDEN` before the body is validated |
| `MONITOR_SEEDS`, `SEED_INTERVAL_SEC` | empty, `60` | `id=baseUrl,…` → `<id>-health` and `<id>-ready` monitors |
| `TARGET_ALLOW_HTTP`, `TARGET_ALLOW_PRIVATE`, `TARGET_ALLOWED_HOSTS` | `false`, `false`, empty | SSRF guard for API monitors; link-local and cloud metadata addresses are refused in every case |
| `MAX_MONITORS`, `MAX_CONCURRENT`, `TICK_MS` | `500`, `8`, `1000` | |
| `CHECK_RETENTION_DAYS`, `INCIDENT_RETENTION_DAYS` | `14`, `365` | |
| `STATUS_PAGE_TITLE`, `STATUS_PAGE_CACHE_SEC` | `Service status`, `15` | Public page |
| `STATUS_PUBLIC_URL` | empty | Where the public page is reachable; with atc-notify configured it turns on e-mail subscriptions (links in mails point here) |
| `MAX_SUBSCRIBERS` | `2000` | Confirmed subscribers allowed (0 turns subscriptions off); unconfirmed sign-ups do not count and are dropped after two hours |
| `DNS_SERVERS` | empty | Resolvers for `dns` monitors, e.g. `1.1.1.1,8.8.8.8`; the system's when empty |
| `NOTIFY_URL`, `NOTIFY_API_KEY`, `ALERT_EMAILS`, `ALERT_APP_NAME`, `NOTIFY_TIMEOUT_MS` | empty, empty, empty, `atc-web`, `10000` | Alerts (URL and key both or neither; recipients required with them) |
| `HEARTBEAT_URL`, `HEARTBEAT_INTERVAL_SEC` | empty, `60` | Dead man's switch: this service GETs the URL on an interval (a healthchecks-style monitor on another host alerts when the pings stop) |
| `ALERT_HOOK_SECRET`, `ALERT_DEDUPE_MIN` | empty, `15` | Signing secret (>= 32 chars) of the webhook-out subscription that delivers `ops.*` events; empty disables the hook. Repeats of an unacknowledged alert are counted, never mailed again; after an acknowledgement a new alert is mailed unless the previous one was raised less than `ALERT_DEDUPE_MIN` minutes ago. The hook answers at most 300 requests a minute per address |
| `TLS_WARN_DAYS` | `14` | A `tls` monitor without its own `warnDays` is `degraded` (and raises `tls_expiring` once per certificate) when the certificate expires within this many days (1-365) |
| `ALERT_WEBHOOK_SECRET`, `ALERT_WEBHOOK_ALLOWED_HOSTS` | empty, empty | Per-monitor alert webhooks: signing secret (>= 32 chars) and the receiver hosts a monitor may name (exact host or parent domain; required with the secret). Empty secret = monitors cannot set `webhookUrl` |
| `ALERT_WEBHOOK_ALLOW_PRIVATE`, `ALERT_WEBHOOK_TIMEOUT_MS` | `false`, `5000` | Receivers on private or loopback addresses (never link-local or cloud metadata ones); timeout per delivery, address lookup included (500-30 000) |
| `DIGEST_HOUR_UTC` | `8` | Hour (0-23, UTC) the daily digests go out, and the weekly ones on Mondays |
| `SUBSCRIBER_LINK_SECRET` | empty | HMAC key (>= 32 chars) of the links in subscriber mails. Empty: a random key kept in the database (a copy of the database can then mint links; set this to keep the key out of it). Changing it invalidates mailed links |
| `DB_PATH`, `DB_BACKUP_DIR`, `BODY_LIMIT`, `RATE_LIMIT_MAX` | `./data/status.db`, –, `16384`, `600` | |
| `TRUSTED_PROXIES` | empty | Reverse proxies whose `X-Forwarded-*` headers count: addresses and CIDR ranges, comma separated, no host names. The client is the first unlisted address in `X-Forwarded-For`, from the right; any other peer's forwarding headers are ignored. Behind atc-gateway the address it connects from (`127.0.0.1,::1` on one host), never a range clients connect from. An unusable entry, or a leftover `TRUST_PROXY` or `TRUST_PROXY_HOPS`, stops the start |
| `TLS_CERT_PATH`, `TLS_KEY_PATH`, `LOG_LEVEL` | | As in every service |
| `WEBHOOK_OUT_URL`, `WEBHOOK_OUT_API_KEY`, `WEBHOOK_OUT_TIMEOUT_MS` | empty, empty, `5000` | Publish events to atc-webhook-out (URL and key both or neither; `https`, `http` only with `ALLOW_INSECURE_URLS=true`; a `publish` key) |
| `AUDIT_URL`, `AUDIT_API_KEY` | empty | Forward audit events (both or neither) |
| `AUDIT_DRAIN_MS` | `5000` | Shutdown budget for delivering the audit backlog (`30s` and the other duration forms are accepted). The force-exit budget is 60 000 (longest monitor timeout) + max(`NOTIFY_TIMEOUT_MS`, `ALERT_WEBHOOK_TIMEOUT_MS`) + `WEBHOOK_OUT_TIMEOUT_MS` + `AUDIT_DRAIN_MS` + 5 000 (85 000 ms by default); PM2 `kill_timeout` (90 000) must exceed it, see [docs/READINESS.md](docs/READINESS.md) |

## Breaking changes

- 1.49: `WEBHOOK_OUT_URL` must be `https`, like the other outbound URLs; an `http` one stops the start unless `ALLOW_INSECURE_URLS=true`.
- 1.42: every paged list (`/v1/monitors/:id/checks`, `/v1/incidents`, `/v1/alerts`, `/v1/maintenance`, `/v1/subscribers`) takes an opaque `cursor` (the `nextCursor` it issued); the readable forms (`<seq>`, `<ms>~<id>`, `<subscriber id>`) are refused with `400 INVALID_CURSOR`.
- 1.42: `PATCH /v1/subscribers/:token/preferences` is removed; the JSON form is `POST /status/preferences/:token` with `Content-Type: application/json` (same body and answer), reachable through the gateway's public `/status` route.
- 1.42: subscriber links mailed before 1.41 (random tokens) no longer work; schema v4 removes the stored unsubscribe hashes. Only `<subscriber id>.<HMAC>` links open.

- 1.41: `GET /v1/maintenance` answers `{ items, nextCursor }` with `?state=current|upcoming|past` (default: every window, newest start first); the `{ current, past }` shape is removed. A client that read `current`/`past` must ask for `state=current` and `state=upcoming` (the old `current` held both) and `state=past`.
- 1.41: a `tls` monitor whose certificate expires within `warnDays` no longer fails its check or opens an incident: it is `degraded` and raises one `tls_expiring` alert per certificate. Expired and invalid certificates still fail. A new tls monitor without `warnDays` stores none and follows `TLS_WARN_DAYS`.
- 1.41: links in subscriber mails are `<subscriber id>.<HMAC>`; the unsubscribe token is no longer stored. Schema v3 replaces stored tokens with their SHA-256, so links mailed before the upgrade keep working. Subscriber mails carry a preferences link and their `Idempotency-Key` is `atc-status:<incident>:<event>:<subscriber id>`.
- 1.41: an unacknowledged `ops.*` alert is no longer mailed again every `ALERT_DEDUPE_MIN`; repeats only raise its counter until it is acknowledged.

- 1.34: API keys use the platform roles `read`, `write`, `readwrite` (default when the role is omitted; a key without a role was rejected before) and `admin`. Creating and changing monitors, checking now, incident updates, planning maintenance and acknowledging alerts now need `write`; deleting and the subscriber routes still need `admin`. Existing `read` and `admin` keys keep working unchanged.
- 1.34: `/v1/hooks/webhook-out` verifies atc-webhook-out's `v2` signature, which covers the method, the request path and the body; `v1` deliveries (webhook-out before 1.34) are refused with `401 INVALID_SIGNATURE` (was 400). A disabled hook answers `503 HOOK_DISABLED` (documented as 404 before; the code always answered 503).
- 1.34: `STATUS_PUBLIC_URL`, `HEARTBEAT_URL` and `NOTIFY_URL` must be `https`; set `ALLOW_INSECURE_URLS=true` for a local `http` install. Monitor targets (`MONITOR_SEEDS`, `PUT /v1/monitors/:id`) are the things being watched and keep accepting `http`. `PORT=0` is refused unless `ALLOW_EPHEMERAL_PORT=true` (tests only).

## Security notes

- Monitors created through the API pass the SSRF guard: https and public addresses by default, optional host allowlist, the resolved address is pinned, redirects are never followed.
- The public page and JSON show public monitors by name only; no URLs, ids or error texts. The HTML has no scripts and a strict CSP; every value is escaped.
- Monitor URLs are visible to every key (`read` included); do not put secrets in them.

## Code layout

```
src/
  application.js            composition root, check loop, retention, lifecycle
  config.js, db.js, types.js
  domain/status-service.js  monitors, seeding, due checks, incident rules, maintenance, uptime, public summary, feed entries
  domain/maintenance-calendar.js  recurrence and maintenance span arithmetic
  domain/subscriber-links.js      HMAC link tokens of subscriber mails
  domain/subscriber-mailer.js     the subscriber mail queue (SQLite-backed, apart from the checks)
  domain/digest-worker.js         daily and weekly subscriber digests
  net/monitor-alerts.js     per-monitor alert routing (e-mail, signed webhook)
  http/feed.js              RSS 2.0, hand-written and escaped
  store/status-store.js     SQLite statements
  net/checker.js            one HTTP check (guard, pinned address, timeout)
  net/notifier.js           incident e-mails through atc-notify
  http/                     StatusApi routes, StatusPage (HTML), ApiKeyAuth, Schemas, Views
test/                       node:test suites
```

## Out of scope by design

- ICMP checks (raw sockets need extra privileges); keyword checks beyond the first KiB of a body; checks from several regions (needs a second host).
- Subscriber channels other than e-mail (SMS, chat).
- Recurrence beyond every day, week or month (no cron rules); occurrences are created one at a time, when the previous one ends.
- Alert channels other than e-mail.

## Events

With `WEBHOOK_OUT_URL` set, an opened or closed incident publishes `incident.opened` or `incident.closed` (id, monitor, name, cause, failures; no URL, no error text), and a certificate expiring soon publishes `monitor.tls_expiring` (monitor, name, expiresAt). Best effort; see [examples/events.md](examples/events.md). The alert hub (`/v1/hooks/webhook-out`) is the receiving side for `ops.*` events, see [examples/operational-alerts.md](examples/operational-alerts.md).

## Audit events

With `AUDIT_URL` and `AUDIT_API_KEY` set, `atc-status.monitor.upsert` (meta: created, settings with alert recipients and the webhook URL reduced to counts and flags), `atc-status.monitor.delete`, `atc-status.incident.update`, `atc-status.incident.postmortem` (meta: set or cleared, length; never the text), `atc-status.maintenance.create`, `atc-status.maintenance.update` (meta: changed field names), `atc-status.maintenance.delete`, `atc-status.alert.ack`, `atc-status.subscriber.delete`, `atc-status.subscriber.preferences` (meta: digest, monitor count) and `atc-status.subscriber.unsubscribe` are forwarded with `success`, or `denied` on 403. Details: [examples/audit-events.md](examples/audit-events.md).

## Scaling model

**B — single-node stateful.** One process per SQLite file; two would check every monitor twice. See [docs/READINESS.md](docs/READINESS.md).

## Observability

Request logs with request id and trace context; incident open/close log lines; `/metrics` (up, latency, open incident per monitor; `status_subscriber_mail_pending`, `status_subscriber_mail_total{result="sent|retried|failed"}`, `status_alert_delivery_pending{channel}`, `status_alert_delivery_total{result="sent|retried|failed|dropped|obsolete"}`); `/v1/stats`; `/ready`.

Event publishing is observable as `events_publish_enabled`, `events_publish_total{result="published|sent|dropped|failed"}` and `events_publish_pending`.

Audit forwarding is observable too: `audit_forward_enabled`, `audit_forward_events_total{result="recorded|sent|dropped|failed"}`, `audit_forward_pending` and `audit_forward_refused_status` (the HTTP status with which the audit service currently refuses this one, for example 401 for a wrong key; 0 = none). A rising `dropped`, a `pending` that does not drain or a non-zero `refused_status` means audit events are being lost or delayed; alert on it.

## Backup / restore

The SQLite file at `DB_PATH` (atc-backup can copy it). After a restore, monitors continue at their next due time and open incidents close at the next passing check.

## License

MIT, see [LICENSE](LICENSE).
