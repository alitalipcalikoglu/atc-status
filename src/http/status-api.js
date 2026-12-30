import { readFileSync } from 'node:fs';
import rateLimit from '@fastify/rate-limit';
import Fastify from 'fastify';
import { AuditClient, AuditMetrics } from '@atc-web/atc-service-core/audit';
import { createErrorHandler, registerInfo, registerOpenApi, registerProbes, registerRequestContext, requestOptions } from '@atc-web/atc-service-core/fastify';
import { Idempotency } from '@atc-web/atc-service-core/idempotency';
import { Cursor } from '@atc-web/atc-service-core/pagination';
import { PageCursor } from '../domain/page-cursor.js';
import { StatusError } from '../domain/errors.js';
import { StatusService } from '../domain/status-service.js';
import { SubscriberLinks } from '../domain/subscriber-links.js';
import { ApiKeyAuth } from './api-key-auth.js';
import { Feed } from './feed.js';
import { Schemas } from './schemas.js';
import { StatusPage } from './status-page.js';
import { Views } from './views.js';

/** @typedef {import('../config.js').Config} Config */
/** @typedef {import('fastify').FastifyInstance} FastifyInstance */
/** @typedef {import('fastify').FastifyRequest} FastifyRequest */
/** @typedef {import('fastify').FastifyReply} FastifyReply */

/**
 * HTTP surface. `/v1/*`: `read` sees monitors, checks, incidents and stats; `admin` changes
 * monitors. `/status` and `/status/summary.json` are public (no key) and show public monitors only,
 * without URLs or error texts.
 */
export class StatusApi {
  static READY_CACHE_MS = 10_000;
  static POSTMORTEM_BODY_LIMIT = 128 * 1024;

  /**
   * @param {object} deps
   * @param {Config} deps.config
   * @param {import('../domain/status-service.js').StatusService} deps.service
   * @param {import('../domain/alert-service.js').AlertService} deps.alerts
   * @param {import('../db.js').Database} deps.db
   * @param {string} deps.version
   * @param {import('../types.js').Logger} [deps.logger]
   * @param {import('@atc-web/atc-service-core/audit').AuditClient} [deps.audit]
   * @param {import('@atc-web/atc-service-core/events').EventPublisher} [deps.publisher]
   * @param {import('../net/outbound-heartbeat.js').OutboundHeartbeat} [deps.heartbeat]
   * @param {import('../domain/subscriber-mailer.js').SubscriberMailer|null} [deps.mailer]
   */
  constructor({ config, audit, publisher, heartbeat, service, alerts, db, version, logger, mailer }) {
    this.mailer = mailer ?? null;
    this.alerts = alerts;
    this.config = config;
    this.audit = audit;
    this.publisher = publisher ?? null;
    this.heartbeat = heartbeat ?? null;
    this.service = service;
    this.db = db;
    this.version = version;
    this.logger = logger;
    this.auth = new ApiKeyAuth(config.apiKeys);
  }

  /** @returns {Promise<FastifyInstance>} */
  async build() {
    const { config } = this;
    const app = Fastify({
      ...(config.tls ? { https: { cert: readFileSync(config.tls.certPath), key: readFileSync(config.tls.keyPath), minVersion: 'TLSv1.2' } } : {}),
      ...requestOptions({ trustedProxies: config.trustedProxies, logger: this.logger, logLevel: config.logLevel }),
      bodyLimit: config.bodyLimit,
      ajv: { customOptions: { removeAdditional: false, coerceTypes: false } },
    });
    registerRequestContext(app, { trustedProxies: config.trustedProxies });
    app.decorateRequest('apiKey', /** @type {any} */ (null));
    app.setErrorHandler(createErrorHandler(StatusError));
    app.addHook('onSend', AuditClient.hook(this.audit));
    app.setNotFoundHandler((_request, reply) => {
      reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'route not found' } });
    });
    app.addHook('onSend', async (_request, reply) => {
      reply.header('x-content-type-options', 'nosniff');
      if (!reply.hasHeader('cache-control')) reply.header('cache-control', 'no-store');
    });
    // Opt-in per route (config.idempotent): repeats with the same Idempotency-Key replay the first 2xx answer.
    Idempotency.register(app, { raw: this.db.raw });
    registerProbes(app, () => this.db.ping(), {
      cacheMs: StatusApi.READY_CACHE_MS,
      extra: () => ({ monitors: this.service.store.count(), checker: this.service.stopping.signal.aborted ? 'stopped' : 'running', notify: config.notify ? 'enabled' : 'disabled', alertHook: config.alertHookSecret ? 'enabled' : 'disabled' }),
    });
    registerOpenApi(app, new URL('../../openapi.yaml', import.meta.url));
    registerInfo(app, { service: 'atc-status', version: this.version, capabilities: ['http-checks', 'tcp-tls-heartbeat-checks', 'dns-checks', 'maintenance-windows', 'recurring-maintenance', 'incident-updates', 'postmortems', 'rss-feed', 'tls-expiry-warnings', 'per-monitor-alert-routing', ...(config.alertWebhook ? ['alert-webhooks'] : []), ...(this.service.subscriptionsEnabled ? ['status-subscriptions', 'subscriber-preferences', 'subscriber-digests'] : []), 'incidents', 'alert-hub', 'email-alerts', 'public-status-page', 'seeded-monitors', 'ssrf-guard'], schemaVersion: this.db.schemaVersion });
    this.#registerPublic(app);
    await app.register((hooks) => this.#registerHooks(hooks));
    await app.register((prefs) => this.#registerPreferences(prefs));
    await app.register((api) => this.#registerV1(api), { prefix: '/v1' });
    await app.register((ops) => this.#registerMetrics(ops));
    return app;
  }

  /** The alert hook takes the raw body: webhook-out signed exactly those bytes. @param {FastifyInstance} hooks */
  async #registerHooks(hooks) {
    hooks.removeAllContentTypeParsers();
    hooks.addContentTypeParser('*', { parseAs: 'string' }, (_request, body, done) => done(null, body));
    await hooks.register(rateLimit, { global: false, errorResponseBuilder: (_r, c) => Object.assign(new Error(`rate limit exceeded, retry in ${c.after}`), { statusCode: 429, code: 'RATE_LIMITED' }) });
    const page = (/** @type {FastifyReply} */ reply, /** @type {number} */ code, /** @type {string} */ title, /** @type {string} */ text, /** @type {string} */ form = '') => this.#page(reply, code, title, text, form);
    const limited = { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } };
    const token = (/** @type {FastifyRequest} */ r) => /** @type {{ token: string }} */ (r.params).token;
    const valid = (/** @type {string} */ t) => /^[A-Za-z0-9_-]{20,64}$/.test(t);
    const link = (/** @type {string} */ t) => SubscriberLinks.wellFormed(t);
    /** The subscriber a link route acted on, for the audit event (the route only knows the token). */
    const subscriberTarget = (/** @type {FastifyRequest} */ r) => ({ type: 'subscriber', id: String(/** @type {any} */ (r).auditSubscriber ?? '') });
    // Status page subscriptions: a form post, a confirmation link (a GET shows a button, the POST acts, so link scanners do nothing), an unsubscribe link.
    hooks.post('/status/subscribe', limited, async (request, reply) => {
      const email = new URLSearchParams(typeof request.body === 'string' ? request.body : '').get('email') ?? '';
      try {
        await this.service.subscribe(email);
      } catch (err) {
        const e = /** @type {StatusError} */ (err);
        if (e.code === 'INVALID_ARGUMENT') return page(reply, 400, 'Not an e-mail address', 'Go back and check the address.');
        if (e.code === 'SUBSCRIPTIONS_DISABLED') return page(reply, 404, 'Not available', 'Subscriptions are not offered here.');
        if (e.code === 'LIMIT_EXCEEDED') return page(reply, 503, 'Not available right now', 'The subscriber list is full.');
        throw err;
      }
      return page(reply, 200, 'Check your inbox', 'If the address can subscribe, a confirmation mail is on its way. Click the link in it to start getting updates.');
    });
    hooks.get('/status/subscribe/:token', limited, async (request, reply) => (valid(token(request)) ? page(reply, 200, 'Confirm your subscription', 'Get an e-mail when a service on this page goes down or recovers?', '<form method="post"><button type="submit">Confirm</button></form>') : page(reply, 404, 'Link not valid', 'This link is not valid.')));
    hooks.post('/status/subscribe/:token', limited, async (request, reply) => {
      try { if (!valid(token(request))) throw new StatusError('SUBSCRIBER_NOT_FOUND', 'bad token'); this.service.confirmSubscriber(token(request)); } catch (err) { if (/** @type {StatusError} */ (err).code === 'SUBSCRIBER_NOT_FOUND') return page(reply, 404, 'Link not valid', 'This link is not valid or was already used.'); throw err; }
      return page(reply, 200, 'Subscribed', 'You will get an e-mail when a service on this page goes down or recovers. Every mail has an unsubscribe link.');
    });
    hooks.get('/status/unsubscribe/:token', limited, async (request, reply) => (link(token(request)) ? page(reply, 200, 'Unsubscribe', 'Stop the status e-mails?', '<form method="post"><button type="submit">Unsubscribe</button></form>') : page(reply, 404, 'Link not valid', 'This link is not valid.')));
    hooks.post('/status/unsubscribe/:token', { config: { ...limited.config, audit: AuditClient.route('atc-status.subscriber.unsubscribe', subscriberTarget) } }, async (request, reply) => {
      try { if (!link(token(request))) throw new StatusError('SUBSCRIBER_NOT_FOUND', 'bad token'); /** @type {any} */ (request).auditSubscriber = this.service.unsubscribe(token(request)); } catch (err) { if (/** @type {StatusError} */ (err).code === 'SUBSCRIBER_NOT_FOUND') return page(reply, 404, 'Link not valid', 'This link is not valid or the address is no longer subscribed.'); throw err; }
      return page(reply, 200, 'Unsubscribed', 'You will not get status e-mails any more.');
    });
    // Signed, but every request costs an HMAC: a flood of bad signatures is cut off here.
    hooks.post('/v1/hooks/webhook-out', { config: { rateLimit: { max: 300, timeWindow: '1 minute' } } }, async (request, reply) => {
      const raw = typeof request.body === 'string' ? request.body : '';
      const r = await this.alerts.receive(raw, /** @type {string|undefined} */ (request.headers['x-webhook-signature']), { method: request.method, path: request.url });
      return reply.code(202).send({ received: true, ...r });
    });
  }

  /**
   * Subscriber preferences under the public `/status` prefix (the gateway's `status-page` route), from
   * the link in every subscriber mail; the link token (HMAC, `SubscriberLinks`) is the credential, no API
   * key. `GET` is the page. `POST` takes the page's form (`application/x-www-form-urlencoded`, answers
   * HTML) or the same choices as JSON (`application/json`, `{ monitors?, digest? }`, answers
   * `{ id, monitors, digest }` and the JSON error envelope). Rate limited per address like the other links.
   * @param {FastifyInstance} prefs
   */
  async #registerPreferences(prefs) {
    // Only the two body forms: anything else (text/plain included) is 415.
    prefs.removeContentTypeParser('text/plain');
    prefs.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_request, body, done) => done(null, body));
    await prefs.register(rateLimit, { global: false, errorResponseBuilder: (_r, c) => Object.assign(new Error(`rate limit exceeded, retry in ${c.after}`), { statusCode: 429, code: 'RATE_LIMITED' }) });
    const page = (/** @type {FastifyReply} */ reply, /** @type {number} */ code, /** @type {string} */ title, /** @type {string} */ text, /** @type {string} */ form = '') => this.#page(reply, code, title, text, form);
    const notValid = (/** @type {FastifyReply} */ reply) => page(reply, 404, 'Link not valid', 'This link is not valid or the address is no longer subscribed.');
    const params = { type: 'object', properties: { token: { type: 'string', minLength: 1, maxLength: 128 } }, required: ['token'] };
    const token = (/** @type {FastifyRequest} */ r) => /** @type {{ token: string }} */ (r.params).token;
    prefs.get('/status/preferences/:token', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } }, schema: { params } }, async (request, reply) => {
      if (!SubscriberLinks.wellFormed(token(request))) return notValid(reply);
      try {
        const s = this.service.subscriberOf(token(request));
        return page(reply, 200, 'Your status e-mails', `Choose what ${s.email} hears about.`, StatusPage.preferencesForm(this.service.publicMonitors(), StatusService.preferencesOf(s)));
      } catch (err) { if (/** @type {StatusError} */ (err).code === 'SUBSCRIBER_NOT_FOUND') return notValid(reply); throw err; }
    });
    prefs.post('/status/preferences/:token', {
      config: {
        rateLimit: { max: 10, timeWindow: '1 minute' },
        audit: AuditClient.route('atc-status.subscriber.preferences', (r) => ({ type: 'subscriber', id: String(/** @type {any} */ (r).auditSubscriber ?? '') }), (r) => /** @type {any} */ (r).auditPreferences),
      },
      schema: {
        params,
        body: { content: { 'application/json': { schema: Schemas.preferences }, 'application/x-www-form-urlencoded': { schema: { type: 'string', maxLength: 4_096 } } } },
      },
    }, async (request, reply) => {
      const json = typeof request.body !== 'string';
      if (!SubscriberLinks.wellFormed(token(request))) {
        if (json) throw new StatusError('SUBSCRIBER_NOT_FOUND', 'this link is not valid');
        return notValid(reply);
      }
      /** @type {{ monitors?: string[]|null, digest?: 'none'|'daily'|'weekly' }} */
      let input;
      if (json) input = /** @type {any} */ (request.body);
      else {
        const form = new URLSearchParams(/** @type {string} */ (request.body));
        input = { monitors: form.getAll('monitor').slice(0, 100), digest: /** @type {'none'|'daily'|'weekly'} */ (form.get('digest') ?? 'none') };
      }
      try {
        const r = this.service.setPreferences(token(request), input);
        /** @type {any} */ (request).auditSubscriber = r.id;
        /** @type {any} */ (request).auditPreferences = { digest: r.digest, monitors: r.monitors?.length ?? 'all' };
        if (json) return r;
      } catch (err) {
        if (json) throw err;
        const code = /** @type {StatusError} */ (err).code;
        if (code === 'SUBSCRIBER_NOT_FOUND') return notValid(reply);
        if (code === 'INVALID_ARGUMENT') return page(reply, 400, 'Not saved', /** @type {Error} */ (err).message);
        throw err;
      }
      return page(reply, 200, 'Saved', 'Your choices are saved. Every mail has a link back to this page.');
    });
  }

  /** A small HTML page of the subscriber links. @param {FastifyReply} reply @param {number} code @param {string} title @param {string} text @param {string} [form] */
  #page(reply, code, title, text, form = '') {
    return reply.code(code).header('content-security-policy', StatusPage.CSP).header('cache-control', 'no-store').header('referrer-policy', 'no-referrer').type('text/html; charset=utf-8').send(StatusPage.message(this.config.page.title, title, text, form, `${this.config.page.publicUrl ?? ''}/status`));
  }

  /** @param {FastifyInstance} app */
  #registerPublic(app) {
    const { config } = this;
    const cache = `public, max-age=${this.config.page.cacheSec}`;
    // Heartbeats: a cron job or script pings its monitor; the token in the path is the credential (no API key).
    app.route({
      method: ['GET', 'POST'], url: '/v1/ping/:id/:token', logLevel: 'warn', schema: { params: Schemas.pingParams },
      handler: async (request, reply) => {
        const { id, token } = /** @type {{ id: string, token: string }} */ (request.params);
        await this.service.ping(id, token);
        return reply.code(204).send();
      },
    });
    app.get('/status', { logLevel: 'warn' }, async (_request, reply) => {
      reply.header('content-security-policy', StatusPage.CSP).header('cache-control', cache).header('referrer-policy', 'no-referrer').type('text/html; charset=utf-8');
      return StatusPage.render(this.service.publicSummary());
    });
    app.get('/status/summary.json', { logLevel: 'warn' }, async (_request, reply) => {
      reply.header('cache-control', cache).header('access-control-allow-origin', '*');
      return this.service.publicSummary();
    });
    // RSS 2.0 of incidents and maintenance on public monitors; rendered at most once a minute. Also under /status,
    // so the gateway's /status route (the only public prefix of this service) serves it.
    app.get('/feed.xml', { logLevel: 'warn' }, (_request, reply) => this.#feed(reply));
    app.get('/status/feed.xml', { logLevel: 'warn' }, (_request, reply) => this.#feed(reply));
  }

  /** @param {FastifyReply} reply */
  async #feed(reply) {
    const { config } = this;
    const s = this.service;
    const now = s.now();
    if (!s.feedCache || now - s.feedCache.at >= StatusService.FEED_CACHE_MS) {
      s.feedCache = { at: now, value: Feed.render({ title: config.page.title, link: `${config.page.publicUrl ?? ''}/status`, updatedAt: now, entries: s.feedEntries() }) };
    }
    return reply.header('cache-control', `public, max-age=${StatusService.FEED_CACHE_MS / 1000}`).type('application/rss+xml; charset=utf-8').send(s.feedCache.value);
  }

  /** @param {FastifyInstance} api */
  async #registerV1(api) {
    api.addHook('onRequest', this.auth.hook);
    await api.register(rateLimit, {
      max: this.config.rateLimitMax,
      timeWindow: '1 minute',
      keyGenerator: (request) => request.apiKey.id,
      errorResponseBuilder: (_request, context) => Object.assign(new Error(`rate limit exceeded, retry in ${context.after}`), { statusCode: 429, code: 'RATE_LIMITED' }),
    });
    const s = this.service;
    const read = { preValidation: ApiKeyAuth.require('read') };
    const write = { preValidation: ApiKeyAuth.require('write') };
    const admin = { preValidation: ApiKeyAuth.require('admin') };
    const mid = (/** @type {FastifyRequest} */ r) => /** @type {{ id: string }} */ (r.params).id;
    const target = (/** @type {FastifyRequest} */ r) => ({ type: 'monitor', id: mid(r) });

    api.get('/monitors', read, async () => ({ items: s.list().map((m) => Views.monitor(m, s)), nextCursor: null }));

    api.put('/monitors/:id', { config: { audit: AuditClient.route('atc-status.monitor.upsert', target, (r, b) => ({ created: b?.created, settings: StatusApi.auditSettings(r.body) })) }, ...write, schema: { params: Schemas.monitorParams, body: Schemas.putMonitor } }, async (request, reply) => {
      const { monitor, created, pingToken } = s.put(mid(request), /** @type {any} */ (request.body ?? {}), request.apiKey.id);
      return reply.code(created ? 201 : 200).send({ created, monitor: Views.monitor(monitor, s), ...(pingToken ? { pingToken, pingPath: `/v1/ping/${monitor.id}/${pingToken}` } : {}) });
    });

    api.get('/monitors/:id', { ...read, schema: { params: Schemas.monitorParams } }, async (request) => {
      const m = s.get(mid(request));
      const open = s.store.openOf(m.id);
      return { monitor: Views.monitor(m, s), uptime: { '24h': s.uptime(m.id, 1), '7d': s.uptime(m.id, 7), '30d': s.uptime(m.id, 30) }, openIncident: open ? Views.incident(open, s.now()) : null };
    });

    // A post-mortem may be 20 000 characters: up to 6 bytes each once JSON-escaped, so this route takes more than BODY_LIMIT.
    api.patch('/incidents/:id', { bodyLimit: Math.max(this.config.bodyLimit, StatusApi.POSTMORTEM_BODY_LIMIT), config: { audit: AuditClient.route('atc-status.incident.postmortem', (r) => ({ type: 'incident', id: mid(r) }), (r) => ({ postmortem: /** @type {any} */ (r.body).postmortem === null ? 'cleared' : 'set', length: /** @type {any} */ (r.body).postmortem?.length ?? 0 })) }, ...write, schema: { params: Schemas.incidentParams, body: Schemas.patchIncident } }, async (request) => {
      const i = s.setPostmortem(mid(request), /** @type {{ postmortem: string|null }} */ (request.body).postmortem);
      return { incident: Views.incident(i, s.now()) };
    });

    api.delete('/monitors/:id', { config: { audit: AuditClient.route('atc-status.monitor.delete', target) }, ...admin, schema: { params: Schemas.monitorParams } }, async (request, reply) => {
      s.delete(mid(request));
      return reply.code(204).send();
    });

    api.post('/monitors/:id/check', { ...write, schema: { params: Schemas.monitorParams } }, async (request) => {
      const { result, monitor } = await s.checkNow(mid(request));
      return { check: { ok: result.ok, status: result.status, latencyMs: result.latencyMs, error: result.error }, monitor: Views.monitor(monitor, s) };
    });

    api.get('/monitors/:id/checks', { ...read, schema: { params: Schemas.monitorParams, querystring: Schemas.checksQuery } }, async (request) => {
      const m = s.get(mid(request));
      const q = /** @type {{ limit?: string, cursor?: string }} */ (request.query);
      const limit = q.limit ? Number(q.limit) : 50;
      const before = q.cursor ? Cursor.decode(q.cursor, PageCursor.isSeq).seq : Number.MAX_SAFE_INTEGER;
      const rows = s.store.checks(m.id, before, limit + 1);
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      return { items: page.map(Views.check), nextCursor: rows.length > limit && last ? Cursor.encode({ seq: last.seq }) : null };
    });

    api.get('/incidents', { ...read, schema: { querystring: Schemas.incidentsQuery } }, async (request) => {
      const q = /** @type {{ monitor?: string, state?: 'open'|'closed', limit?: string, cursor?: string }} */ (request.query);
      const limit = q.limit ? Number(q.limit) : 50;
      const before = q.cursor ? PageCursor.atId(q.cursor, 'inc') : undefined;
      const rows = s.store.incidents({ monitor: q.monitor, state: q.state, before, limit: limit + 1 });
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      return { items: page.map((i) => Views.incident(i, s.now())), nextCursor: rows.length > limit && last ? Cursor.encode({ at: last.opened_at, id: last.id }) : null };
    });

    api.get('/incidents/:id', { ...read, schema: { params: Schemas.incidentParams } }, async (request) => {
      const i = s.store.incident(mid(request));
      if (!i) throw new StatusError('INCIDENT_NOT_FOUND', `no incident "${mid(request)}"`);
      return { incident: Views.incident(i, s.now()), updates: s.store.updates(i.id).map(Views.update) };
    });

    api.post('/incidents/:id/updates', { config: { idempotent: true, audit: AuditClient.route('atc-status.incident.update', (r) => ({ type: 'incident', id: mid(r) }), (r) => ({ status: /** @type {any} */ (r.body).status })) }, ...write, schema: { params: Schemas.incidentParams, body: Schemas.incidentUpdate } }, async (request, reply) => {
      const r = s.updateIncident(mid(request), /** @type {any} */ (request.body), request.apiKey.id);
      return reply.code(201).send({ incident: Views.incident(r.incident, s.now()), updates: r.updates.map(Views.update) });
    });

    // ---- maintenance windows
    api.get('/maintenance', { ...read, schema: { querystring: Schemas.maintenanceQuery } }, async (request) => {
      const q = /** @type {{ state?: 'current'|'upcoming'|'past', limit?: string, cursor?: string }} */ (request.query);
      const r = s.listMaintenance({ state: q.state, limit: q.limit ? Number(q.limit) : 50, cursor: q.cursor });
      const now = s.now();
      return { items: r.items.map((w) => Views.maintenance(w, now)), nextCursor: r.nextCursor };
    });
    api.patch('/maintenance/:id', { config: { audit: AuditClient.route('atc-status.maintenance.update', (r) => ({ type: 'maintenance', id: mid(r) }), (r) => ({ fields: Object.keys(/** @type {object} */ (r.body)).sort() })) }, ...write, schema: { params: Schemas.maintenanceParams, body: Schemas.patchMaintenance } }, async (request) => ({ maintenance: Views.maintenance(s.updateMaintenance(mid(request), /** @type {any} */ (request.body)), s.now()) }));
    api.post('/maintenance', { config: { idempotent: true, audit: AuditClient.route('atc-status.maintenance.create', (_r, b) => ({ type: 'maintenance', id: b?.maintenance?.id ?? '' }), (r) => ({ startsAt: /** @type {any} */ (r.body).startsAt, endsAt: /** @type {any} */ (r.body).endsAt })) }, ...write, schema: { body: Schemas.createMaintenance } }, async (request, reply) => reply.code(201).send({ maintenance: Views.maintenance(s.createMaintenance(/** @type {any} */ (request.body), request.apiKey.id), s.now()) }));
    api.delete('/maintenance/:id', { config: { audit: AuditClient.route('atc-status.maintenance.delete', (r) => ({ type: 'maintenance', id: mid(r) })) }, ...admin, schema: { params: Schemas.maintenanceParams } }, async (request, reply) => { s.deleteMaintenance(mid(request)); return reply.code(204).send(); });

    // ---- status page subscribers (addresses: admin keys only)
    api.get('/subscribers', { ...admin, schema: { querystring: Schemas.subscribersQuery } }, async (request) => {
      const q = /** @type {{ limit?: string, cursor?: string }} */ (request.query);
      const limit = q.limit ? Number(q.limit) : 100;
      const rows = s.store.subscribers(limit + 1, q.cursor ? PageCursor.id(q.cursor, 'sub') : undefined);
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      return { items: page.map(Views.subscriber), nextCursor: rows.length > limit && last ? Cursor.encode({ id: last.id }) : null, counts: s.store.subscriberCounts(), enabled: s.subscriptionsEnabled };
    });
    api.delete('/subscribers/:id', { config: { audit: AuditClient.route('atc-status.subscriber.delete', (r) => ({ type: 'subscriber', id: mid(r) })) }, ...admin, schema: { params: Schemas.subscriberParams } }, async (request, reply) => { s.deleteSubscriber(mid(request)); return reply.code(204).send(); });

    api.get('/alerts', { ...read, schema: { querystring: Schemas.alertsQuery } }, async (request) => {
      const q = /** @type {{ state?: 'open'|'acked', limit?: string, cursor?: string }} */ (request.query);
      const limit = q.limit ? Number(q.limit) : 50;
      const before = q.cursor ? PageCursor.atId(q.cursor, 'alr') : undefined;
      const rows = s.store.alerts({ state: q.state, before, limit: limit + 1 });
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      return { items: page.map(Views.alert), nextCursor: rows.length > limit && last ? Cursor.encode({ at: last.last_at, id: last.id }) : null };
    });

    api.post('/alerts/:id/ack', { config: { idempotent: true, audit: AuditClient.route('atc-status.alert.ack', (r) => ({ type: 'alert', id: mid(r) })) }, ...write, schema: { params: Schemas.alertParams } }, async (request) => ({ alert: Views.alert(this.alerts.ack(mid(request), request.apiKey.id)) }));

    api.get('/stats', read, async () => s.stats());
  }

  /**
   * Monitor settings for the audit event: alert recipients and the webhook URL are reduced to counts
   * and flags (addresses are personal data, a URL may carry a token).
   * @param {unknown} body
   */
  static auditSettings(body) {
    const b = /** @type {Record<string, any>} */ (body ?? {});
    if (!b.alerts) return b;
    return { ...b, alerts: { emails: b.alerts.emails?.length ?? 0, webhook: Boolean(b.alerts.webhookUrl), severity: b.alerts.severity ?? 'all' } };
  }

  /** @param {FastifyInstance} ops */
  #registerMetrics(ops) {
    ops.addHook('onRequest', this.auth.hook);
    ops.get('/metrics', { logLevel: 'warn', preValidation: ApiKeyAuth.require('read') }, async (_request, reply) => {
      const s = this.service;
      const ms = s.list();
      const label = (/** @type {string} */ v) => v.replace(/[\\"\n]/g, '\\$&');
      reply.type('text/plain; version=0.0.4; charset=utf-8');
      return [
        '# HELP status_monitor_up Whether the last check of a monitor succeeded (1) or not (0); absent before the first check.',
        '# TYPE status_monitor_up gauge',
        ...ms.filter((m) => m.last_ok !== null && m.paused === 0).map((m) => `status_monitor_up{monitor="${label(m.id)}"} ${m.last_ok}`),
        '# HELP status_check_latency_ms Latency of the last check.',
        '# TYPE status_check_latency_ms gauge',
        ...ms.filter((m) => m.last_latency_ms !== null).map((m) => `status_check_latency_ms{monitor="${label(m.id)}"} ${m.last_latency_ms}`),
        '# HELP status_incident_open Whether a monitor has an open incident.',
        '# TYPE status_incident_open gauge',
        ...ms.map((m) => `status_incident_open{monitor="${label(m.id)}"} ${s.store.openOf(m.id) ? 1 : 0}`),
        ...AuditMetrics.lines(this.audit),
        ...(this.publisher?.metricLines() ?? []),
        ...(this.heartbeat?.metricLines() ?? []),
        ...s.outbox.metricLines(),
        ...(this.mailer?.metricLines() ?? []),
        '# HELP status_alerts_open Alerts that are not acknowledged yet, by severity.',
        '# TYPE status_alerts_open gauge',
        `status_alerts_open{severity="critical"} ${s.store.alertCounts().critical}`,
        `status_alerts_open{severity="warning"} ${s.store.alertCounts().open - s.store.alertCounts().critical}`,
        '# HELP status_process_uptime_seconds Process uptime.',
        '# TYPE status_process_uptime_seconds gauge',
        `status_process_uptime_seconds ${process.uptime().toFixed(0)}`,
        '',
      ].join('\n');
    });
  }
}
