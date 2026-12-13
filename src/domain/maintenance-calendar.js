/**
 * Date arithmetic for maintenance windows: recurrence rules and the spans uptime leaves out.
 * All times are epoch milliseconds, UTC.
 */
export class MaintenanceCalendar {
  static DAY = 86_400_000;
  /** The shortest length of each period: a window may not last longer, or occurrences would overlap. */
  static PERIOD_MS = Object.freeze({ day: 86_400_000, week: 7 * 86_400_000, month: 28 * 86_400_000 });
  static MAX_COUNT = 1_000;

  /**
   * `t` moved by `n` periods. Months keep the day of the month, clamped to the month's last day
   * (a window on the 31st runs on the 30th in April, then stays on that day).
   * @param {number} t @param {'day'|'week'|'month'} every @param {number} [n]
   */
  static shift(t, every, n = 1) {
    if (every === 'day') return t + n * MaintenanceCalendar.DAY;
    if (every === 'week') return t + n * 7 * MaintenanceCalendar.DAY;
    const d = new Date(t);
    const month = d.getUTCMonth() + n;
    const year = d.getUTCFullYear() + Math.floor(month / 12);
    const m = ((month % 12) + 12) % 12;
    const last = new Date(Date.UTC(year, m + 1, 0)).getUTCDate();
    return Date.UTC(year, m, Math.min(d.getUTCDate(), last), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds());
  }

  /**
   * Problems with a recurrence rule for a window, or null when it is fine.
   * @param {import('../types.js').Recurrence} rec @param {number} starts @param {number} ends
   */
  static problem(rec, starts, ends) {
    if (ends - starts > MaintenanceCalendar.PERIOD_MS[rec.every]) return `a window repeated every ${rec.every} may last at most ${MaintenanceCalendar.PERIOD_MS[rec.every] / MaintenanceCalendar.DAY} day(s)`;
    if (rec.until !== undefined) {
      const until = Date.parse(rec.until);
      if (!Number.isFinite(until)) return 'recurrence.until must be an ISO date-time';
      if (until < starts) return 'recurrence.until must not be before startsAt';
    }
    return null;
  }

  /**
   * The occurrence after the window that just ended: skips the ones whose end has already passed
   * (the service was down meanwhile). Null when the series is over.
   * @param {{ starts_at: number, ends_at: number, occurrence: number }} w @param {import('../types.js').Recurrence} rec @param {number} now
   * @returns {{ starts: number, ends: number, occurrence: number }|null}
   */
  static next(w, rec, now) {
    const duration = w.ends_at - w.starts_at;
    const until = rec.until === undefined ? Infinity : Date.parse(rec.until);
    const max = rec.count ?? MaintenanceCalendar.MAX_COUNT;
    for (let k = 1; w.occurrence + k <= max; k++) {
      const starts = MaintenanceCalendar.shift(w.starts_at, rec.every, k);
      if (starts > until) return null;
      if (starts + duration > now) return { starts, ends: starts + duration, occurrence: w.occurrence + k };
    }
    return null;
  }

  /**
   * Overlapping spans merged and clipped to [from, to].
   * @param {[number, number][]} spans @param {number} from @param {number} to @returns {[number, number][]}
   */
  static merge(spans, from, to) {
    /** @type {[number, number][]} */
    const out = [];
    for (const [s, e] of spans.map(([a, b]) => /** @type {[number, number]} */ ([Math.max(a, from), Math.min(b, to)])).filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0])) {
      const last = out.at(-1);
      if (last && s <= last[1]) last[1] = Math.max(last[1], e); else out.push([s, e]);
    }
    return out;
  }

  /** Milliseconds of [from, to] covered by merged spans. @param {[number, number][]} spans @param {number} from @param {number} to */
  static covered(spans, from, to) {
    let ms = 0;
    for (const [s, e] of spans) ms += Math.max(0, Math.min(e, to) - Math.max(s, from));
    return ms;
  }
}
