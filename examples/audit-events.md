# Audit events

With `AUDIT_URL` and `AUDIT_API_KEY` set, monitor changes are forwarded with outcome `success`, or `denied` on 403:

| Action | Target | Meta |
|---|---|---|
| `atc-status.monitor.upsert` | monitor | `created`, `settings` (the request body; `alerts` reduced to `{ emails: <count>, webhook: <bool>, severity }`) |
| `atc-status.monitor.delete` | monitor | – |
| `atc-status.alert.ack` | alert | – |
| `atc-status.incident.update` | incident | status |
| `atc-status.maintenance.create` | maintenance | startsAt, endsAt |
| `atc-status.maintenance.update` | maintenance | fields (the names of the changed fields) |
| `atc-status.incident.postmortem` | incident | postmortem (`set`/`cleared`), length; never the text |
| `atc-status.subscriber.preferences` | subscriber | digest, monitors (count or `all`); actor none (the link token) |
| `atc-status.subscriber.unsubscribe` | subscriber | –; actor none (the link token) |
| `atc-status.maintenance.delete` | maintenance | – |
| `atc-status.subscriber.delete` | subscriber | – |

The actor is the API key id. Checks, check-now, incidents and reads are not audited (they are in the check and incident history).
