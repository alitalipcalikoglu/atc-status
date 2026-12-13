// PM2 process file for this service. CommonJS on purpose: PM2 loads config files with require().
//   pm2 start ecosystem.config.cjs
//   pm2 save && pm2 startup     # persist across reboots
// Environment comes from ./.env via Node's --env-file, so secrets never sit in this file.
const path = require('node:path');

module.exports = {
  apps: [
    {
      name: 'atc-status',
      cwd: __dirname,
      script: 'src/index.js',
      node_args: ['--disable-warning=ExperimentalWarning', `--env-file=${path.join(__dirname, '.env')}`],
      exec_mode: 'fork',
      instances: 1,             // one process per SQLite file
      autorestart: true,
      exp_backoff_restart_delay: 200,
      max_restarts: 20,
      max_memory_restart: '300M',
      wait_ready: true,         // process.send('ready') after listen()
      listen_timeout: 10000,
      // SIGTERM: no new checks, the subscriber mail queue and the digest worker stop claiming, HTTP drains, running checks finish
      // (bounded by their timeout) with the alert they deliver (e-mail and monitor webhook side by side) while the subscriber mails
      // in flight end, publisher and audit drain, close. Must exceed the service's own force-exit (Config.forceExitMs = 60 000 longest
      // monitor timeout + max(NOTIFY_TIMEOUT_MS, ALERT_WEBHOOK_TIMEOUT_MS) + WEBHOOK_OUT_TIMEOUT_MS (5000 when events are off)
      // + AUDIT_DRAIN_MS + 5000 margin = 60 000 + max(10 000, 5 000) + 5 000 + 5 000 + 5 000 = 85 000 ms with the default .env);
      // raise it when you raise those.
      kill_timeout: 90000,
      merge_logs: true,
      env: { NODE_ENV: 'production' },
    },
  ],
};
