# API keys and roles

```bash
STATUS_API_KEYS=atc-console:<64 hex>:admin,grafana:<64 hex>:read
```

| Role | Can |
|---|---|
| `read` | Monitors, checks, incidents, alerts, stats, metrics |
| `write` | `read` plus create and change monitors, check now, post incident updates, plan maintenance, acknowledge alerts |
| `readwrite` | The same as `write` (the default when the role is omitted) |
| `admin` | Everything: also delete monitors and windows, list and remove subscribers (addresses) |

The platform's one role scheme; a key without the role gets `403 FORBIDDEN` before its body is validated. The public page and JSON need no key.
