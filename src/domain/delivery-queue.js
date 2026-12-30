/**
 * The part the service's two mail queues share: rows in SQLite, claimed under a lease and handled by
 * up to CONCURRENCY workers, so nothing is lost by a restart (a row whose process died is claimed
 * again after its lease; the receiver's Idempotency-Key keeps that from delivering twice). A queue
 * says what is due ({@link claim}) and what to do with it ({@link deliver}), which also settles the row.
 * At shutdown `stop()` claims nothing more and `idle()` waits for the rows in flight.
 * @template Row
 */
export class DeliveryQueue {
  static CONCURRENCY = 4;
  static POLL_MS = 5_000;
  /** Extra lease time beyond the send timeout before a claimed row counts as abandoned. */
  static LEASE_MARGIN_MS = 60_000;

  /**
   * @param {object} o
   * @param {string} o.name  For the log, e.g. `subscriber mail`.
   * @param {() => number} [o.now]
   * @param {import('../types.js').Logger} [o.logger]
   */
  constructor({ name, now = Date.now, logger }) {
    this.name = name;
    this.now = now;
    this.logger = logger;
    this.stopped = false;
    /** Rows were announced while every worker was busy, or done but not yet gone. */
    this.again = false;
    /** @type {Set<Promise<void>>} */
    this.workers = new Set();
    /** @type {NodeJS.Timeout|null} */
    this.timer = null;
  }

  /** Whether there is anywhere to deliver to. */
  get enabled() { return true; }

  /** Lease the next due row. @param {number} _now @returns {Row|undefined} */
  claim(_now) { throw new Error('not implemented'); }

  /** Send a row and settle it; never throws for a failed send. @param {Row} _row @returns {Promise<void>} */
  async deliver(_row) { throw new Error('not implemented'); }

  start() {
    this.timer = setInterval(() => this.kick(), DeliveryQueue.POLL_MS);
    this.timer.unref();
    this.kick();
  }

  /** Claim nothing more. */
  stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Resolves when the rows in flight have been settled. */
  async idle() {
    while (this.workers.size) await Promise.allSettled([...this.workers]);
  }

  /** Start workers up to CONCURRENCY; each handles due rows until none is left. Not inside a transaction: a row must be committed before it is sent. */
  kick() {
    if (!this.enabled) return;
    if (this.workers.size >= DeliveryQueue.CONCURRENCY) this.again = true;
    while (!this.stopped && this.workers.size < DeliveryQueue.CONCURRENCY) {
      /** @type {Promise<void>} */
      const w = this.#work().catch((err) => this.logger?.error({ err }, `${this.name} worker failed`)).finally(() => {
        this.workers.delete(w);
        if (!this.again) return;
        this.again = false;
        this.kick();
      });
      this.workers.add(w);
    }
  }

  async #work() {
    for (;;) {
      if (this.stopped) return;
      const row = this.claim(this.now());
      if (!row) return;
      await this.deliver(row);
    }
  }
}
