# Post-mortems and the RSS feed

## Writing a post-mortem

After `api` was down for 40 minutes and the incident closed:

```bash
st -X PATCH $STATUS/v1/incidents/inc_… -d '{
  "postmortem": "Root cause: a config change disabled the connection pool.\nImpact: 40 min of 503s on the API.\nFollow-up:\n- config review in CI\n- alert on pool size"
}'
```

```json
{ "incident": { "id": "inc_…", "state": "closed", "postmortem": "Root cause: …", "postmortemAt": "2027-01-05T10:12:00.000Z", "…": "…" } }
```

- `write` role. Up to 20 000 characters of plain text; control characters are dropped and line breaks kept. It is escaped wherever it is shown: markdown appears as typed, HTML never runs. The route takes bodies up to 128 KiB even when `BODY_LIMIT` is smaller.
- The public page shows it under the incident in a "Post-mortem" fold, and `/status/summary.json` and the feed carry it, only once the incident is resolved. While it is open the console sees it, the public does not.
- `{"postmortem": null}` (or an empty text) clears it. Audit: `atc-status.incident.postmortem` with `set`/`cleared` and the length, never the text.

## The feed

```bash
curl -s $STATUS/feed.xml
```

```xml
<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Service status</title>
    <link>https://status.example.com/status</link>
    …
    <item>
      <title>Resolved: Shop API</title>
      <link>https://status.example.com/status</link>
      <guid isPermaLink="false">inc_…</guid>
      <pubDate>Tue, 05 Jan 2027 10:12:00 GMT</pubDate>
      <description>Down since 2027-01-05 09:20 UTC. …</description>
    </item>
  </channel>
</rss>
```

- Public, no key; `application/rss+xml`, `cache-control: public, max-age=60`, rendered at most once a minute.
- Items: the 20 latest incidents of public monitors (state, times, the latest written update, the post-mortem once resolved) and maintenance windows touching them (not ended, or ended within 30 days), newest change first. Names only; no URLs, monitor ids or error texts, as on the page.
- Item links point at `STATUS_PUBLIC_URL/status` (relative `/status` when that is not set). The page links the feed (`<link rel="alternate">` and the footer).

## Pitfalls

- A change shows in the feed within a minute, not at once.
- Through the gateway use `/status/feed.xml`: the gateway's route covers the `/status` prefix only. The page links that path.
