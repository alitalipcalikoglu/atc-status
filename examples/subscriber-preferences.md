# Subscriber preferences and digests

## What a subscriber can choose

Every subscriber mail ends with two links:

```
Choose services or a daily or weekly summary: https://status.example.com/status/preferences/sub_mxa1b2c3d4e5f60718293a4b5c.Q2h…
Unsubscribe: https://status.example.com/status/unsubscribe/sub_mxa1b2c3d4e5f60718293a4b5c.Q2h…
```

The preferences page lists the public services by name with check boxes (none ticked = all) and three choices:

- **An e-mail for every incident** (`digest: none`, the default): a mail when a followed service goes down and when it recovers.
- **One summary a day** (`daily`) or **a week** (`weekly`, Mondays): no mail per incident; at `DIGEST_HOUR_UTC` (8) one mail lists the incidents of the followed services in the past period and the maintenance planned for the next one. A period with nothing to report sends nothing.

The same as JSON, on the same public path (through the gateway's `/status` route), with the token from the link and no API key:

```bash
curl -s -X POST "https://status.example.com/status/preferences/sub_mxa1b2c3d4e5f60718293a4b5c.Q2h…" \
  -H 'Content-Type: application/json' -d '{ "monitors": ["shop-api"], "digest": "weekly" }'
```

```json
{ "id": "sub_mxa1b2c3d4e5f60718293a4b5c", "monitors": ["shop-api"], "digest": "weekly" }
```

`monitors` takes public monitor ids (`null` or `[]` = all); another id is `400 INVALID_ARGUMENT`; an unknown field or an empty body is `400 VALIDATION_FAILED`. A forged or unknown token is `404 SUBSCRIBER_NOT_FOUND`. JSON requests get JSON answers and the JSON error envelope; a form post gets the HTML page; any other content type is `415`. 10 requests a minute per address. Admins see each subscriber's `monitors` and `digest` in `GET /v1/subscribers`.

## The link token

`<subscriber id>.<first 32 base64url chars of HMAC-SHA256(key, id)>`. Nothing about it is stored: the key is `SUBSCRIBER_LINK_SECRET`, or a random key the service keeps in its database when that is not set. Setting the secret keeps the key out of database copies; changing it invalidates every link already mailed.

## The mail queue

Incident mails are not sent inside the check: one statement queues a row per subscriber who wants the mail, and up to four rows are sent at once through atc-notify. Rows are in the database, so a restart loses nothing; a row being sent when the process dies is sent again after its lease (atc-notify's `Idempotency-Key` prevents a double mail). A failed send is retried after 1, 5, 15 and 60 minutes; after five attempts, or at once on a 4xx other than 429 (a rejected address), it is dropped. `/metrics`: `status_subscriber_mail_pending`, `status_subscriber_mail_total{result="sent|retried|failed"}`.

## Pitfalls

- Switching to a digest starts its first period at the moment of the switch, so the first summary covers only what happened after it.
- A digest covers at most one period; after a long outage of this service the missed periods are not sent one by one.
- Only public monitors can be followed; making a monitor private stops its mails to everyone.
