'use strict';

const { loadConfig } = require('./config');
const { createApp } = require('./app');
const { sanitizeErrorMessage } = require('./errors');

async function main() {
  const config = loadConfig();
  const app = await createApp(config);

  // A stray rejected promise in a background path (a delivery, a
  // poll) is logged and isolated; it must not take the service
  // down with it. Delivery and indexer code already catch their
  // own errors, so reaching here is a bug worth seeing in logs.
  process.on('unhandledRejection', (reason) => {
    console.error(
      '[backend] unhandled rejection (isolated): ' +
        sanitizeErrorMessage(reason),
    );
  });

  // Signal handling is registered before listen(): startup
  // binds first and then runs the first sync, which can take
  // a while, and a SIGTERM in that window must still flip
  // readiness, stop accepting and drain within the budget
  // instead of killing the process mid-startup.
  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) {
      console.error('[backend] second signal received, exiting now');
      process.exit(1);
    }
    shuttingDown = true;
    console.log(`[backend] ${signal} received, shutting down`);
    // Hard stop shortly after the graceful deadline, whatever
    // app.close() is still waiting on.
    const hardStop = setTimeout(
      () => process.exit(1),
      (config.shutdownTimeoutMs || 10000) + 5000,
    );
    if (hardStop.unref) hardStop.unref();
    try {
      await app.close();
      process.exit(0);
    } catch (error) {
      console.error('[backend] shutdown error: ' + sanitizeErrorMessage(error));
      process.exit(1);
    }
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  try {
    const address = await app.listen();
    if (!shuttingDown) {
      console.log(
        `[backend] agent-escrow-backend ready on http://${config.host}:${address.port} ` +
          `(source=${app.source.kind}, contract=${config.contractAddress}, chain=${config.chainId}, ` +
          `poll=${config.pollIntervalMs}ms, db=${config.dbPath})`,
      );
    }
  } catch (error) {
    // A shutdown already in progress owns the exit; a startup
    // failure it raced is not a second, competing failure.
    if (shuttingDown) return;
    // Release the store and its instance lock so a corrected
    // restart (or a successor instance) is not refused by a
    // lock this process no longer needs.
    try {
      await app.close();
    } catch {
      // The startup error below is the one that matters.
    }
    throw error;
  }
}

main().catch((error) => {
  const code = error && error.code ? ` (${error.code})` : '';
  console.error(`[backend] failed to start${code}: ${sanitizeErrorMessage(error)}`);
  process.exit(1);
});
