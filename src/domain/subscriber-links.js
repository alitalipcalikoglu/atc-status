import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * The links in subscriber mails (unsubscribe, preferences). A link token is
 * `<subscriber id>.<HMAC-SHA256(key, id), 32 base64url chars>`: nothing about it is stored, the
 * server recomputes it. Tokens of links mailed before schema v3 are random strings whose SHA-256
 * is kept in `subscribers.unsub_hash`; {@link SubscriberLinks.parse} tells the two apart.
 * The key is `SUBSCRIBER_LINK_SECRET`, or a random key the service keeps in its database when that is
 * not set. Changing the key invalidates every link already mailed.
 */
export class SubscriberLinks {
  static SETTING = 'subscriber_link_key';
  static TOKEN = /^(sub_[0-9a-z]{6,12}[0-9a-f]{16})\.([A-Za-z0-9_-]{32})$/;
  static LEGACY = /^[A-Za-z0-9_-]{20,64}$/;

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
   * What a token names: `{ id }` for a valid HMAC token, `{ hash }` for a pre-v3 token (look it up),
   * null for anything else (a forged or malformed token).
   * @param {string} token
   * @returns {{ id: string }|{ hash: string }|null}
   */
  parse(token) {
    const m = SubscriberLinks.TOKEN.exec(token);
    if (m) {
      const given = Buffer.from(m[2]);
      const want = Buffer.from(this.#mac(m[1]));
      return given.length === want.length && timingSafeEqual(given, want) ? { id: m[1] } : null;
    }
    return SubscriberLinks.LEGACY.test(token) ? { hash: SubscriberLinks.hash(token) } : null;
  }

  /** A token is well-formed (either kind); says nothing about validity. @param {string} token */
  static wellFormed(token) {
    return SubscriberLinks.TOKEN.test(token) || SubscriberLinks.LEGACY.test(token);
  }

  /** @param {string} token */
  static hash(token) {
    return createHash('sha256').update(token).digest('hex');
  }

  /** @param {string} id */
  #mac(id) {
    return createHmac('sha256', this.key).update(`atc-status:subscriber:${id}`).digest('base64url').slice(0, 32);
  }
}
