/** @typedef {import('../types.js').MonitorRow} MonitorRow */
/** @typedef {import('../types.js').CheckRow} CheckRow */
/** @typedef {import('../types.js').IncidentRow} IncidentRow */
/** @typedef {import('../types.js').MaintenanceRow} MaintenanceRow */

/** SQLite statements for monitors, checks and incidents. The service owns the rules. */
export class StatusStore {
  /** @param {import('../db.js').Database} db */
  constructor(db) {
    const raw = db.raw;
    this.db = db;
    this.raw = raw;
    this.stmt = {
      monitor: raw.prepare('SELECT * FROM monitors WHERE id = ?'),
      monitors: raw.prepare('SELECT * FROM monitors ORDER BY id'),
      count: raw.prepare('SELECT COUNT(*) AS n FROM monitors'),
      insert: raw.prepare(`INSERT INTO monitors (id, name, description, kind, dns_type, url, method, expect_text, warn_days, grace_sec, ping_hash, interval_sec, timeout_ms, expect_status, fail_threshold, public, paused, origin, next_at, created_by, created_at, updated_at, alert_route)
        VALUES (:id, :name, :description, :kind, :dns_type, :url, :method, :expect_text, :warn_days, :grace_sec, :ping_hash, :interval_sec, :timeout_ms, :expect_status, :fail_threshold, :public, :paused, :origin, :next_at, :created_by, :created_at, :updated_at, :alert_route)`),
      update: raw.prepare(`UPDATE monitors SET name = :name, description = :description, dns_type = :dns_type, url = :url, method = :method, expect_text = :expect_text, warn_days = :warn_days, grace_sec = :grace_sec, ping_hash = :ping_hash, interval_sec = :interval_sec, timeout_ms = :timeout_ms,
        expect_status = :expect_status, fail_threshold = :fail_threshold, public = :public, paused = :paused, next_at = :next_at, updated_at = :updated_at, alert_route = :alert_route WHERE id = :id`),
      tlsAlerted: raw.prepare('UPDATE monitors SET tls_alerted = ? WHERE id = ?'),
      delete: raw.prepare('DELETE FROM monitors WHERE id = ?'),
      ping: raw.prepare('UPDATE monitors SET last_ping_at = ? WHERE id = ?'),
      due: raw.prepare('SELECT * FROM monitors WHERE paused = 0 AND next_at <= ? ORDER BY next_at LIMIT ?'),
      claim: raw.prepare('UPDATE monitors SET next_at = ? WHERE id = ? AND next_at = ?'),
      result: raw.prepare('UPDATE monitors SET consecutive_failures = ?, last_check_at = ?, last_ok = ?, last_status = ?, last_latency_ms = ?, last_error = ?, warning = ?, cert_expires_at = COALESCE(?, cert_expires_at) WHERE id = ?'),
      insertCheck: raw.prepare('INSERT INTO checks (monitor, at, ok, status, latency_ms, error) VALUES (?, ?, ?, ?, ?, ?)'),
      checks: raw.prepare('SELECT * FROM checks WHERE monitor = ? AND seq < ? ORDER BY seq DESC LIMIT ?'),
      window: raw.prepare('SELECT COUNT(*) AS total, SUM(ok) AS ok, AVG(CASE WHEN ok = 1 THEN latency_ms END) AS avg_ms FROM checks WHERE monitor = ? AND at >= ?'),
      incidentsOverlapping: raw.prepare('SELECT opened_at, closed_at FROM incidents WHERE monitor = ? AND (closed_at IS NULL OR closed_at > ?)'),
      resetFailures: raw.prepare('UPDATE monitors SET consecutive_failures = 0 WHERE id = ?'),
      pruneChecks: raw.prepare('DELETE FROM checks WHERE at < ?'),
      openOf: raw.prepare('SELECT * FROM incidents WHERE monitor = ? AND closed_at IS NULL'),
      openAll: raw.prepare('SELECT * FROM incidents WHERE closed_at IS NULL ORDER BY opened_at DESC'),
      incident: raw.prepare('SELECT * FROM incidents WHERE id = ?'),
      openIncident: raw.prepare('INSERT INTO incidents (id, monitor, opened_at, cause, last_error, failures) VALUES (?, ?, ?, ?, ?, ?)'),
      failIncident: raw.prepare('UPDATE incidents SET failures = failures + 1, last_error = ? WHERE id = ?'),
      closeIncident: raw.prepare('UPDATE incidents SET closed_at = ? WHERE id = ? AND closed_at IS NULL'),
      notifyError: raw.prepare('UPDATE incidents SET notify_error = ? WHERE id = ?'),
      pruneIncidents: raw.prepare('DELETE FROM incidents WHERE closed_at IS NOT NULL AND closed_at < ?'),
      alert: raw.prepare('SELECT * FROM alerts WHERE id = ?'),
      alertLatest: raw.prepare('SELECT * FROM alerts WHERE type = ? AND dedupe_key = ? ORDER BY last_at DESC, id DESC LIMIT 1'),
      alertOpenOf: raw.prepare('SELECT * FROM alerts WHERE type = ? AND dedupe_key = ? AND acked_at IS NULL ORDER BY last_at DESC, id DESC LIMIT 1'),
      alertInsert: raw.prepare('INSERT INTO alerts (id, type, dedupe_key, severity, title, message, data, source, count, first_at, last_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)'),
      alertBump: raw.prepare('UPDATE alerts SET count = count + 1, last_at = ?, message = ?, data = ? WHERE id = ?'),
      alertAck: raw.prepare('UPDATE alerts SET acked_at = ?, acked_by = ? WHERE id = ? AND acked_at IS NULL'),
      alertNotify: raw.prepare('UPDATE alerts SET notify_error = ? WHERE id = ?'),
      alertOpen: raw.prepare('SELECT COUNT(*) AS n, SUM(CASE WHEN severity = \'critical\' THEN 1 ELSE 0 END) AS critical FROM alerts WHERE acked_at IS NULL'),
      alertPrune: raw.prepare('DELETE FROM alerts WHERE acked_at IS NOT NULL AND acked_at < ?'),
      since: raw.prepare('SELECT COUNT(*) AS n FROM incidents WHERE opened_at >= ?'),
      maintInsert: raw.prepare('INSERT INTO maintenance (id, title, message, monitors, starts_at, ends_at, created_by, created_at, recurrence, series, occurrence, updated_at, plan_starts_at, plan_ends_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
      maintUpdate: raw.prepare('UPDATE maintenance SET title = ?, message = ?, monitors = ?, starts_at = ?, ends_at = ?, recurrence = ?, updated_at = ?, plan_starts_at = ?, plan_ends_at = ? WHERE id = ?'),
      maintDue: raw.prepare('SELECT * FROM maintenance WHERE recurrence IS NOT NULL AND next_id IS NULL AND ends_at <= ? ORDER BY ends_at LIMIT 100'),
      maintNext: raw.prepare('UPDATE maintenance SET next_id = ? WHERE id = ? AND next_id IS NULL'),
      maintOverlapping: raw.prepare('SELECT starts_at, ends_at, monitors FROM maintenance WHERE ends_at > ? AND starts_at < ? ORDER BY starts_at LIMIT 1000'),
      maintGet: raw.prepare('SELECT * FROM maintenance WHERE id = ?'),
      maintDelete: raw.prepare('DELETE FROM maintenance WHERE id = ?'),
      maintCurrent: raw.prepare('SELECT * FROM maintenance WHERE ends_at > ? ORDER BY starts_at, id'),
      maintPrune: raw.prepare('DELETE FROM maintenance WHERE ends_at < ?'),
      updInsert: raw.prepare('INSERT INTO incident_updates (incident, at, status, message, by) VALUES (?, ?, ?, ?, ?)'),
      updOf: raw.prepare('SELECT * FROM incident_updates WHERE incident = ? ORDER BY seq'),
      subByEmail: raw.prepare('SELECT * FROM subscribers WHERE email = ?'),
      subByToken: raw.prepare('SELECT * FROM subscribers WHERE token_hash = ?'),
      subInsert: raw.prepare('INSERT INTO subscribers (id, email, token_hash, confirmed_at, created_at, token_at) VALUES (?, ?, ?, NULL, ?, ?)'),
      subById: raw.prepare('SELECT * FROM subscribers WHERE id = ?'),
      subPrefs: raw.prepare('UPDATE subscribers SET monitors = ?, digest = ? WHERE id = ?'),
      subDigestDue: raw.prepare('SELECT * FROM subscribers WHERE digest = ? AND confirmed_at IS NOT NULL AND COALESCE(digest_at, confirmed_at) < ? ORDER BY id LIMIT ?'),
      subDigestAt: raw.prepare('UPDATE subscribers SET digest_at = ? WHERE id = ?'),
      mailEnqueueIncident: raw.prepare(`INSERT OR IGNORE INTO subscriber_mails (subscriber, kind, subject, payload, idem_key, next_at, created_at)
        SELECT id, 'incident', :subject, :payload, :key || ':' || id, :at, :at FROM subscribers
        WHERE confirmed_at IS NOT NULL AND digest = 'none' AND (monitors IS NULL OR EXISTS (SELECT 1 FROM json_each(subscribers.monitors) WHERE value = :monitor))`),
      mailEnqueue: raw.prepare('INSERT OR IGNORE INTO subscriber_mails (subscriber, kind, payload, idem_key, next_at, created_at) VALUES (?, ?, ?, ?, ?, ?)'),
      // A mail waits for the earlier ones about its incident to the same subscriber: "resolved" never overtakes "outage".
      mailClaim: raw.prepare(`UPDATE subscriber_mails SET next_at = ?, attempts = attempts + 1 WHERE seq = (
        SELECT m.seq FROM subscriber_mails m WHERE m.next_at <= ? AND NOT EXISTS (SELECT 1 FROM subscriber_mails e WHERE e.subscriber = m.subscriber AND e.subject = m.subject AND e.seq < m.seq)
        ORDER BY m.next_at, m.seq LIMIT 1) RETURNING *`),
      mailDone: raw.prepare('DELETE FROM subscriber_mails WHERE seq = ?'),
      mailRetry: raw.prepare('UPDATE subscriber_mails SET next_at = ? WHERE seq = ?'),
      mailPending: raw.prepare('SELECT COUNT(*) AS n FROM subscriber_mails'),
      deliveryAdd: raw.prepare('INSERT OR IGNORE INTO alert_deliveries (channel, subject, event, payload, source, idem_key, next_at, created_at) VALUES (:channel, :subject, :event, :payload, :source, :key, :at, :at)'),
      // An alert waits for the earlier ones of its subject on the same channel: "recovered" never overtakes "down".
      deliveryClaim: raw.prepare(`UPDATE alert_deliveries SET next_at = ?, attempts = attempts + 1 WHERE seq = (
        SELECT d.seq FROM alert_deliveries d WHERE d.next_at <= ? AND (d.channel = 'email' OR ?) AND NOT EXISTS (SELECT 1 FROM alert_deliveries e WHERE e.subject = d.subject AND e.channel = d.channel AND e.seq < d.seq)
        ORDER BY d.channel = 'webhook', d.next_at, d.seq LIMIT 1) RETURNING *`),
      deliverySupersede: raw.prepare('DELETE FROM alert_deliveries WHERE subject = ? AND channel = ? AND event = ? AND seq NOT IN (SELECT value FROM json_each(?))'),
      deliveryDone: raw.prepare('DELETE FROM alert_deliveries WHERE seq = ?'),
      deliveryRetry: raw.prepare('UPDATE alert_deliveries SET next_at = ?, refused_at = ? WHERE seq = ?'),
      deliveryPending: raw.prepare('SELECT COUNT(*) AS n FROM alert_deliveries WHERE channel = ?'),
      deliverySourcePending: raw.prepare('SELECT COUNT(*) AS n FROM alert_deliveries WHERE channel = ? AND source = ?'),
      deliveryNoisiest: raw.prepare('SELECT source FROM alert_deliveries WHERE channel = ? GROUP BY source ORDER BY COUNT(*) DESC, MIN(seq) LIMIT 1'),
      deliveryDropOldest: raw.prepare('DELETE FROM alert_deliveries WHERE seq = (SELECT seq FROM alert_deliveries WHERE channel = ? AND source = ? AND seq NOT IN (SELECT value FROM json_each(?)) ORDER BY seq LIMIT 1) RETURNING *'),
      deliveryHas: raw.prepare('SELECT 1 FROM alert_deliveries WHERE subject = ? AND channel = ? AND event = ?'),
      deliveryDropSource: raw.prepare('DELETE FROM alert_deliveries WHERE source = ?'),
      told: raw.prepare('UPDATE incidents SET told = ? WHERE id = ?'),
      deliveryPrune: raw.prepare('DELETE FROM alert_deliveries WHERE created_at < ?'),
      setting: raw.prepare('SELECT value FROM settings WHERE name = ?'),
      settingInit: raw.prepare('INSERT OR IGNORE INTO settings (name, value) VALUES (?, ?)'),
      postmortem: raw.prepare('UPDATE incidents SET postmortem = ?, postmortem_at = ? WHERE id = ?'),
      incidentsBetween: raw.prepare('SELECT * FROM incidents WHERE opened_at < ? AND (closed_at IS NULL OR closed_at >= ?) ORDER BY opened_at DESC, id DESC LIMIT ?'),
      subToken: raw.prepare('UPDATE subscribers SET token_hash = ?, token_at = ? WHERE id = ?'),
      subConfirm: raw.prepare('UPDATE subscribers SET confirmed_at = ? WHERE id = ? AND confirmed_at IS NULL'),
      subDelete: raw.prepare('DELETE FROM subscribers WHERE id = ?'),
      subAll: raw.prepare('SELECT * FROM subscribers WHERE id < ? ORDER BY id DESC LIMIT ?'),
      subCount: raw.prepare('SELECT COUNT(*) AS n, SUM(CASE WHEN confirmed_at IS NOT NULL THEN 1 ELSE 0 END) AS confirmed FROM subscribers'),
      subPrune: raw.prepare('DELETE FROM subscribers WHERE confirmed_at IS NULL AND MAX(created_at, COALESCE(token_at, 0)) < ?'),
    };
  }

  /** Run `fn` in a write transaction, or in the one already open. @template T @param {() => T} fn @returns {T} */
  transaction(fn) { return this.db.inTransaction ? fn() : this.db.transaction(fn); }

  /** @param {string} id @returns {MonitorRow|undefined} */
  monitor(id) { return /** @type {any} */ (this.stmt.monitor.get(id)); }
  /** @returns {MonitorRow[]} */
  monitors() { return /** @type {any} */ (this.stmt.monitors.all()); }
  count() { return Number(this.stmt.count.get()?.n ?? 0); }
  /** @param {MonitorRow} m */
  insert(m) { this.stmt.insert.run(/** @type {any} */ (StatusStore.#named({ ...m, kind: m.kind ?? 'http' }, ['id', 'name', 'description', 'kind', 'dns_type', 'url', 'method', 'expect_text', 'warn_days', 'grace_sec', 'ping_hash', 'interval_sec', 'timeout_ms', 'expect_status', 'fail_threshold', 'public', 'paused', 'origin', 'next_at', 'created_by', 'created_at', 'updated_at', 'alert_route']))); }
  /** @param {MonitorRow} m */
  update(m) { this.stmt.update.run(/** @type {any} */ (StatusStore.#named(m, ['id', 'name', 'description', 'dns_type', 'url', 'method', 'expect_text', 'warn_days', 'grace_sec', 'ping_hash', 'interval_sec', 'timeout_ms', 'expect_status', 'fail_threshold', 'public', 'paused', 'next_at', 'updated_at', 'alert_route']))); }
  /** The certificate a `tls_expiring` alert was raised for. @param {string} id @param {string} fingerprint */
  tlsAlerted(id, fingerprint) { this.stmt.tlsAlerted.run(fingerprint, id); }
  /** @param {string} id */
  delete(id) {
    this.transaction(() => {
      this.stmt.deliveryDropSource.run(`monitor:${id}`);
      this.stmt.delete.run(id);
    });
  }
  /** @param {string} id @param {number} at */
  ping(id, at) { this.stmt.ping.run(at, id); }

  /** @param {number} now @param {number} limit @returns {MonitorRow[]} */
  due(now, limit) { return /** @type {any} */ (this.stmt.due.all(now, limit)); }
  /** Move `next_at` forward unless someone else already did. @param {MonitorRow} m @param {number} next */
  claim(m, next) { return Number(this.stmt.claim.run(next, m.id, m.next_at).changes) === 1; }

  /**
   * Record one check and the monitor's new state in one transaction.
   * @param {string} monitor @param {number} at @param {import('../types.js').CheckResult} r @param {number} failures
   */
  record(monitor, at, r, failures) {
    this.transaction(() => {
      this.stmt.insertCheck.run(monitor, at, r.ok ? 1 : 0, r.status, r.latencyMs, r.error);
      this.stmt.result.run(failures, at, r.ok ? 1 : 0, r.status, r.latencyMs, r.error, r.warning ?? null, r.certExpiresAt ?? null, monitor);
    });
  }

  /** Newest first. @param {string} monitor @param {number} before @param {number} limit @returns {CheckRow[]} */
  checks(monitor, before, limit) { return /** @type {any} */ (this.stmt.checks.all(monitor, before, limit)); }

  /**
   * Check counts since `since`, leaving out checks inside the given spans (maintenance).
   * @param {string} monitor @param {number} since @param {[number, number][]} [skip]
   */
  window(monitor, since, skip = []) {
    const r = skip.length
      // Dynamic: one exclusion per merged span; prepared per call, never cached.
      ? this.raw.prepare(`SELECT COUNT(*) AS total, SUM(ok) AS ok, AVG(CASE WHEN ok = 1 THEN latency_ms END) AS avg_ms FROM checks WHERE monitor = ? AND at >= ?${' AND NOT (at >= ? AND at < ?)'.repeat(skip.length)}`).get(monitor, since, ...skip.flat())
      : this.stmt.window.get(monitor, since);
    const total = Number(r?.total ?? 0);
    return { total, ok: Number(r?.ok ?? 0), avgMs: r?.avg_ms === null || r?.avg_ms === undefined ? null : Math.round(Number(r.avg_ms)) };
  }

  /** @param {number} cutoff */
  pruneChecks(cutoff) { return Number(this.stmt.pruneChecks.run(cutoff).changes); }

  /** @param {string} monitor @returns {IncidentRow|undefined} */
  openOf(monitor) { return /** @type {any} */ (this.stmt.openOf.get(monitor)); }
  /** @returns {IncidentRow[]} */
  openAll() { return /** @type {any} */ (this.stmt.openAll.all()); }
  /** @param {string} id @returns {IncidentRow|undefined} */
  incident(id) { return /** @type {any} */ (this.stmt.incident.get(id)); }
  /** @param {string} id @param {string} monitor @param {number} at @param {string} cause @param {number} failures */
  openIncident(id, monitor, at, cause, failures) { this.stmt.openIncident.run(id, monitor, at, cause, cause, failures); }
  /** @param {string} id @param {string} error */
  failIncident(id, error) { this.stmt.failIncident.run(error, id); }
  /** @param {string} id @param {number} at */
  closeIncident(id, at) { return Number(this.stmt.closeIncident.run(at, id).changes) === 1; }
  /** @param {string} id @param {string|null} error */
  setNotifyError(id, error) { this.stmt.notifyError.run(error ? error.slice(0, 500) : null, id); }
  /** @param {number} cutoff */
  pruneIncidents(cutoff) { return Number(this.stmt.pruneIncidents.run(cutoff).changes); }
  /** @param {string} id @returns {import('../types.js').AlertRow|undefined} */
  alert(id) { return /** @type {any} */ (this.stmt.alert.get(id)); }
  /** The unacknowledged alert of this type and key, if any. @param {string} type @param {string} key @returns {import('../types.js').AlertRow|undefined} */
  alertOpenOf(type, key) { return /** @type {any} */ (this.stmt.alertOpenOf.get(type, key)); }
  /** The newest alert of this type and key, acknowledged or not. @param {string} type @param {string} key @returns {import('../types.js').AlertRow|undefined} */
  alertLatest(type, key) { return /** @type {any} */ (this.stmt.alertLatest.get(type, key)); }
  /** @param {{ id: string, type: string, key: string, severity: string, title: string, message: string, data: string, source: string, at: number }} a */
  alertInsert(a) { this.stmt.alertInsert.run(a.id, a.type, a.key, a.severity, a.title, a.message, a.data, a.source, a.at, a.at); }
  /** @param {string} id @param {number} at @param {string} message @param {string} data */
  alertBump(id, at, message, data) { this.stmt.alertBump.run(at, message, data, id); }
  /** @param {string} id @param {number} at @param {string} by */
  alertAck(id, at, by) { return Number(this.stmt.alertAck.run(at, by, id).changes) === 1; }
  /** @param {string} id @param {string|null} error */
  alertNotifyError(id, error) { this.stmt.alertNotify.run(error ? error.slice(0, 500) : null, id); }
  alertCounts() { const r = this.stmt.alertOpen.get(); return { open: Number(r?.n ?? 0), critical: Number(r?.critical ?? 0) }; }
  /** @param {number} cutoff */
  alertsPrune(cutoff) { return Number(this.stmt.alertPrune.run(cutoff).changes); }
  /**
   * Newest first, keyset paged on (last_at, id).
   * @param {{ state?: 'open'|'acked', before?: { at: number, id: string }, limit: number }} q
   * @returns {import('../types.js').AlertRow[]}
   */
  alerts(q) {
    /** @type {string[]} */ const where = [];
    /** @type {(string|number)[]} */ const args = [];
    if (q.state === 'open') where.push('acked_at IS NULL');
    if (q.state === 'acked') where.push('acked_at IS NOT NULL');
    if (q.before) { where.push('(last_at < ? OR (last_at = ? AND id < ?))'); args.push(q.before.at, q.before.at, q.before.id); }
    return /** @type {any} */ (this.raw.prepare(`SELECT * FROM alerts ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY last_at DESC, id DESC LIMIT ?`).all(...args, q.limit));
  }

  /** @param {number} since */
  incidentsSince(since) { return Number(this.stmt.since.get(since)?.n ?? 0); }

  /**
   * Newest first, keyset paged on (opened_at, id).
   * @param {{ monitor?: string, monitors?: string[], state?: 'open'|'closed', before?: { at: number, id: string }, limit: number }} q
   * @returns {IncidentRow[]}
   */
  incidents(q) {
    /** @type {string[]} */ const where = [];
    /** @type {(string|number)[]} */ const args = [];
    if (q.monitor) { where.push('monitor = ?'); args.push(q.monitor); }
    if (q.monitors) { where.push(`monitor IN (${q.monitors.map(() => '?').join(', ') || 'NULL'})`); args.push(...q.monitors); }
    if (q.state === 'open') where.push('closed_at IS NULL');
    if (q.state === 'closed') where.push('closed_at IS NOT NULL');
    if (q.before) { where.push('(opened_at < ? OR (opened_at = ? AND id < ?))'); args.push(q.before.at, q.before.at, q.before.id); }
    // Dynamic WHERE: prepared per call, never cached.
    return /** @type {any} */ (this.raw.prepare(`SELECT * FROM incidents ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY opened_at DESC, id DESC LIMIT ?`).all(...args, q.limit));
  }

  /** @param {import('../types.js').MaintenanceRow} m */
  maintInsert(m) { this.stmt.maintInsert.run(m.id, m.title, m.message, m.monitors, m.starts_at, m.ends_at, m.created_by, m.created_at, m.recurrence ?? null, m.series ?? m.id, m.occurrence ?? 1, m.updated_at ?? m.created_at, m.plan_starts_at, m.plan_ends_at); }
  /** @param {import('../types.js').MaintenanceRow} m */
  maintUpdate(m) { this.stmt.maintUpdate.run(m.title, m.message, m.monitors, m.starts_at, m.ends_at, m.recurrence ?? null, m.updated_at ?? null, m.plan_starts_at, m.plan_ends_at, m.id); }
  /** Recurring windows that ended and have no next occurrence yet. @param {number} now @returns {MaintenanceRow[]} */
  maintDue(now) { return /** @type {any} */ (this.stmt.maintDue.all(now)); }
  /**
   * Insert the next occurrence and link it from the window that ended, in one transaction; nothing
   * when another caller linked it first. `next` null marks the series as over.
   * @param {string} id @param {MaintenanceRow|null} next
   */
  maintRoll(id, next) {
    return this.transaction(() => {
      const linked = Number(this.stmt.maintNext.run(next?.id ?? '-', id).changes) === 1;
      if (linked && next) this.maintInsert(next);
      return linked;
    });
  }
  /** Windows overlapping [from, to). @param {number} from @param {number} to @returns {{ starts_at: number, ends_at: number, monitors: string|null }[]} */
  maintOverlapping(from, to) { return /** @type {any} */ (this.stmt.maintOverlapping.all(from, to)); }
  /**
   * One page of windows, keyset paged. `current`: active now, by start; `upcoming`: not started, by
   * start; `past`: ended, newest end first; no state: every window, newest start first.
   * @param {{ state?: 'current'|'upcoming'|'past', now: number, after?: { at: number, id: string }, limit: number }} q
   * @returns {MaintenanceRow[]}
   */
  maintPage(q) {
    /** @type {string[]} */ const where = [];
    /** @type {(string|number)[]} */ const args = [];
    let col = 'starts_at';
    let dir = 'DESC';
    if (q.state === 'current') { where.push('starts_at <= ? AND ends_at > ?'); args.push(q.now, q.now); dir = 'ASC'; }
    if (q.state === 'upcoming') { where.push('starts_at > ?'); args.push(q.now); dir = 'ASC'; }
    if (q.state === 'past') { where.push('ends_at <= ?'); args.push(q.now); col = 'ends_at'; }
    const cmp = dir === 'ASC' ? '>' : '<';
    if (q.after) { where.push(`(${col} ${cmp} ? OR (${col} = ? AND id ${cmp} ?))`); args.push(q.after.at, q.after.at, q.after.id); }
    // Dynamic WHERE: prepared per call, never cached.
    return /** @type {any} */ (this.raw.prepare(`SELECT * FROM maintenance ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY ${col} ${dir}, id ${dir} LIMIT ?`).all(...args, q.limit));
  }
  /** @param {string} id @returns {import('../types.js').MaintenanceRow|undefined} */
  maint(id) { return /** @type {any} */ (this.stmt.maintGet.get(id)); }
  /** @param {string} id */
  maintDelete(id) { return Number(this.stmt.maintDelete.run(id).changes) === 1; }
  /** Windows that have not ended yet (active and upcoming). @param {number} now @returns {import('../types.js').MaintenanceRow[]} */
  maintCurrent(now) { return /** @type {any} */ (this.stmt.maintCurrent.all(now)); }
  /** Incidents of a monitor open at or after `since`. @param {string} monitor @param {number} since @returns {{ opened_at: number, closed_at: number|null }[]} */
  incidentsOverlapping(monitor, since) { return /** @type {any} */ (this.stmt.incidentsOverlapping.all(monitor, since)); }
  /** @param {string} monitor */
  resetFailures(monitor) { this.stmt.resetFailures.run(monitor); }
  /** @param {string} id @param {string|null} text @param {number|null} at */
  setPostmortem(id, text, at) { this.stmt.postmortem.run(text, at, id); }
  /** Incidents open at any time in [from, to), newest first. @param {number} from @param {number} to @param {number} limit @returns {IncidentRow[]} */
  incidentsBetween(from, to, limit) { return /** @type {any} */ (this.stmt.incidentsBetween.all(to, from, limit)); }
  /** @param {number} cutoff */
  maintPrune(cutoff) { return Number(this.stmt.maintPrune.run(cutoff).changes); }
  /** @param {string} incident @param {number} at @param {string} status @param {string} message @param {string} by */
  addUpdate(incident, at, status, message, by) { this.stmt.updInsert.run(incident, at, status, message, by); }
  /** @param {string} incident @returns {import('../types.js').IncidentUpdateRow[]} */
  updates(incident) { return /** @type {any} */ (this.stmt.updOf.all(incident)); }
  /** @param {string} email @returns {import('../types.js').SubscriberRow|undefined} */
  subscriberByEmail(email) { return /** @type {any} */ (this.stmt.subByEmail.get(email)); }
  /** @param {string} hash @returns {import('../types.js').SubscriberRow|undefined} */
  subscriberByToken(hash) { return /** @type {any} */ (this.stmt.subByToken.get(hash)); }
  /** @param {string} id @param {string} email @param {string} hash @param {number} at */
  subscriberInsert(id, email, hash, at) { this.stmt.subInsert.run(id, email, hash, at, at); }
  /** @param {string} id @returns {import('../types.js').SubscriberRow|undefined} */
  subscriber(id) { return /** @type {any} */ (this.stmt.subById.get(id)); }
  /** @param {string} id @param {string[]|null} monitors @param {'none'|'daily'|'weekly'} digest */
  subscriberPrefs(id, monitors, digest) { this.stmt.subPrefs.run(monitors ? JSON.stringify(monitors) : null, digest, id); }
  /** Confirmed subscribers of a digest kind whose last period ended before `before`. @param {'daily'|'weekly'} digest @param {number} before @param {number} limit @returns {import('../types.js').SubscriberRow[]} */
  subscribersDigestDue(digest, before, limit) { return /** @type {any} */ (this.stmt.subDigestDue.all(digest, before, limit)); }
  /** @param {string} id @param {number} at */
  subscriberDigestAt(id, at) { this.stmt.subDigestAt.run(at, id); }

  /**
   * One mail per confirmed subscriber who wants immediate mails about this monitor; a repeat with the same key adds nothing.
   * @param {string} subject @param {string} key @param {string} monitor @param {string} payload @param {number} at @returns {number} mails queued
   */
  mailEnqueueIncident(subject, key, monitor, payload, at) { return Number(this.stmt.mailEnqueueIncident.run({ subject, key, monitor, payload, at }).changes); }
  /** @param {string} subscriber @param {'incident'|'digest'} kind @param {string} payload @param {string} key @param {number} at */
  mailEnqueue(subscriber, kind, payload, key, at) { return Number(this.stmt.mailEnqueue.run(subscriber, kind, payload, key, at, at).changes) === 1; }
  /** Lease the next due mail until `leaseUntil`. @param {number} now @param {number} leaseUntil @returns {import('../types.js').SubscriberMailRow|undefined} */
  mailClaim(now, leaseUntil) { return /** @type {any} */ (this.stmt.mailClaim.get(leaseUntil, now)); }
  /** @param {number} seq */
  mailDone(seq) { this.stmt.mailDone.run(seq); }
  /** @param {number} seq @param {number} at */
  mailRetry(seq, at) { this.stmt.mailRetry.run(at, seq); }
  mailPending() { return Number(this.stmt.mailPending.get()?.n ?? 0); }

  /** Queue an operator alert unless the same one is queued. @param {{ channel: 'email'|'webhook', subject: string, event: string, payload: string, source: string, key: string, at: number }} d */
  deliveryAdd(d) { return Number(this.stmt.deliveryAdd.run(d).changes) === 1; }
  /** Lease the next due operator alert until `leaseUntil`, e-mails first. @param {number} now @param {number} leaseUntil @param {boolean} webhooks @returns {import('../types.js').AlertDeliveryRow|undefined} */
  deliveryClaim(now, leaseUntil, webhooks) { return /** @type {any} */ (this.stmt.deliveryClaim.get(leaseUntil, now, webhooks ? 1 : 0)); }
  /** Drop a waiting alert a later one makes pointless, unless it is being sent. @param {string} subject @param {string} channel @param {string} event @param {number[]} sending */
  deliverySupersede(subject, channel, event, sending) { this.stmt.deliverySupersede.run(subject, channel, event, JSON.stringify(sending)); }
  /** @param {number} seq */
  deliveryDone(seq) { this.stmt.deliveryDone.run(seq); }
  /** @param {number} seq @param {number} at @param {number|null} refusedAt */
  deliveryRetry(seq, at, refusedAt) { this.stmt.deliveryRetry.run(at, refusedAt, seq); }
  /** @param {'email'|'webhook'} channel @param {string} [source] */
  deliveryPending(channel, source) { return Number((source === undefined ? this.stmt.deliveryPending.get(channel) : this.stmt.deliverySourcePending.get(channel, source))?.n ?? 0); }
  /** The source with the most waiting alerts. @param {'email'|'webhook'} channel */
  deliveryNoisiest(channel) { return /** @type {{ source: string }|undefined} */ (this.stmt.deliveryNoisiest.get(channel))?.source; }
  /** Drop and return the oldest waiting alert of a source that is not being sent. @param {'email'|'webhook'} channel @param {string} source @param {number[]} sending @returns {import('../types.js').AlertDeliveryRow|undefined} */
  deliveryDropOldest(channel, source, sending) { return /** @type {any} */ (this.stmt.deliveryDropOldest.get(channel, source, JSON.stringify(sending))); }
  /** @param {string} subject @param {string} channel @param {string} event */
  deliveryHas(subject, channel, event) { return this.stmt.deliveryHas.get(subject, channel, event) !== undefined; }
  /** @param {string} id @param {{ email?: string[], webhook?: string[] }} told */
  incidentTold(id, told) { this.stmt.told.run(JSON.stringify(told), id); }
  /** @param {number} cutoff */
  deliveryPrune(cutoff) { return Number(this.stmt.deliveryPrune.run(cutoff).changes); }

  /** @param {string} name @returns {string|undefined} */
  setting(name) { return /** @type {string|undefined} */ (this.stmt.setting.get(name)?.value); }
  /** Store a value unless one exists; returns the stored one. @param {string} name @param {string} value */
  settingInit(name, value) { this.stmt.settingInit.run(name, value); return /** @type {string} */ (this.setting(name)); }
  /** @param {string} id @param {string} hash @param {number} at */
  subscriberToken(id, hash, at) { this.stmt.subToken.run(hash, at, id); }
  /** @param {string} id @param {number} at */
  subscriberConfirm(id, at) { return Number(this.stmt.subConfirm.run(at, id).changes) === 1; }
  /** @param {string} id */
  subscriberDelete(id) { return Number(this.stmt.subDelete.run(id).changes) === 1; }
  /** Newest first; ids sort by creation time, so the last id of a page is the next cursor. @param {number} limit @param {string} [before] */
  subscribers(limit, before = '~') { return /** @type {any} */ (this.stmt.subAll.all(before, limit)); }
  subscriberCounts() { const r = this.stmt.subCount.get(); return { total: Number(r?.n ?? 0), confirmed: Number(r?.confirmed ?? 0) }; }
  /** Unconfirmed sign-ups older than the cutoff. @param {number} cutoff */
  subscribersPrune(cutoff) { return Number(this.stmt.subPrune.run(cutoff).changes); }

  /** @param {Record<string, any>} o @param {string[]} keys */
  static #named(o, keys) {
    return Object.fromEntries(keys.map((k) => [k, o[k] ?? null]));
  }
}
