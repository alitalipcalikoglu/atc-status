import { Cursor } from '@atc-web/atc-service-core/pagination';

/**
 * The keyset positions behind this service's opaque list cursors (`Cursor.encode`). Each guard is
 * the shape check `Cursor.decode` applies; a cursor that fails it is `400 INVALID_CURSOR`.
 */
export class PageCursor {
  /** `{ seq }` of the checks list. @param {Record<string, unknown>} p @returns {p is { seq: number }} */
  static isSeq(p) { return Number.isSafeInteger(p.seq) && Number(p.seq) > 0; }

  /** @param {string} prefix */
  static #idPattern(prefix) { return new RegExp(`^${prefix}_[0-9a-z]{6,12}[0-9a-f]{16}$`); }

  /**
   * `{ at, id }` of a list ordered by a time and then an id with `prefix` (`inc`, `alr`, `mnt`).
   * @param {string} raw @param {string} prefix @returns {{ at: number, id: string }}
   */
  static atId(raw, prefix) {
    const pattern = PageCursor.#idPattern(prefix);
    const p = Cursor.decode(raw, /** @type {(p: Record<string, unknown>) => p is { at: number, id: string }} */ ((x) => Number.isSafeInteger(x.at) && Number(x.at) >= 0 && typeof x.id === 'string' && pattern.test(x.id)));
    return { at: p.at, id: p.id };
  }

  /** `{ id }` of a list ordered by id alone (`sub`). @param {string} raw @param {string} prefix @returns {string} */
  static id(raw, prefix) {
    const pattern = PageCursor.#idPattern(prefix);
    return Cursor.decode(raw, /** @type {(p: Record<string, unknown>) => p is { id: string }} */ ((x) => typeof x.id === 'string' && pattern.test(x.id))).id;
  }
}
