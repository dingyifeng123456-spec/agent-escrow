'use strict';

const { Store } = require('./db');
const { Indexer } = require('./indexer');
const { WebhookDispatcher } = require('./webhooks');
const { MockSource } = require('./mock');
const { ChainSource } = require('./chain');
const { createServer } = require('./server');
const { sanitizeErrorMessage } = require('./errors');

// Pick the data source. "auto" prefers the chain and falls back to
// mock demo data only when genlayer-js is not installed, so a fresh
// checkout runs with no setup while a production install (with the
// dependency present) always reads the contract. A chain that is
// installed but unreachable never silently becomes mock data: the
// indexer records the error and the API serves the last cache.
async function resolveSource(config, logger = console, deps = {}) {
  if (config.dataSource === 'mock') return new MockSource();
  const chain = new ChainSource(config, deps);
  if (config.dataSource === 'chain') {
    await chain.init();
    return chain;
  }
  try {
    await chain.init();
    return chain;
  } catch (error) {
    if (error.code === 'GENLAYER_JS_MISSING') {
      logger.warn(
        '[backend] genlayer-js not installed; serving mock demo data. ' +
          'Run `npm install` for chain reads, or set DATA_SOURCE=mock to silence this.',
      );
      return new MockSource();
    }
    throw error;
  }
}

async function createApp(config, logger = console) {
  const store = new Store(config.dbPath, { logger });
  let source;
  try {
    source = await resolveSource(config, logger);
  } catch (error) {
    // Do not leak the open database handle (or the instance
    // lock it holds) on a failed start.
    store.close();
    throw error;
  }
  const dispatcher = new WebhookDispatcher(store, config, { logger });
  // Held until the first sync validates the cache (see
  // start()): the server binds before that sync, and no
  // management request in that window may flush recovered
  // deliveries early by kicking the dispatcher.
  dispatcher.held = true;
  const indexer = new Indexer({ source, store, dispatcher, config, logger });
  // Lifecycle gate shared with the server's health report.
  // The server binds before the first sync so liveness
  // answers during startup, while readiness stays 503
  // (`starting`) until that sync finishes; on shutdown
  // readiness flips (`shutting_down`) before the server stops
  // accepting and the drain begins.
  const lifecycle = { startupComplete: false, shuttingDown: false };
  const server = createServer({
    store, indexer, dispatcher, config, source, lifecycle, logger,
  });
  let listenPromise = null;
  let listenSettled = false;
  let closePromise = null;
  let bound = false;

  // Bind, wrapping the OS error. A bind failure (port in use,
  // address not available, permission) rejects instead of
  // hanging forever or crashing as an unhandled 'error'
  // event -- and, because binding is now the first startup
  // step, it happens before any identity cancellation,
  // outbox recovery, sync or delivery: a process that could
  // not claim its port emits nothing.
  function bind() {
    return new Promise((resolve, reject) => {
      const onError = (error) => {
        const wrapped = new Error(
          `failed to listen on ${config.host}:${config.port}: ${error.message}`,
        );
        wrapped.code = error.code;
        wrapped.cause = error;
        reject(wrapped);
      };
      server.once('error', onError);
      server.listen(config.port, config.host, () => {
        server.removeListener('error', onError);
        // After a successful bind, a late server error is
        // logged and isolated rather than crashing the process.
        server.on('error', (error) => {
          logger.error(`[backend] server error: ${sanitizeErrorMessage(error)}`);
        });
        resolve(server.address());
      });
    });
  }

  // Stop accepting new connections and drop idle ones;
  // in-flight requests finish on their own. Resolves when
  // the server is fully closed, or when the budget runs out
  // and remaining connections are force-closed.
  function closeServerWithin(remaining) {
    return new Promise((resolve) => {
      if (!server.listening) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        if (server.closeAllConnections) server.closeAllConnections();
        resolve();
      }, remaining());
      if (timer.unref) timer.unref();
      server.close(() => {
        clearTimeout(timer);
        resolve();
      });
      if (server.closeIdleConnections) server.closeIdleConnections();
    });
  }

  async function start() {
    const address = await bind();
    bound = true;
    if (lifecycle.shuttingDown) {
      // close() raced the bind and already owns shutdown;
      // do not sync, recover or send anything on its behalf.
      await closeServerWithin(() => 1000);
      return address;
    }
    logger.log(
      `[backend] bound http://${config.host}:${address.port}; ` +
        'first sync in progress (liveness up, readiness 503 until it finishes)',
    );
    try {
      // Identity before recovery: pending deliveries describe
      // the cache identity they were queued under, so when the
      // configured source/chain/contract no longer matches the
      // recorded cache_identity they are cancelled first --
      // recovering first would send stale notifications before
      // the first sync got a chance to clear the cache.
      indexer.cancelPendingOnIdentityMismatch();
      // Then outbox recovery: deliveries a previous process
      // left pending (for this identity) are re-queued even if
      // the first sync then fails. They are queued but not sent
      // yet: the chain may have reset while the process was
      // down under the same identity, and only the first sync
      // can tell. Sending is kicked after that sync, which
      // cancels the recovered rows first if it detects a reset
      // (and otherwise sends them ahead of any new events, in
      // queue order). A failed first sync still kicks: the old
      // cache is still being served, so its notifications are
      // still owed.
      dispatcher.recover({ kick: false });
      // First sync after the bind, gated by readiness above.
      // syncOnce records poll failures instead of throwing, so
      // a failed first sync still completes startup: /health
      // reports the error, readiness stays 503 on freshness,
      // and the poll loop keeps retrying.
      await indexer.syncOnce();
    } catch (error) {
      // Unexpected startup failure after a successful bind
      // (the sync itself does not throw for poll errors):
      // stop serving and do not kick recovered deliveries
      // into a half-started process. Rows stay pending for
      // the next start; the caller closes the app to release
      // the store and its instance lock.
      lifecycle.shuttingDown = true;
      await closeServerWithin(() => 1000);
      throw error;
    }
    if (lifecycle.shuttingDown) {
      // Shutdown began during the first sync and owns the
      // drain; starting the poll loop or releasing the
      // delivery hold here would resurrect work close() is
      // finishing. Queued rows stay pending for next start.
      return address;
    }
    dispatcher.held = false;
    dispatcher.kick();
    // Already synced above; do not immediately poll a second time.
    indexer.start(false);
    lifecycle.startupComplete = true;
    return address;
  }

  return {
    store,
    source,
    dispatcher,
    indexer,
    server,
    lifecycle,
    // Concurrent or repeated listen() calls share one startup.
    listen() {
      if (closePromise && (!listenPromise || listenSettled)) {
        const error = new Error('app is closed; create a new app to listen again');
        error.code = 'APP_CLOSED';
        return Promise.reject(error);
      }
      if (!listenPromise) {
        listenSettled = false;
        listenPromise = start().then(
          (address) => {
            listenSettled = true;
            return address;
          },
          (error) => {
            listenSettled = true;
            throw error;
          },
        ).catch((error) => {
          // A bind failure may be retried by the caller
          // (after freeing the port, say) until close() runs:
          // nothing was recovered, synced or sent. A failure
          // after a successful bind is terminal for this app.
          if (!bound && !closePromise) listenPromise = null;
          throw error;
        });
      }
      return listenPromise;
    },
    // Graceful shutdown with a hard deadline, in probe order:
    // flip readiness first, stop accepting new connections,
    // then drain -- stop polling, let an in-flight sync and
    // queued deliveries finish within the budget, then
    // force-close whatever is left. Undelivered outbox rows
    // stay pending and are recovered on next start, so the
    // deadline never loses a notification. Idempotent:
    // concurrent and repeated calls share one shutdown.
    close(timeoutMs = config.shutdownTimeoutMs ?? 10000) {
      if (closePromise) return closePromise;
      lifecycle.shuttingDown = true;
      closePromise = (async () => {
        const deadline = Date.now() + timeoutMs;
        const remaining = () => Math.max(0, deadline - Date.now());
        indexer.stop();
        // Initiate the server close before draining so no new
        // connection (or request) joins mid-shutdown; the
        // close itself is awaited after the drain, bounded
        // by the same deadline.
        const serverClosed = closeServerWithin(remaining);
        try {
          let idleTimer;
          await Promise.race([
            indexer.whenIdle(),
            new Promise((resolve) => {
              idleTimer = setTimeout(resolve, remaining());
              if (idleTimer.unref) idleTimer.unref();
            }),
          ]);
          clearTimeout(idleTimer);
          await dispatcher.stop(remaining());
          await serverClosed;
        } finally {
          // Release the database and its instance lock even
          // when a drain step throws, so a successor instance
          // can start against the same DB_PATH.
          store.close();
        }
      })();
      return closePromise;
    },
  };
}

module.exports = { createApp, resolveSource };
