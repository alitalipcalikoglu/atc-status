/** @typedef {import('../types.js').SubscriberRow} SubscriberRow */

/**
 * Digest subscribers (`digest: 'daily'|'weekly'`) get one summary per period instead of a mail per
 * incident. Once a minute the worker looks for subscribers whose last period ended before the
 * current period's start (daily: today at DIGEST_HOUR_UTC; weekly: Monday at that hour) and queues
 * one digest mail each on the subscriber mail queue; the mail is rendered when it is sent. A
 * subscriber with nothing to report in the period gets no mail. The worker only writes rows (no
 * network), so a restart at any time just catches up at the next run.
 */
export class DigestWorker {
  static DAY = 86_400_000;
  static TICK_MS = 60_000;
  static BATCH = 500;
  static PERIOD_MS = Object.freeze({ daily: DigestWorker.DAY, weekly: 7 * DigestWorker.DAY });

  /**
   * @param {object} deps
   * @param {import('../store/status-store.js').StatusStore} deps.store
   * @param {import('./subscriber-mailer.js').SubscriberMailer} deps.mailer
   * @param {number} deps.hourUtc  DIGEST_HOUR_UTC.
   * @param {() => number} [deps.now]
   * @param {import('../types.js').Logger} [deps.logger]
   */
  constructor({ store, mailer, hourUtc, now = Date.now, logger }) {
    this.store = store;
    this.mailer = mailer;
    this.hourUtc = hourUtc;
    this.now = now;
    this.logger = logger;
    /** @type {NodeJS.Timeout|null} */
    this.timer = null;
  }

  /**
   * Start of the period `now` falls in: daily, the latest DIGEST_HOUR_UTC at or before now; weekly,
   * the latest Monday at that hour.
   * @param {'daily'|'weekly'} kind @param {number} now @param {number} hourUtc
   */
  static periodStart(kind, now, hourUtc) {
    const d = new Date(now);
    let start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), hourUtc);
    if (start > now) start -= DigestWorker.DAY;
    if (kind === 'weekly') start -= ((new Date(start).getUTCDay() + 6) % 7) * DigestWorker.DAY;
    return start;
  }

  start() {
    this.timer = setInterval(() => {
      try { this.run(); } catch (err) { this.logger?.error({ err }, 'digest run failed'); }
    }, DigestWorker.TICK_MS);
    this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Queue the digests that are due. @returns {{ queued: number, skipped: number }} */
  run() {
    const now = this.now();
    let queued = 0;
    let skipped = 0;
    for (const kind of /** @type {const} */ (['daily', 'weekly'])) {
      const start = DigestWorker.periodStart(kind, now, this.hourUtc);
      for (;;) {
        const due = this.store.subscribersDigestDue(kind, start, DigestWorker.BATCH);
        if (!due.length) break;
        for (const s of due) {
          // The first digest covers the time since confirmation, at most one period.
          const from = Math.max(Number(s.digest_at ?? s.confirmed_at), start - DigestWorker.PERIOD_MS[kind]);
          const content = DigestWorker.content(this.store, s, from, start, start + DigestWorker.PERIOD_MS[kind]);
          if (content.incidents.length || content.maintenance.length) {
            if (this.mailer.enqueueDigest(s.id, kind, from, start)) queued++;
          } else skipped++;
          this.store.subscriberDigestAt(s.id, start);
        }
      }
    }
    if (queued) this.mailer.kick();
    return { queued, skipped };
  }

  /**
   * What a digest for [from, to) tells this subscriber: incidents of the public monitors they follow
   * that were open at any time in the period, and maintenance on them planned up to `ahead`.
   * @param {import('../store/status-store.js').StatusStore} store @param {SubscriberRow} s
   * @param {number} from @param {number} to @param {number} ahead
   */
  static content(store, s, from, to, ahead) {
    const wanted = s.monitors ? new Set(/** @type {string[]} */ (JSON.parse(s.monitors))) : null;
    const names = new Map(store.monitors().filter((m) => m.public === 1 && (!wanted || wanted.has(m.id))).map((m) => [m.id, m.name]));
    const incidents = store.incidentsBetween(from, to, 200).filter((i) => names.has(i.monitor)).map((i) => ({ monitor: /** @type {string} */ (names.get(i.monitor)), openedAt: i.opened_at, closedAt: i.closed_at !== null && i.closed_at < to ? i.closed_at : null }));
    const maintenance = store.maintCurrent(to).filter((w) => w.starts_at < ahead && (w.monitors === null || /** @type {string[]} */ (JSON.parse(w.monitors)).some((x) => names.has(x))))
      .map((w) => ({ title: w.title, startsAt: w.starts_at, endsAt: w.ends_at }));
    return { incidents, maintenance };
  }
}
