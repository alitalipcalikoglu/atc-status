import { NetGuard } from '@atc-web/atc-service-core/http';
import { AuditClient } from '@atc-web/atc-service-core/audit';
import { EventPublisher } from '@atc-web/atc-service-core/events';
import { Lifecycle } from '@atc-web/atc-service-core/lifecycle';
import { readServiceVersion } from '@atc-web/atc-service-core/fastify';
import { Config } from './config.js';
import { Database } from './db.js';
import { OutboundHeartbeat } from './net/outbound-heartbeat.js';
import { AlertOutbox } from './domain/alert-outbox.js';
import { AlertService } from './domain/alert-service.js';
import { StatusService } from './domain/status-service.js';
import { DigestWorker } from './domain/digest-worker.js';
import { SubscriberLinks } from './domain/subscriber-links.js';
import { SubscriberMailer } from './domain/subscriber-mailer.js';
import { MonitorAlerts } from './net/monitor-alerts.js';
import { StatusApi } from './http/status-api.js';
import { Checker } from './net/checker.js';
import { Notifier } from './net/notifier.js';
import { StatusStore } from './store/status-store.js';

/** Composition root: wires configuration, storage, checker and HTTP, runs the check loop, owns the lifecycle. */
export class Application {
  static MAINTAIN_MS = 3_600_000;
  /** How often ended recurring maintenance windows get their next occurrence. */
  static ROLL_MS = 60_000;

  /** @param {Config} config */
  constructor(config) {
    this.config = config;
    this.version = readServiceVersion(import.meta.url);
    this.audit = new AuditClient({ target: config.audit });
    this.publisher = new EventPublisher({ source: 'atc-status', target: config.webhookOut });
    this.db = new Database(config.dbPath, { backupDir: config.dbBackupDir });
    this.store = new StatusStore(this.db);
    const notifier = config.notify ? new Notifier(config.notify) : null;
    const links = SubscriberLinks.from(config, this.store);
    this.outbox = new AlertOutbox({ store: this.store, notifier, webhooks: new MonitorAlerts({ webhook: config.alertWebhook }), config });
    this.alerts = new AlertService({ config, store: this.store, outbox: this.outbox });
    this.mailer = new SubscriberMailer({ store: this.store, notifier, links, config });
    this.service = new StatusService({
      config, store: this.store,
      checker: new Checker({ guard: new NetGuard(config.target), dnsServers: [...config.dnsServers], tlsWarnDays: config.tlsWarnDays }),
      notifier,
      publisher: this.publisher,
      alerts: this.alerts,
      outbox: this.outbox,
      mailer: this.mailer,
      links,
    });
    this.digests = new DigestWorker({ store: this.store, mailer: this.mailer, hourUtc: config.digestHourUtc });
    this.heartbeat = config.heartbeat ? new OutboundHeartbeat(config.heartbeat) : null;
    /** @type {import('fastify').FastifyInstance|null} */
    this.app = null;
    /** @type {NodeJS.Timeout[]} */
    this.timers = [];
    /** @type {(reason: string) => Promise<void>} */
    this.shutdown = async () => {};
  }

  /** Build from `process.env`; exits with a readable message on bad configuration. */
  static fromEnv() {
    try {
      return new Application(Config.fromEnv());
    } catch (err) {
      if (err instanceof Error && err.name === 'ConfigError') {
        console.error(`configuration error: ${err.message}`);
        process.exit(1);
      }
      throw err;
    }
  }

  async start() {
    const { config } = this;
    const app = await new StatusApi({ config, audit: this.audit, publisher: this.publisher, heartbeat: this.heartbeat ?? undefined, service: this.service, alerts: this.alerts, db: this.db, version: this.version, mailer: this.mailer }).build();
    this.app = app;
    this.service.logger = app.log;
    this.alerts.logger = app.log;
    this.outbox.logger = app.log;
    this.mailer.logger = app.log;
    this.digests.logger = app.log;
    this.service.seed();
    const roll = () => {
      try {
        const n = this.service.rollMaintenance();
        if (n) app.log.info({ created: n }, 'recurring maintenance windows scheduled');
      } catch (err) { app.log.error({ err }, 'recurring maintenance failed'); }
    };
    roll();
    const maintain = () => {
      try {
        const r = this.service.maintain();
        if (r.checks || r.incidents) app.log.info(r, 'status retention');
      } catch (err) { app.log.error({ err }, 'status retention failed'); }
    };
    maintain();
    const { shutdown } = Lifecycle.install({
      // Order and budget: core README "Shutdown order"; forceExitMs is derived in Config, kill_timeout in ecosystem.config.cjs exceeds it.
      forceExitMs: config.forceExitMs,
      log: app.log,
      steps: [
        () => { for (const t of this.timers) clearInterval(t); this.heartbeat?.stop(); this.digests.stop(); this.mailer.stop(); this.outbox.stop(); this.service.stopping.abort(); },
        () => this.app?.close(),
        // Workers: the running checks and the alerts and subscriber mails in flight end side by side; what a last check queues waits for the next start.
        () => Promise.all([this.service.idle(), this.outbox.idle(), this.mailer.idle()]),
        () => this.publisher.close(config.publisherCloseMs),
        async () => { const left = await this.audit.drain({ timeoutMs: config.auditDrainMs }); if (left.pending) app.log.warn(left, 'audit backlog not delivered within AUDIT_DRAIN_MS; the remaining events are lost'); },
        () => this.audit.close(),
        () => this.db.close(),
      ],
    });
    this.shutdown = shutdown;
    this.audit.logger = app.log;
    this.publisher.logger = app.log;
    if (this.heartbeat) this.heartbeat.logger = app.log;
    this.audit.start();
    await app.listen({ port: config.port, host: config.host });
    app.log.info({ tls: config.tls !== null, monitors: this.store.count(), notify: config.notify !== null }, config.tls ? 'serving HTTPS' : 'serving plain HTTP, terminate TLS at a reverse proxy');
    if (process.send) process.send('ready'); // PM2 wait_ready
    this.timers.push(setInterval(() => { this.service.runDue(); }, config.limits.tickMs), setInterval(maintain, Application.MAINTAIN_MS), setInterval(roll, Application.ROLL_MS));
    for (const t of this.timers) t.unref();
    this.heartbeat?.start();
    if (this.outbox.enabled) this.outbox.start();
    if (this.service.subscriptionsEnabled) {
      this.mailer.start();
      this.digests.start();
    }
  }
}
