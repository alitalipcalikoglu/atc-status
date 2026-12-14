import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * The links in subscriber mails (unsubscribe, preferences). A link token is
 * `<subscriber id>.<HMAC-SHA256(key, id), 32 base64url chars>`: nothing about it is stored, the
 * server recomputes it.
 * The key is `SUBSCRIBER_LINK_SECRET`, or a random key the service keeps in its database when that is
 * not set. Changing the key invalidates every link already mailed.
 */
export class SubscriberLinks {
  static SETTING = 'subscriber_link_key';
  static TOKEN = /^(sub_[0-9a-z]{6,12}[0-9a-f]{16})\.([A-Za-z0-9_-]{32})$/;

  /** @param {string} key */
  constructor(key) {
    this.key = key;
  }

  /**
   * The configured secret, else the stored key (created on first use).
   * @param {{ subscriberLinkSecret: string|null }} config
   * @param {{ setting: (name: string) => string|undefined, settingInit: (name: string, value: string) => string }} store
   */
  static from(config, store) {
    return new SubscriberLinks(config.subscriberLinkSecret ?? store.setting(SubscriberLinks.SETTING) ?? store.settingInit(SubscriberLinks.SETTING, randomBytes(32).toString('hex')));
  }

  /** @param {string} id */
  token(id) {
    return `${id}.${this.#mac(id)}`;
  }

  /**
   * The subscriber id a valid token names, or null for anything else (a forged or malformed token).
   * @param {string} token
   * @returns {string|null}
   */
  parse(token) {
    const m = SubscriberLinks.TOKEN.exec(token);
    if (!m) return null;
    const given = Buffer.from(m[2]);
    const want = Buffer.from(this.#mac(m[1]));
    return given.length === want.length && timingSafeEqual(given, want) ? m[1] : null;
  }

  /** A token has the link form; says nothing about validity. @param {string} token */
  static wellFormed(token) {
    return SubscriberLinks.TOKEN.test(token);
  }

  /** @param {string} id */
  #mac(id) {
    return createHmac('sha256', this.key).update(`atc-status:subscriber:${id}`).digest('base64url').slice(0, 32);
  }
}
