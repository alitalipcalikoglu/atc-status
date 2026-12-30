# TLS expiry warnings and per-monitor alert routing

## A certificate that expires soon

```bash
st -X PUT $STATUS/v1/monitors/shop-cert -d '{ "kind": "tls", "name": "Shop certificate", "url": "https://shop.example.com", "intervalSec": 3600, "public": true }'
```

With no `warnDays`, `TLS_WARN_DAYS` (14) applies. When the certificate has 9 days left, the check passes but:

```json
{ "monitor": { "id": "shop-cert", "state": "degraded", "warning": "certificate expires in 9 days", "certExpiresAt": "2027-01-14T23:59:59.000Z", "…": "…" } }
```

- The public page shows the service as degraded with "Certificate expires soon" (`warning: "tls_expiring"` in the JSON); no incident opens.
- One `tls_expiring` alert (severity `warning`) is raised for that certificate, by its SHA-256 fingerprint, and delivered by the monitor's routing; webhook-out gets `monitor.tls_expiring`. Later checks of the same certificate raise nothing more. A renewed certificate that again expires soon is a new alert.
- An expired or untrusted certificate fails the check and opens an incident as before.

## Routing a monitor's alerts

```bash
st -X PUT $STATUS/v1/monitors/shop-api -d '{
  "alerts": { "emails": ["shop-team@example.com"], "webhookUrl": "https://hooks.example.com/status?team=shop", "severity": "all" }
}'
```

- `emails` replace `ALERT_EMAILS` for this monitor (at most 10; empty list = `ALERT_EMAILS`). `"alerts": null` goes back to the global recipients.
- `severity: "down_only"` sends only the "down" alert: no recovery mail, no certificate warning.
- E-mail and webhook go out at the same time. A failure lands in the incident's `notifyError`, e.g. `opened: webhook: receiver responded 500`, and that channel is retried on its own ([alerts.md](alerts.md)) until it succeeds.

## The webhook

Needs `ALERT_WEBHOOK_SECRET` (>= 32 chars) and `ALERT_WEBHOOK_ALLOWED_HOSTS=hooks.example.com`. A URL on another host, a non-https URL (unless `ALLOW_INSECURE_URLS=true`) or any URL while the secret is unset is `400 TARGET_NOT_ALLOWED`. The resolved address must be public unless `ALERT_WEBHOOK_ALLOW_PRIVATE=true`; it is pinned, redirects are not followed, `ALERT_WEBHOOK_TIMEOUT_MS` (5 s) bounds an attempt. A failed delivery is retried after 30 s, 1 and 5 minutes, then every 15 minutes for up to three days with the same body and `Idempotency-Key` (the signature is made anew); `400`, `410`, `413` and `422` end it, and so does any other 4xx (or a redirect) that the receiver keeps answering for an hour; `408`, `425` and `429` count as "later". The URL is the one set when the attempt is made; a URL set during an incident gets no `incident.closed` for it, unless `incident.opened` never went out. The alerts of one incident arrive in order.

```http
POST /status?team=shop HTTP/1.1
Content-Type: application/json
X-Webhook-Signature: t=1798000000,v2=5f0c…
Idempotency-Key: atc-status:shop-api:opened:inc_…

{"type":"incident.opened","at":"2027-01-05T09:20:00.000Z","monitor":{"id":"shop-api","name":"Shop API","kind":"http"},"incident":{"id":"inc_…","openedAt":"…","closedAt":null,"cause":"unexpected status 503","failures":2}}
```

`type` is `incident.opened`, `incident.closed` or `monitor.tls_expiring` (with `certificate: { expiresAt, warning }` instead of `incident`). Verify like an atc-webhook-out delivery: `HMAC-SHA256(secret, "<t>.POST\n/status?team=shop\n<raw body>")` in hex equals `v2`, and `t` is within 5 minutes.

## Pitfalls

- The audit event of the monitor change carries only counts and flags of `alerts`, never the addresses or the URL; the monitor itself shows the URL to every `read` key, so do not put long-lived secrets in it.
- A raised `ALERT_WEBHOOK_TIMEOUT_MS` above `NOTIFY_TIMEOUT_MS` raises the shutdown budget; keep PM2 `kill_timeout` above `Config.forceExitMs`.
