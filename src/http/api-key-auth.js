import { ApiKeyAuth as CoreApiKeyAuth } from '@atc-web/atc-service-core/auth';
import { StatusError } from '../domain/errors.js';

/** @typedef {import('../types.js').ApiKey} ApiKey */

/**
 * Bearer API keys with the platform roles: `read` sees monitors, checks, incidents and alerts; `write` (and
 * `readwrite`) also creates and changes monitors, checks now, posts incident updates, plans maintenance and
 * acknowledges alerts; `admin` alone deletes monitors and windows and sees or removes subscribers (addresses).
 * The guard runs as `preValidation`, so a key without the role gets 403 before the body is validated.
 */
export class ApiKeyAuth {
  static GRANTS = CoreApiKeyAuth.GRANTS;

  /** @param {ApiKey[]} apiKeys */
  constructor(apiKeys) {
    this.core = new CoreApiKeyAuth(apiKeys.map((k) => ({ ...k, scopes: null })));
  }

  get hook() {
    return this.core.hook;
  }

  /** @param {'read'|'write'|'admin'} need */
  static require(need) {
    return CoreApiKeyAuth.require(need, {
      roleOf: (request) => /** @type {any} */ (request).apiKey?.role,
      makeError: (n) => new StatusError('FORBIDDEN', `this API key has no ${n} access`),
      grants: ApiKeyAuth.GRANTS,
    });
  }
}
