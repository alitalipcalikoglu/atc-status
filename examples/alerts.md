# Alerts

```bash
NOTIFY_URL=http://notify.internal:3001
NOTIFY_API_KEY=<a notify key>
ALERT_EMAILS=ops@example.com,oncall@example.com
ALERT_APP_NAME=Acme
```

When an incident opens, every address gets `DOWN: <monitor name>` with the failure count and cause; when it closes, `RECOVERED: <monitor name>` with how long it was down. Both use atc-notify's `generic` e-mail template with the idempotency key `atc-status:<incident>:opened|closed`, so a repeated send never mails twice.

The mail is queued in the database together with the incident. When atc-notify does not take it, the error shows in `notifyError` (`opened: email: atc-notify responded 503`) and the send is retried after 30 s, 1 and 5 minutes, then every 15 minutes for up to three days, also after a restart of atc-status; `notifyError` is cleared once it is out. If the incident ends while the DOWN mail is still waiting, only the RECOVERED mail goes out: it says how long the outage lasted. An answer that a repeat cannot change (400, 410, 413, 422) ends the delivery at once.

Pitfalls:
- `ALERT_EMAILS` is required when `NOTIFY_URL` is set.
- `status_alert_delivery_pending` counts what waits; at most 1000 alerts do, further ones are dropped (`status_alert_delivery_total{result="dropped"}`) and noted in `notifyError`.
- A flapping target mails on every open and close; raise `failThreshold` for it.
