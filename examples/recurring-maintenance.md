# Recurring maintenance and editing windows

## A weekly window

Every Sunday 02:00-03:00 UTC the database is patched; plan it once:

```bash
st -X POST $STATUS/v1/maintenance -d '{
  "title": "Database patching", "message": "Writes may fail for a few minutes.",
  "monitors": ["shop-api", "shop-db"],
  "startsAt": "2027-01-03T02:00:00Z", "endsAt": "2027-01-03T03:00:00Z",
  "recurrence": { "every": "week", "until": "2027-06-30T00:00:00Z" }
}'
```

```json
{ "maintenance": { "id": "mnt_…", "state": "planned", "recurrence": { "every": "week", "until": "2027-06-30T00:00:00.000Z" }, "series": "mnt_…", "occurrence": 1, "nextId": null, "…": "…" } }
```

When the window ends (checked once a minute), the next occurrence is created: same planned length, title, note and monitors, one period later, `occurrence: 2`, the same `series`; the ended window's `nextId` points at it. `count` limits the total number of occurrences (the first included), `until` the last start. `every` is `day`, `week` or `month`; a monthly window on the 31st runs on the last day of shorter months and then stays on that day. A window may not last longer than its period (1, 7 or 28 days): `400 INVALID_ARGUMENT`.

If the service was down while occurrences should have run, those are skipped; the next one that has not ended yet is created.

## Changing a window

```bash
st -X PATCH $STATUS/v1/maintenance/mnt_… -d '{ "endsAt": "2027-01-03T04:00:00Z", "message": "Taking longer than planned." }'
```

- Any of `title`, `message` (the note shown on the public page), `monitors`, `startsAt`, `endsAt`, `recurrence`; omitted fields stay. Unknown fields are `400` (`note` is spelled `message`).
- **End it now**: on an active window, an `endsAt` at or before now ends it at once and keeps it as history (it still shows under `state=past` and uptime still leaves its time out). Ending or extending a window that is running changes that occurrence only; the next one has the planned times again. `DELETE` instead removes it, and its time counts toward uptime again.
- An active window cannot be moved into the future; a window that has ended is history: `409 INVALID_STATE`.
- Times changed before a window starts move the whole series from there on.
- `recurrence` changes apply to the occurrences created from this window on; `"recurrence": null` makes it the last one. Deleting a recurring window cancels the series.

## Listing

```bash
st "$STATUS/v1/maintenance?state=current"            # active now
st "$STATUS/v1/maintenance?state=upcoming&limit=20"  # soonest first
st "$STATUS/v1/maintenance?state=past"               # newest end first
st "$STATUS/v1/maintenance?state=past&cursor=<nextCursor>"
```

Every answer is `{ items, nextCursor }`; pass `nextCursor` back as `cursor`. Without `state` every window comes back, newest start first. The cursor is opaque: pass it back unchanged. A cursor that is not a `nextCursor` of this list is `400 INVALID_CURSOR`.

**Breaking (1.41):** the old `{ current, past }` answer is gone. `current` used to hold active and planned windows: ask for `state=current` and `state=upcoming`.

## Uptime without maintenance

The 24 h and 7 d uptime count only checks outside the monitor's windows; 30 d (from incident durations) leaves the windows' time out of both the downtime and the total. A window that lists other monitors does not affect this one.

## Pitfalls

- Recurrence creates one occurrence at a time, so `state=upcoming` shows the next occurrence only after the current one has ended.
- Times are UTC; a weekly window does not follow daylight saving time.
