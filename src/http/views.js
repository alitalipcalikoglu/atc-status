/** Response shapes. */
export class Views {
  /** @param {number|null|undefined} t */
  static iso(t) {
    return t === null || t === undefined ? null : new Date(Number(t)).toISOString();
  }

  /**
   * @param {import('../types.js').MonitorRow} m
   * @param {import('../domain/status-service.js').StatusService} s
   */
  static monitor(m, s) {
    const day = s.uptime(m.id, 1);
    return {
      id: m.id, kind: m.kind, dnsType: m.dns_type ?? null, name: m.name, description: m.description, url: m.kind === 'heartbeat' ? null : m.url, method: m.kind === 'http' ? m.method : null, expectText: m.expect_text, warnDays: m.warn_days, graceSec: m.grace_sec, lastPingAt: Views.iso(m.last_ping_at), intervalSec: Number(m.interval_sec), timeoutMs: Number(m.timeout_ms),
      expectStatus: JSON.parse(m.expect_status), failThreshold: Number(m.fail_threshold), public: m.public === 1, paused: m.paused === 1, origin: m.origin, deletable: !s.seeded(m),
      state: s.stateOf(m), consecutiveFailures: Number(m.consecutive_failures),
      lastCheck: m.last_check_at === null ? null : { at: Views.iso(m.last_check_at), ok: m.last_ok === 1, status: m.last_status, latencyMs: m.last_latency_ms, error: m.last_error },
      nextCheckAt: m.paused === 1 ? null : Views.iso(m.next_at), uptime24h: day.uptime, avgLatency24hMs: day.avgMs,
      warning: m.warning ?? null, certExpiresAt: Views.iso(m.cert_expires_at), alerts: m.alert_route ? JSON.parse(m.alert_route) : null,
      createdBy: m.created_by, createdAt: Views.iso(m.created_at), updatedAt: Views.iso(m.updated_at),
    };
  }

  /** @param {import('../types.js').CheckRow} c */
  static check(c) {
    return { at: Views.iso(c.at), ok: c.ok === 1, status: c.status, latencyMs: Number(c.latency_ms), error: c.error };
  }

  /** @param {import('../types.js').IncidentRow} i @param {number} now */
  static incident(i, now) {
    return {
      id: i.id, monitor: i.monitor, state: i.closed_at === null ? 'open' : 'closed', openedAt: Views.iso(i.opened_at), closedAt: Views.iso(i.closed_at),
      durationSec: Math.round(((i.closed_at ?? now) - i.opened_at) / 1000), cause: i.cause, lastError: i.last_error, failures: Number(i.failures), notifyError: i.notify_error,
      postmortem: i.postmortem ?? null, postmortemAt: Views.iso(i.postmortem_at),
    };
  }

  /** @param {import('../types.js').MaintenanceRow} w @param {number} now */
  static maintenance(w, now) {
    return {
      id: w.id, title: w.title, message: w.message, monitors: w.monitors === null ? null : JSON.parse(w.monitors), startsAt: Views.iso(w.starts_at), endsAt: Views.iso(w.ends_at), state: w.ends_at <= now ? 'ended' : w.starts_at <= now ? 'active' : 'planned',
      recurrence: w.recurrence ? JSON.parse(w.recurrence) : null, series: w.series ?? w.id, occurrence: Number(w.occurrence ?? 1), nextId: w.next_id && w.next_id !== '-' ? w.next_id : null,
      createdBy: w.created_by, createdAt: Views.iso(w.created_at), updatedAt: Views.iso(w.updated_at ?? w.created_at),
    };
  }

  /** @param {import('../types.js').IncidentUpdateRow} u */
  static update(u) {
    return { at: Views.iso(u.at), status: u.status, message: u.message, by: u.by };
  }

  /** @param {import('../types.js').SubscriberRow} s */
  static subscriber(s) {
    return { id: s.id, email: s.email, confirmed: s.confirmed_at !== null, confirmedAt: Views.iso(s.confirmed_at), createdAt: Views.iso(s.created_at), monitors: s.monitors ? JSON.parse(s.monitors) : null, digest: s.digest ?? 'none' };
  }

  /** @param {import('../types.js').AlertRow} a */
  static alert(a) {
    return {
      id: a.id, type: a.type, key: a.dedupe_key, severity: a.severity, title: a.title, message: a.message, data: JSON.parse(a.data), source: a.source, count: Number(a.count),
      firstAt: Views.iso(a.first_at), lastAt: Views.iso(a.last_at), state: a.acked_at === null ? 'open' : 'acked', ackedAt: Views.iso(a.acked_at), ackedBy: a.acked_by, notifyError: a.notify_error,
    };
  }
}
