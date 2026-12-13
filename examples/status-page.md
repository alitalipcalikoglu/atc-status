# Public status page

No key needed:

```bash
curl -s $STATUS/status              # HTML
curl -s $STATUS/status/summary.json
```

```json
{ "title": "Service status", "overall": "operational", "updatedAt": "2026-10-14T10:00:00.000Z",
  "monitors": [{ "name": "atc-auth ready", "state": "up", "uptime24h": 100, "uptime7d": 99.95, "latencyMs": 4, "checkedAt": "2026-10-14T09:59:41.000Z" }],
  "incidents": [{ "monitor": "atc-auth ready", "openedAt": "2026-10-13T22:10:00.000Z", "closedAt": "2026-10-13T22:12:00.000Z", "durationSec": 120 }] }
```

Only monitors with `public: true` appear, by name. URLs, ids and error texts are never shown. `overall` is `outage` when any public monitor is down, `degraded` when one failed its last check or has a certificate that expires soon (`warning: "tls_expiring"`, shown as "Certificate expires soon"), otherwise `operational`. A resolved incident carries its `postmortem` (see [postmortem-and-feed.md](postmortem-and-feed.md)). The HTML has no scripts, a strict Content-Security-Policy, follows the reader's light or dark preference and works at phone width. Both are cached for `STATUS_PAGE_CACHE_SEC` (15 s) in the service and in `Cache-Control`; the JSON allows any origin.

Through the gateway (`routes.json`):

```json
{ "id": "status-page", "pathPrefix": "/status", "upstreams": ["http://127.0.0.1:3018"], "methods": ["GET", "HEAD", "POST", "OPTIONS"], "rateLimit": 600, "bodyLimit": 4096 }
```

Under that prefix the service serves the page, `/status/summary.json`, the RSS feed (`/status/feed.xml`, the same as `/feed.xml`), the subscription form (`POST /status/subscribe`), the confirm and unsubscribe links (`GET`/`POST /status/(un)subscribe/:token`) and the subscriber preferences form (`GET`/`POST /status/preferences/:token`); nothing else of the service is reachable through it (`PATCH /v1/subscribers/:token/preferences` is not: the form covers the public flow). `POST` is needed for the subscription flow (see [subscriptions.md](subscriptions.md)); the small `bodyLimit` fits the form. `STATUS_PUBLIC_URL` is the gateway's public origin, because the links in the mails are built as `STATUS_PUBLIC_URL` + `/status/...`. The stack's `setup` writes this route.

Pitfalls:
- The page title comes from `STATUS_PAGE_TITLE`; monitor names are what the public sees, so name them for customers.
