# Alerts

```bash
NOTIFY_URL=http://notify.internal:3001
NOTIFY_API_KEY=<a notify key>
ALERT_EMAILS=ops@example.com,oncall@example.com
ALERT_APP_NAME=Acme
```

When an incident opens, every address gets `DOWN: <monitor name>` with the failure count and cause; when it closes, `RECOVERED: <monitor name>` with how long it was down. Both use atc-notify's `generic` e-mail template with the idempotency key `atc-status:<incident>:opened|closed:<digest of the recipients>`, so a repeated send never mails twice.

The mail is queued in the database together with the incident. When atc-notify does not take it, the error shows in `notifyError` (`opened: email: atc-notify responded 503`) and the send is retried after 30 s, 1 and 5 minutes, then every 15 minutes for up to three days, also after a restart of atc-status; `notifyError` is cleared once it is out. If the incident ends while the DOWN mail is still waiting, only the RECOVERED mail goes out: it says how long the outage lasted. An answer that a repeat cannot change (400, 410, 413, 422) ends the delivery at once.

Who gets an alert is decided when it is sent, by the monitor's routing (and `ALERT_EMAILS`) at that moment: a removed recipient, a replaced webhook URL or a deleted monitor gets nothing more. That an incident is over goes only to those on the route who took its "down" alert; someone added during the incident never heard of it. If nobody did, because the incident ended while that alert was still waiting, the recovery goes to everybody on the route: it is the only news of the outage.

Pitfalls:
- `ALERT_EMAILS` is required when `NOTIFY_URL` is set.
- `status_alert_delivery_pending` counts what waits, per `channel`. At most 50 alerts of one monitor and 1000 in all wait per channel; to make room the oldest of the noisiest source is dropped (`status_alert_delivery_total{result="dropped"}`, a log line, and `notifyError`).
- A flapping target mails on every open and close; raise `failThreshold` for it.
