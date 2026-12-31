# Operational alerts

atc-status is the human alert hub. Services publish `ops.*` events to atc-webhook-out; a webhook-out subscription delivers them here, signed, and each becomes an alert.

```bash
ALERT_HOOK_SECRET=<32+ characters, the same secret as the webhook-out subscription>
```

Webhook-out side (a seed, or create the subscription through its API):

```bash
SUBSCRIPTION_SEEDS=alert-hub|http://status.internal:3018/v1/hooks/webhook-out|ops.*|<the same secret>
```

Delivery: `POST /v1/hooks/webhook-out` with the raw JSON body and `X-Webhook-Signature`. No API key. Answer `202 {"outcome":"alerted","id":"alr_..."}`.

Outcomes:
- `alerted`: a new alert; if `NOTIFY_URL` is set an e-mail goes to `ALERT_EMAILS` (`CRITICAL` or `WARNING` prefix).
- `repeated`: an alert of the same type and key is still unacknowledged; only `count` and `lastAt` grow, however long it stays open (no second e-mail). After the acknowledgement the next one is a new alert, e-mailed unless the previous one was raised less than `ALERT_DEDUPE_MIN` minutes ago (then `notifyError` says why it was not mailed).
- `ignored`: the event type does not start with `ops.`.

Critical: `ops.backup.failed`, `ops.backup.stale`, `ops.payments.outbox_dead`, `ops.payments.dispute_due`, `ops.payments.orphan_intent`, `ops.payments.webhook_silent`, `ops.scheduler.job_auto_disabled`. Every other `ops.*` event is a warning.

The key is what the event is about: the first of `subject`, `queue`, `subscription`, `source`, `job`, `id`, `name` in its data. A service that reports about many things names the thing in `subject`, as atc-payments does with a dispute's id: two disputes are two alerts.

```bash
curl -s -H "Authorization: Bearer $ADMIN" "$STATUS/v1/alerts?state=open"
curl -s -X POST -H "Authorization: Bearer $ADMIN" "$STATUS/v1/alerts/alr_.../ack"
```

After an acknowledgement the next event of that kind is a new alert and mails again.

Pitfalls:
- The signature is atc-webhook-out's `v2` tag over `POST`, `/v1/hooks/webhook-out` and the raw body (see atc-webhook-out's `examples/receiving.md` for the algorithm); a missing, bad or stale one (older than 5 minutes) answers `401 INVALID_SIGNATURE`; with no `ALERT_HOOK_SECRET` the hook answers `503 HOOK_DISABLED`.
- A failed e-mail keeps the alert and records `notifyError`; it is retried like an incident mail ([alerts.md](alerts.md)) and `notifyError` is cleared once it is out.
- Acknowledging does not stop the producer; fix the cause.
