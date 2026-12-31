import { Database as CoreDatabase } from '@atc-web/atc-service-core/db';

/** SQLite connection with schema migrations applied on open. */
export class Database extends CoreDatabase {
  static MIGRATIONS = [
    `
    CREATE TABLE monitors (
      id                   TEXT PRIMARY KEY,
      name                 TEXT NOT NULL,
      description          TEXT NOT NULL DEFAULT '',
      -- http: a full check; tcp and tls: the target https://host:port (only host and port are used); dns: a host name; heartbeat: pushed to us, no target.
      kind                 TEXT NOT NULL DEFAULT 'http' CHECK (kind IN ('http', 'tcp', 'tls', 'dns', 'heartbeat')),
      dns_type             TEXT CHECK (dns_type IN ('A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS')),
      url                  TEXT NOT NULL,
      method               TEXT NOT NULL CHECK (method IN ('GET', 'HEAD')),
      expect_text          TEXT,
      warn_days            INTEGER,
      grace_sec            INTEGER,
      ping_hash            TEXT,
      last_ping_at         INTEGER,
      interval_sec         INTEGER NOT NULL,
      timeout_ms           INTEGER NOT NULL,
      expect_status        TEXT NOT NULL,
      fail_threshold       INTEGER NOT NULL,
      public               INTEGER NOT NULL DEFAULT 0,
      paused               INTEGER NOT NULL DEFAULT 0,
      origin               TEXT NOT NULL CHECK (origin IN ('env', 'api')),
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      last_check_at        INTEGER,
      last_ok              INTEGER,
      last_status          INTEGER,
      last_latency_ms      INTEGER,
      last_error           TEXT,
      next_at              INTEGER NOT NULL,
      created_by           TEXT NOT NULL,
      created_at           INTEGER NOT NULL,
      updated_at           INTEGER NOT NULL
    );
    CREATE INDEX monitors_due ON monitors (paused, next_at);

    CREATE TABLE checks (
      seq        INTEGER PRIMARY KEY AUTOINCREMENT,
      monitor    TEXT NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
      at         INTEGER NOT NULL,
      ok         INTEGER NOT NULL,
      status     INTEGER,
      latency_ms INTEGER NOT NULL,
      error      TEXT
    );
    CREATE INDEX checks_monitor ON checks (monitor, at);
    CREATE INDEX checks_at ON checks (at);

    -- One open incident per monitor at most (closed_at IS NULL).
    CREATE TABLE incidents (
      id           TEXT PRIMARY KEY,
      monitor      TEXT NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
      opened_at    INTEGER NOT NULL,
      closed_at    INTEGER,
      cause        TEXT NOT NULL,
      last_error   TEXT,
      failures     INTEGER NOT NULL,
      notify_error TEXT
    );
    CREATE UNIQUE INDEX incidents_open ON incidents (monitor) WHERE closed_at IS NULL;
    CREATE INDEX incidents_opened ON incidents (opened_at DESC);

    -- Alerts raised by platform events (ops.*) that reach the alert hub through webhook-out. One row
    -- per (type, key) while it is open; repeats inside the dedupe window only raise the count.
    CREATE TABLE alerts (
      id           TEXT PRIMARY KEY,
      type         TEXT NOT NULL,
      dedupe_key   TEXT NOT NULL,
      severity     TEXT NOT NULL CHECK (severity IN ('warning', 'critical')),
      title        TEXT NOT NULL,
      message      TEXT NOT NULL,
      data         TEXT NOT NULL,
      source       TEXT NOT NULL,
      count        INTEGER NOT NULL DEFAULT 1,
      first_at     INTEGER NOT NULL,
      last_at      INTEGER NOT NULL,
      acked_at     INTEGER,
      acked_by     TEXT,
      notify_error TEXT
    );
    CREATE INDEX alerts_open ON alerts (acked_at, last_at DESC);
    CREATE INDEX alerts_key ON alerts (type, dedupe_key, last_at DESC);

    -- Planned maintenance: failures of the listed monitors (all when monitors IS NULL) open no
    -- incident and send no alert while the window is active; the public page shows the window.
    CREATE TABLE maintenance (
      id          TEXT PRIMARY KEY,
      title       TEXT NOT NULL,
      message     TEXT NOT NULL DEFAULT '',
      monitors    TEXT,
      starts_at   INTEGER NOT NULL,
      ends_at     INTEGER NOT NULL,
      created_by  TEXT NOT NULL,
      created_at  INTEGER NOT NULL
    );
    CREATE INDEX maintenance_window ON maintenance (ends_at, starts_at);

    -- Written updates on an incident (what is known, what is being done), shown on the public page.
    CREATE TABLE incident_updates (
      seq       INTEGER PRIMARY KEY AUTOINCREMENT,
      incident  TEXT NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
      at        INTEGER NOT NULL,
      status    TEXT NOT NULL CHECK (status IN ('investigating', 'identified', 'monitoring', 'resolved')),
      message   TEXT NOT NULL,
      by        TEXT NOT NULL
    );
    CREATE INDEX incident_updates_incident ON incident_updates (incident, seq);

    -- Status page subscribers (double opt-in). The confirmation token is stored hashed; the
    -- unsubscribe token only allows leaving the list and stays the same in every mail.
    CREATE TABLE subscribers (
      id            TEXT PRIMARY KEY,
      email         TEXT NOT NULL UNIQUE,
      token_hash    TEXT NOT NULL UNIQUE,
      unsub_token   TEXT NOT NULL UNIQUE,
      confirmed_at  INTEGER,
      created_at    INTEGER NOT NULL
    );
    `,
    `
    -- When the confirmation mail was last sent, so one address cannot be flooded with them.
    ALTER TABLE subscribers ADD COLUMN token_at INTEGER;
    UPDATE subscribers SET token_at = created_at;
    `,
    `
    -- Maintenance: edits and recurring windows. A recurring window carries its rule; when it ends the
    -- next occurrence is created and linked through next_id ('-' once the series is over).
    ALTER TABLE maintenance ADD COLUMN recurrence TEXT;
    ALTER TABLE maintenance ADD COLUMN series TEXT;
    ALTER TABLE maintenance ADD COLUMN occurrence INTEGER NOT NULL DEFAULT 1;
    ALTER TABLE maintenance ADD COLUMN next_id TEXT;
    ALTER TABLE maintenance ADD COLUMN updated_at INTEGER;
    UPDATE maintenance SET series = id, updated_at = created_at;
    CREATE INDEX maintenance_starts ON maintenance (starts_at, id);
    CREATE INDEX maintenance_roll ON maintenance (ends_at) WHERE recurrence IS NOT NULL AND next_id IS NULL;

    -- Monitors: the TLS expiry warning of the last check, the certificate alerted about (once per
    -- certificate), and the monitor's own alert routing (JSON; NULL = the global recipients).
    ALTER TABLE monitors ADD COLUMN warning TEXT;
    ALTER TABLE monitors ADD COLUMN cert_expires_at INTEGER;
    ALTER TABLE monitors ADD COLUMN tls_alerted TEXT;
    ALTER TABLE monitors ADD COLUMN alert_route TEXT;

    -- Incidents: a post-mortem, shown on the public page once the incident is resolved.
    ALTER TABLE incidents ADD COLUMN postmortem TEXT;
    ALTER TABLE incidents ADD COLUMN postmortem_at INTEGER;
    CREATE INDEX incidents_closed ON incidents (closed_at);

    -- Subscribers: the unsubscribe token is no longer stored. New links carry an HMAC of the
    -- subscriber id (v4 removes the old column).
    ALTER TABLE subscribers RENAME COLUMN unsub_token TO unsub_hash;
    ALTER TABLE subscribers ADD COLUMN monitors TEXT;
    ALTER TABLE subscribers ADD COLUMN digest TEXT NOT NULL DEFAULT 'none' CHECK (digest IN ('none', 'daily', 'weekly'));
    ALTER TABLE subscribers ADD COLUMN digest_at INTEGER;
    CREATE INDEX subscribers_digest ON subscribers (digest, confirmed_at);

    -- Subscriber mails waiting to be sent, apart from the checks. Rows survive a restart; a claimed row
    -- is leased (next_at moves forward) and sent again after the lease if the process died meanwhile.
    CREATE TABLE subscriber_mails (
      seq         INTEGER PRIMARY KEY AUTOINCREMENT,
      subscriber  TEXT NOT NULL REFERENCES subscribers(id) ON DELETE CASCADE,
      kind        TEXT NOT NULL CHECK (kind IN ('incident', 'digest')),
      payload     TEXT NOT NULL,
      idem_key    TEXT NOT NULL UNIQUE,
      attempts    INTEGER NOT NULL DEFAULT 0,
      next_at     INTEGER NOT NULL,
      created_at  INTEGER NOT NULL
    );
    CREATE INDEX subscriber_mails_due ON subscriber_mails (next_at);

    -- Service-owned values (the subscriber link key when SUBSCRIBER_LINK_SECRET is not set).
    CREATE TABLE settings (
      name   TEXT PRIMARY KEY,
      value  TEXT NOT NULL
    );
    `,
    `
    -- Subscriber links are HMAC tokens only: the stored unsubscribe hashes (and any token still in
    -- plaintext from before v3) go. SQLite cannot drop a UNIQUE column, so the table is rebuilt; the
    -- mail queue references it and is rebuilt around it so no queued mail is cascaded away. Freed
    -- pages are zeroed so no old token lingers in the file.
    PRAGMA secure_delete = ON;
    CREATE TABLE subscriber_mails_keep AS SELECT * FROM subscriber_mails;
    DROP TABLE subscriber_mails;
    CREATE TABLE subscribers_next (
      id            TEXT PRIMARY KEY,
      email         TEXT NOT NULL UNIQUE,
      token_hash    TEXT NOT NULL UNIQUE,
      confirmed_at  INTEGER,
      created_at    INTEGER NOT NULL,
      token_at      INTEGER,
      monitors      TEXT,
      digest        TEXT NOT NULL DEFAULT 'none' CHECK (digest IN ('none', 'daily', 'weekly')),
      digest_at     INTEGER
    );
    INSERT INTO subscribers_next (id, email, token_hash, confirmed_at, created_at, token_at, monitors, digest, digest_at)
      SELECT id, email, token_hash, confirmed_at, created_at, token_at, monitors, digest, digest_at FROM subscribers;
    DROP TABLE subscribers;
    ALTER TABLE subscribers_next RENAME TO subscribers;
    CREATE INDEX subscribers_digest ON subscribers (digest, confirmed_at);
    CREATE TABLE subscriber_mails (
      seq         INTEGER PRIMARY KEY AUTOINCREMENT,
      subscriber  TEXT NOT NULL REFERENCES subscribers(id) ON DELETE CASCADE,
      kind        TEXT NOT NULL CHECK (kind IN ('incident', 'digest')),
      payload     TEXT NOT NULL,
      idem_key    TEXT NOT NULL UNIQUE,
      attempts    INTEGER NOT NULL DEFAULT 0,
      next_at     INTEGER NOT NULL,
      created_at  INTEGER NOT NULL
    );
    INSERT INTO subscriber_mails (seq, subscriber, kind, payload, idem_key, attempts, next_at, created_at)
      SELECT seq, subscriber, kind, payload, idem_key, attempts, next_at, created_at FROM subscriber_mails_keep;
    DROP TABLE subscriber_mails_keep;
    CREATE INDEX subscriber_mails_due ON subscriber_mails (next_at);
    `,
    `
    -- Operator alerts (e-mails and monitor webhooks) waiting to be sent: written with the incident or
    -- alert they belong to (subject; source = the monitor or the kind of alert), leased like the subscriber mails, gone once delivered or given up.
    CREATE TABLE alert_deliveries (
      seq         INTEGER PRIMARY KEY AUTOINCREMENT,
      channel     TEXT NOT NULL CHECK (channel IN ('email', 'webhook')),
      subject     TEXT NOT NULL,
      event       TEXT NOT NULL CHECK (event IN ('opened', 'closed', 'tls_expiring', 'alert')),
      payload     TEXT NOT NULL,
      source      TEXT NOT NULL,
      idem_key    TEXT NOT NULL UNIQUE,
      attempts    INTEGER NOT NULL DEFAULT 0,
      refused_at  INTEGER,
      next_at     INTEGER NOT NULL,
      created_at  INTEGER NOT NULL
    );
    CREATE INDEX alert_deliveries_source ON alert_deliveries (channel, source, seq);
    -- Who took the "down" alert of an incident, as digests: only they hear that it is over.
    ALTER TABLE incidents ADD COLUMN told TEXT;
    CREATE INDEX alert_deliveries_due ON alert_deliveries (next_at);
    CREATE INDEX alert_deliveries_subject ON alert_deliveries (subject, channel, seq);

    -- One missed ping is a loss: a second one is a whole interval later (a day, for a nightly job).
    UPDATE monitors SET fail_threshold = 1 WHERE kind = 'heartbeat' AND fail_threshold = 2;

    -- The uptime figures of the public page are answered from the index alone.
    DROP INDEX checks_monitor;
    CREATE INDEX checks_monitor ON checks (monitor, at, ok, latency_ms);
    `,
    `
    -- The planned times of a window, which its series repeats: ending or extending a running window
    -- changes that occurrence only.
    ALTER TABLE maintenance ADD COLUMN plan_starts_at INTEGER;
    ALTER TABLE maintenance ADD COLUMN plan_ends_at INTEGER;
    UPDATE maintenance SET plan_starts_at = starts_at, plan_ends_at = ends_at;

    -- What a subscriber mail is about (the incident); mails about one incident go out in order.
    ALTER TABLE subscriber_mails ADD COLUMN subject TEXT;
    UPDATE subscriber_mails SET subject = json_extract(payload, '$.incident.id') WHERE kind = 'incident';
    CREATE INDEX subscriber_mails_subject ON subscriber_mails (subscriber, subject, seq) WHERE subject IS NOT NULL;
    `,
  ];
}
