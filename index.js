'use strict';

const { loadConfig, createServer } = require('./src/server');

function registerShutdownHandlers(server, options) {
  const settings = options || {};
  const timeout = settings.shutdownTimeoutMs || 10000;
  const targetProcess = settings.processRef || process;
  const exitOnStop = settings.exitOnStop !== false;
  let shuttingDown = false;

  async function shutdown() {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;

    try {
      await server.stop({ timeout });
      if (exitOnStop) {
        targetProcess.exit(0);
      }
    } catch (err) {
      if (exitOnStop) {
        targetProcess.exit(1);
      }
    }
  }

  targetProcess.once('SIGTERM', shutdown);
  targetProcess.once('SIGINT', shutdown);

  return () => {
    targetProcess.removeListener('SIGTERM', shutdown);
    targetProcess.removeListener('SIGINT', shutdown);
  };
}

async function start(env, options) {
  const config = loadConfig(env || process.env);
  const server = await createServer(config);
  const detachSignals = registerShutdownHandlers(server, {
    shutdownTimeoutMs: config.shutdownTimeoutMs,
    ...(options || {})
  });

  server.ext('onPostStop', () => {
    detachSignals();
  });

  await server.start();
  if (!options || !options.silent) {
    process.stdout.write(`Proxy listening on ${server.info.uri}\n`);
  }
  return server;
}

if (require.main === module) {
  start().catch((err) => {
    process.stderr.write(`Startup failed: ${err.message}\n`);
    process.exit(1);
  });
}

module.exports = {
  createServer,
  loadConfig,
  registerShutdownHandlers,
  start
};
