'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { sanitizeErrorMessage } = require('./errors');
const {
  canonicalWebhookEvents, canonicalWebhookUrl,
} = require('./webhooks');
const {
  InvalidCursorError,
  cursorFingerprint,
  encodeCursor,
  decodeCursor,
  exactPosition,
} = require('./cursor');
const { listActionable } = require('./actionable');
const { milestoneResultRecorded } = require('./normalize');
const { buildFollowerCount } = require('./following');
const { buildSellerAvailability } = require('./availability');
const { buildBuyerSpendingLimits } = require('./spending-limits');

// SQLite cache for indexed chain state plus webhook subscriptions
// and their delivery log. Uses the node:sqlite module built into
// Node >= 22.5, so there is no native dependency to install.

// The database holds webhook signing secrets (and stored
// idempotent responses, which can contain one), so on POSIX
// the file is owner-only (0600) and a directory the service
// creates for it is 0700. A pre-existing file found broader
// than 0600 is tightened and warned about at startup. A
// pre-existing directory found broader than 0700 is only
// warned about: it may be a shared parent (a project
// checkout, /tmp) the service does not own and must not
// re-permission under other users, so the operator decides.
const POSIX = process.platform !== 'win32';

// Seller-stats rules, mirroring the contract constants of the
// same names: a result is successful only at a seller share of
// at least 50 percent, one buyer contributes at most three
// successful results to one seller, and one buyer contributes at
// most 10 GEN of counted value -- scored value toward the
// amount-weighted average, earned value toward the successful
// total -- so one outsized wash deal cannot outweigh the rest of
// a record or clear a successful-value floor alone. The bucket
// follows the outcome as well as the share: a timeout, an
// abandonment or a recorded cancellation always feeds the
// weighted average's failure bucket (a separate 50 GEN cap per
// buyer, five times the success cap) and contributes at most
// 49 percent to the plain and weighted averages, even when a
// partial release already paid most of the milestone before the
// remainder closed that way. The paid share still stands in the
// milestone record and the lifetime earned total; only the
// reputation inputs read the capped percent.
const SUCCESSFUL_MIN_PERCENT = 50;
const MAX_SUCCESSFUL_PER_BUYER = 3;
const MAX_REPUTATION_AMOUNT_PER_BUYER_WEI = 10000000000000000000n;
const FAILURE_OUTCOMES = new Set(['timeout', 'abandoned', 'cancelled']);
const FAILURE_REPUTATION_MAX_PERCENT = SUCCESSFUL_MIN_PERCENT - 1;
const MAX_FAILURE_REPUTATION_AMOUNT_PER_BUYER_WEI =
  5n * MAX_REPUTATION_AMOUNT_PER_BUYER_WEI;

// Whether a recorded result counts toward the seller's disputed
// total: only a dispute the buyer opened (`ever_disputed`, which
// survives withdrawal). A lapsed review window never counts: on
// the current contract it releases in full to the seller, and on
// the older deployment its review-timeout dispute alone never
// counted either.
// Cached payloads written before normalization materialized
// `ever_disputed` fall back to the dispute source, then to the
// current-dispute flag -- the contract's own fallback for
// milestones stored before the field existed.
function wasBuyerDisputed(milestone) {
  if (milestone.ever_disputed !== undefined
    && milestone.ever_disputed !== null) {
    return milestone.ever_disputed === true || milestone.ever_disputed === 1;
  }
  const source = String(milestone.dispute_source || '').trim().toLowerCase();
  if (source === 'review_timeout') return false;
  if (source === 'buyer') return true;
  return milestone.disputed === true || milestone.disputed === 1;
}

// Canonical decimal wei string: no leading zeros. Amounts
// are compared and sorted as strings (length first, then
// lexicographic), so a padded spelling stored verbatim
// would sort and filter as a longer amount than it is.
function canonicalWei(value) {
  const text = String(value ?? '0').trim();
  return /^\d+$/.test(text) ? text.replace(/^0+(?=\d)/, '') : text;
}

// A webhook address filter as registration stores it:
// trimmed, lowercased, blank as null (no filter). Anything
// that is not an address is left as written -- see
// webhookRow for why it must not fold to null.
function canonicalWebhookAddress(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (!text) return null;
  return /^0x[0-9a-fA-F]{40}$/.test(text) ? text.toLowerCase() : value;
}

// The text q searches, lowercased in JS. SQLite LOWER() folds
// ASCII only, so a title like "Änderung" never matched the
// JS-lowercased query word "änderung" when the fold happened
// in SQL. Folding both sides with the same JS toLowerCase --
// stored here, query words in listDeals, and the cursor
// fingerprint over those words -- keeps search and
// fingerprint in agreement for non-ASCII text too. The fold
// also composes Unicode to NFC on both sides: "café" written
// with a combining accent is the same word as the composed
// spelling, and a search must not split on which form the
// buyer's keyboard produced.
//
// Only whitelisted text fields are joined: the deal title and
// criteria, each milestone's title and criteria, and the
// delivery file-commitment names (so q finds a deal by the
// file it promised). Serialising the milestones whole also
// indexed every JSON key name and non-text value, so a query
// for "settlement_proposer", "judge_failures" or a state name
// matched deals whose public text never contained the word.
function dealSearchText(deal) {
  const source = deal && typeof deal === 'object' ? deal : {};
  const parts = [];
  const push = (value) => {
    if (typeof value === 'string' && value) parts.push(value);
  };
  push(source.title);
  push(source.criteria);
  // Category tags are public buyer text too: q finds a deal
  // by its classification even without the exact ?tag=.
  if (Array.isArray(source.tags)) {
    for (const tag of source.tags) push(tag);
  }
  const milestones = Array.isArray(source.milestones)
    ? source.milestones : [];
  for (const milestone of milestones) {
    if (!milestone || typeof milestone !== 'object') continue;
    push(milestone.title);
    push(milestone.criteria);
    const files = Array.isArray(milestone.delivery_files)
      ? milestone.delivery_files : [];
    for (const file of files) {
      if (file && typeof file === 'object') push(file.name);
    }
  }
  return parts.join('\n').toLowerCase().normalize('NFC');
}

// Distinct q words one search may carry. Every word is one
// LIKE scan over search_text, so an unbounded word count (the
// 200-character q cap still admits ~100 single-letter words)
// is a per-request cost lever; repeats of one word add scans
// without narrowing the result, so words are deduplicated
// before the cap is judged. The HTTP layer refuses an
// over-cap q with a 400; listDeals throws the same refusal
// for direct callers instead of silently searching a subset.
const MAX_Q_WORDS = 16;

function qWords(q) {
  if (!q) return [];
  const words = [...new Set(
    String(q).trim().toLowerCase().normalize('NFC')
      .split(/\s+/).filter(Boolean),
  )];
  if (words.length > MAX_Q_WORDS) {
    const error = new Error(
      `q must contain at most ${MAX_Q_WORDS} distinct words`,
    );
    error.code = 'Q_TOO_MANY_WORDS';
    throw error;
  }
  return words;
}

function octalMode(mode) {
  return `0${(mode & 0o777).toString(8).padStart(3, '0')}`;
}

function prepareDbPath(dbPath, logger) {
  const resolved = path.resolve(dbPath);
  const dir = path.dirname(resolved);
  let dirStat = null;
  try {
    dirStat = fs.statSync(dir);
  } catch {
    // Created below.
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!POSIX) return resolved;
  if (!dirStat) {
    // mkdir's mode is masked by the umask; assert 0700 on the
    // directory we just created.
    try {
      fs.chmodSync(dir, 0o700);
    } catch (error) {
      logger.warn(
        `[db] warning: could not set mode 0700 on database ` +
          `directory ${dir}: ${error.message}`,
      );
    }
  } else if (dirStat.isDirectory() && (dirStat.mode & 0o077) !== 0) {
    logger.warn(
      `[db] warning: database directory ${dir} has mode ` +
        `${octalMode(dirStat.mode)}, broader than 0700; the database ` +
        'holds webhook signing secrets -- restrict the directory ' +
        `(chmod 700 ${dir}) or move DB_PATH into a private directory`,
    );
  }
  let fileStat = null;
  try {
    fileStat = fs.statSync(resolved);
  } catch {
    // Created below.
  }
  if (fileStat && !fileStat.isFile()) {
    // Not a regular file (a directory, a device): let the
    // SQLite open below report it as it always has.
    return resolved;
  }
  if (!fileStat) {
    // Pre-create owner-only so SQLite never creates the file
    // broader under a permissive umask; a zero-byte file is an
    // empty database to SQLite. The chmod asserts 0600 even
    // under a umask that strips owner bits.
    const fd = fs.openSync(resolved, 'a', 0o600);
    fs.closeSync(fd);
    try {
      fs.chmodSync(resolved, 0o600);
    } catch (error) {
      logger.warn(
        `[db] warning: could not set mode 0600 on database ` +
          `file ${resolved}: ${error.message}`,
      );
    }
  } else if ((fileStat.mode & 0o077) !== 0) {
    logger.warn(
      `[db] warning: database file ${resolved} has mode ` +
        `${octalMode(fileStat.mode)}, broader than 0600; tightening ` +
        'to 0600 (it holds webhook signing secrets)',
    );
    try {
      fs.chmodSync(resolved, 0o600);
    } catch (error) {
      logger.warn(
        `[db] warning: could not tighten database file ` +
          `${resolved} to 0600: ${error.message}`,
      );
    }
  }
  return resolved;
}

// Single-instance lock: one process owns one database file.
// The indexer, the delivery outbox sequence allocation and the
// in-process caches all assume a single writer, so a second
// instance pointed at the same DB_PATH is refused at startup
// instead of racing the first (duplicate delivery sequences,
// double sends, cursor caches describing another writer's
// rows). The lock is an O_EXCL file next to the database
// (`<db>.lock`, mode 0600) holding the owner's pid, hostname
// and a random token; it is held for the Store's lifetime and
// removed by close() only if it is still ours.
//
// A lock left by a crashed process is reclaimed only when it
// names this hostname and a pid that no longer exists (or is
// unreadable and long past the create-then-write window).
// Anything else -- a live pid, another hostname, a fresh
// unreadable file -- refuses startup: pid reuse and shared
// filesystems make "probably dead" the unsafe guess, and the
// error tells the operator how to clear it once they have
// confirmed no instance is running. The database belongs on
// local persistent disk; O_EXCL and pid liveness do not make
// a network filesystem safe for two hosts.
function instanceLockPath(dbPath) {
  // Canonicalise so different spellings of one file (relative
  // vs absolute, symlinked directory) contend on one lock.
  let base = dbPath;
  try {
    base = fs.realpathSync(dbPath);
  } catch {
    try {
      base = path.join(
        fs.realpathSync(path.dirname(dbPath)),
        path.basename(dbPath),
      );
    } catch {
      // Keep the resolved path; the open below reports errors.
    }
  }
  return `${base}.lock`;
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to another user.
    return Boolean(error && error.code === 'EPERM');
  }
}

function acquireInstanceLock(dbPath, logger) {
  const lockPath = instanceLockPath(dbPath);
  const token = crypto.randomUUID();
  const hostname = os.hostname();
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    let fd;
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
    } catch (error) {
      if (!error || error.code !== 'EEXIST') throw error;
      if (reclaimStaleLock(lockPath, hostname, logger)) continue;
      // reclaimStaleLock throws the refusal itself when the
      // lock is held; reaching here means it vanished under
      // us, so retry the create.
      continue;
    }
    try {
      fs.writeFileSync(
        fd,
        `${JSON.stringify({
          pid: process.pid,
          hostname,
          token,
          started_at: new Date().toISOString(),
          db_path: dbPath,
        })}\n`,
      );
      try {
        fs.fsyncSync(fd);
      } catch {
        // Durability of the lock contents is best effort; the
        // O_EXCL create above is the exclusion itself.
      }
      if (POSIX) {
        try {
          fs.chmodSync(lockPath, 0o600);
        } catch (error) {
          logger.warn(
            `[db] warning: could not set mode 0600 on instance ` +
              `lock ${lockPath}: ${error.message}`,
          );
        }
      }
    } catch (error) {
      try {
        fs.closeSync(fd);
      } catch {
        // Already closed.
      }
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // Another starter may reclaim it as stale.
      }
      throw error;
    }
    let released = false;
    return {
      path: lockPath,
      release() {
        if (released) return;
        released = true;
        const stillOurs = () => {
          try {
            const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
            return parsed && parsed.token === token;
          } catch {
            return false;
          }
        };
        // Only remove the file while it still names us: if an
        // operator removed it and a successor started, that
        // successor's lock is not ours to delete. The handle
        // is closed before unlinking (Windows refuses to
        // unlink an open file); the file's presence keeps
        // refusing other starters until the unlink lands.
        const ours = stillOurs();
        try {
          fs.closeSync(fd);
        } catch {
          // Already closed.
        }
        if (ours && stillOurs()) {
          try {
            fs.unlinkSync(lockPath);
          } catch {
            // Already gone; a stale lock is reclaimed or
            // reported at the next start.
          }
        }
      },
    };
  }
  const error = new Error(
    `could not acquire the instance lock ${lockPath}; another ` +
      'instance may be starting against the same DB_PATH',
  );
  error.code = 'INSTANCE_LOCKED';
  error.fatal = true;
  throw error;
}

// Inspect an existing lock file. Returns true when a stale
// lock was moved aside and the caller should retry creating
// its own, false when the file vanished and the caller should
// simply retry, and throws INSTANCE_LOCKED when a live (or
// unverifiable) owner holds it.
function reclaimStaleLock(lockPath, hostname, logger) {
  let stat;
  let content;
  try {
    stat = fs.statSync(lockPath);
    content = fs.readFileSync(lockPath, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return false;
    throw error;
  }
  let parsed = null;
  try {
    parsed = JSON.parse(content);
  } catch {
    parsed = null;
  }
  const pid = parsed && Number.isInteger(parsed.pid) ? parsed.pid : null;
  const ownerHost = parsed && typeof parsed.hostname === 'string'
    ? parsed.hostname
    : null;
  const stale = (pid !== null && ownerHost === hostname
      && pid !== process.pid && !pidAlive(pid))
    // Unreadable contents are only stale once the file is far
    // older than the create-then-write window of a starting
    // instance; a fresh one may belong to a starter that has
    // not written its pid yet.
    || (pid === null && Date.now() - stat.mtimeMs > 30000);
  if (!stale) {
    const owner = pid !== null
      ? ` (pid ${pid}${ownerHost ? ` on ${ownerHost}` : ''})`
      : '';
    const error = new Error(
      `another instance is already running against this ` +
        `DB_PATH${owner}; refusing to start a second one. Stop ` +
        `the other instance first. If no instance is running, ` +
        `remove the stale lock file ${lockPath} and retry`,
    );
    error.code = 'INSTANCE_LOCKED';
    error.fatal = true;
    throw error;
  }
  // Move the stale file aside atomically instead of unlinking
  // it: of two starters racing to reclaim, only one rename
  // wins, and the loser retries against the winner's fresh
  // lock. Verify the moved file is the one inspected -- if a
  // fresh lock replaced it between inspection and rename, put
  // that lock back and let the retry refuse against it.
  const trash = `${lockPath}.stale-${process.pid}-${crypto.randomUUID()}`;
  try {
    fs.renameSync(lockPath, trash);
  } catch (error) {
    if (error && error.code === 'ENOENT') return false;
    throw error;
  }
  let movedContent = null;
  let movedStat = null;
  try {
    movedStat = fs.statSync(trash);
    movedContent = fs.readFileSync(trash, 'utf8');
  } catch {
    // Treated as a mismatch below.
  }
  const sameFile = movedContent === content
    && (!stat.ino || !movedStat || movedStat.ino === stat.ino);
  if (!sameFile) {
    try {
      fs.linkSync(trash, lockPath);
    } catch {
      // A lock already exists at the path; the moved file is
      // dropped below and the retry judges the current one.
    }
    try {
      fs.unlinkSync(trash);
    } catch {
      // Best effort cleanup.
    }
    return false;
  }
  try {
    fs.unlinkSync(trash);
  } catch {
    // Best effort cleanup; the lock path is already free.
  }
  logger.warn(
    `[db] warning: reclaimed stale instance lock ${lockPath}` +
      (pid !== null ? ` from dead pid ${pid}` : ' (unreadable contents)'),
  );
  return true;
}

class Store {
  constructor(dbPath, { logger = console } = {}) {
    this._logger = logger && typeof logger.warn === 'function' ? logger : console;
    // Health probes ask for the activity cursor and the
    // tombstone count on every request; both are cached on the
    // instance and maintained incrementally (see activityCursor)
    // instead of rescanning the whole log per probe. This is
    // sound for the supported deployment shape -- one process
    // owning one SQLite file, enforced by the instance lock
    // below; a second process writing the same file is
    // refused at startup.
    this._activityCursorCache = null;
    this._skippedTotalCache = null;
    this._txDepth = 0;
    // Prepared-statement cache (see _stmt).
    this._stmtCache = new Map();
    this._stmtCacheDb = null;
    this.dbPath = dbPath === ':memory:'
      ? dbPath
      : prepareDbPath(dbPath, this._logger);
    // Claim the file before opening or migrating it, so a
    // refused second instance never touches the database.
    // An in-memory database is private to this process by
    // construction and needs no lock.
    this._instanceLock = this.dbPath === ':memory:'
      ? null
      : acquireInstanceLock(this.dbPath, this._logger);
    this.lockPath = this._instanceLock ? this._instanceLock.path : null;
    // Opening can hit transient I/O errors on container and network
    // filesystems; the schema below is idempotent, so retry a few
    // times before giving up.
    let lastError;
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      try {
        this.db = new DatabaseSync(this.dbPath);
        // Rollback journal rather than WAL: WAL needs a memory-mapped
        // shared index that some filesystems refuse, and the failure
        // only surfaces on first write. This cache has a single
        // writer, so WAL would buy nothing.
        this.db.exec('PRAGMA journal_mode = DELETE;');
        this.db.exec('PRAGMA busy_timeout = 5000;');
        this._migrate();
        lastError = null;
        break;
      } catch (error) {
        lastError = error;
        try {
          if (this.db) this.db.close();
        } catch {
          // Already closed or never opened.
        }
        this.db = null;
        if (error.fatal) break;
        if (attempt < 5) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100 * attempt);
        }
      }
    }
    if (lastError) {
      // A failed start must not keep the file claimed.
      if (this._instanceLock) this._instanceLock.release();
      this._instanceLock = null;
      throw lastError;
    }
    if (POSIX && this.dbPath !== ':memory:') {
      // Re-assert after open/migration: the file (and a journal
      // sidecar, if one is present) must stay owner-only even
      // if something recreated it during startup.
      for (const candidate of [this.dbPath, `${this.dbPath}-journal`]) {
        try {
          if (fs.existsSync(candidate)) fs.chmodSync(candidate, 0o600);
        } catch (error) {
          this._logger.warn(
            `[db] warning: could not set mode 0600 on ${candidate}: ` +
              error.message,
          );
        }
      }
    }
  }

  // Schema migrations, keyed by PRAGMA user_version. Each step
  // runs in its own transaction together with the version bump,
  // so a crash mid-migration leaves the previous version intact
  // and the next start retries the same step. A database written
  // before versioning existed reports user_version 0 with the v1
  // tables (and possibly the v2 column) already present; every
  // step is written to be a no-op in that case. A database from
  // a newer release is refused rather than silently misread.
  _migrate() {
    const row = this._stmt('PRAGMA user_version').get();
    let version = Number(row.user_version || 0);
    if (version > Store.SCHEMA_VERSION) {
      const error = new Error(
        `database schema version ${version} is newer than this ` +
          `backend supports (${Store.SCHEMA_VERSION}); upgrade the backend ` +
          'or point DB_PATH at a different file',
      );
      error.code = 'SCHEMA_TOO_NEW';
      error.fatal = true;
      throw error;
    }
    while (version < Store.SCHEMA_VERSION) {
      const next = version + 1;
      try {
        this.transaction(() => {
          Store.MIGRATIONS[next](this.db);
          this.db.exec(`PRAGMA user_version = ${next}`);
        });
      } catch (error) {
        const wrapped = new Error(
          `database migration to schema version ${next} failed: ${error.message}`,
        );
        wrapped.code = 'SCHEMA_MIGRATION_FAILED';
        wrapped.fatal = true;
        wrapped.cause = error;
        throw wrapped;
      }
      version = next;
    }
    this.schemaVersion = version;
  }

  // Prepared statements, cached by SQL text. Every store
  // method used to prepare its statement on each call;
  // node:sqlite prepare is a full parse/plan, measured at
  // roughly 20x the cost of executing a cached point query,
  // and the hot paths (getWebhook/getDelivery per delivery
  // attempt, recordDelivery per attempt outcome, meta reads
  // per health probe) paid it on every call. The SQL this
  // class builds varies only by filter/sort combination --
  // values always ride as parameters -- so the distinct
  // texts are bounded; the cache still clears wholesale at
  // a generous cap rather than trusting that bound, and it
  // resets whenever the database handle is replaced (the
  // constructor's open retry), since a statement belongs to
  // the handle that prepared it. Schema changes happen only
  // in _migrate, before any cached statement but the
  // user_version pragma exists.
  _stmt(sql) {
    if (this._stmtCacheDb !== this.db) {
      this._stmtCache.clear();
      this._stmtCacheDb = this.db;
    }
    let statement = this._stmtCache.get(sql);
    if (!statement) {
      if (this._stmtCache.size >= 512) this._stmtCache.clear();
      statement = this.db.prepare(sql);
      this._stmtCache.set(sql, statement);
    }
    return statement;
  }

  // Idempotent: closing twice, or closing a store whose
  // database handle already went away, still releases the
  // instance lock exactly once.
  close() {
    try {
      if (this.db) this.db.close();
    } finally {
      this.db = null;
      this._stmtCache.clear();
      this._stmtCacheDb = null;
      if (this._instanceLock) this._instanceLock.release();
      this._instanceLock = null;
    }
  }

  // Run fn inside one transaction so a snapshot lands whole or not
  // at all; a crash mid-sync must not leave a half-updated cache
  // that the next diff then treats as truth. The callback must be
  // synchronous: an async callback would keep writing after the
  // COMMIT below (or after a rollback), outside any transaction,
  // so async/thenable callbacks are refused outright. A failed
  // transaction also invalidates the in-memory cursor/tombstone
  // caches: they are maintained incrementally as writes happen
  // inside the transaction, so a rollback would otherwise leave
  // them describing rows that no longer exist.
  //
  // Transactions nest via savepoints, so helpers that open
  // their own transaction (deleteWebhook, clearChainCache)
  // compose inside a caller's transaction instead of failing
  // with "cannot start a transaction within a transaction" --
  // and, worse, rolling the caller's work back in the attempt.
  // An inner failure rolls back to its savepoint only; the
  // caller decides whether the outer transaction still commits.
  transaction(fn) {
    if (typeof fn !== 'function') {
      throw new TypeError('transaction callback must be a function');
    }
    if (
      fn[Symbol.toStringTag] === 'AsyncFunction'
      || fn[Symbol.toStringTag] === 'AsyncGeneratorFunction'
      || fn[Symbol.toStringTag] === 'GeneratorFunction'
    ) {
      // A generator callback is just as deferred: calling it
      // runs none of the body, so the writes would land
      // whenever the iterator is later advanced.
      throw new TypeError(
        'transaction callback must be synchronous, not an async or generator function',
      );
    }
    const depth = this._txDepth || 0;
    const savepoint = `store_tx_${depth}`;
    this.db.exec(depth === 0 ? 'BEGIN' : `SAVEPOINT ${savepoint}`);
    this._txDepth = depth + 1;
    try {
      const result = fn();
      if (
        result !== null
        && (typeof result === 'object' || typeof result === 'function')
        && typeof result.then === 'function'
      ) {
        // Swallow the eventual rejection: the caller gets the
        // synchronous refusal below, not an unhandled rejection
        // from a callback that should never have been async.
        result.then(undefined, () => {});
        throw new TypeError(
          'transaction callback must be synchronous, not return a thenable',
        );
      }
      this.db.exec(depth === 0 ? 'COMMIT' : `RELEASE ${savepoint}`);
      return result;
    } catch (error) {
      try {
        if (depth === 0) {
          this.db.exec('ROLLBACK');
        } else {
          // Undo only this level's writes, then drop the
          // savepoint so the outer transaction can continue.
          this.db.exec(`ROLLBACK TO ${savepoint}`);
          this.db.exec(`RELEASE ${savepoint}`);
        }
      } catch {
        // No transaction active (e.g. COMMIT itself failed).
      }
      this._activityCursorCache = null;
      this._skippedTotalCache = null;
      throw error;
    } finally {
      this._txDepth = depth;
    }
  }

  // Cancel every queued notification: rows still pending or
  // mid-attempt are settled as failed with the given reason and
  // will not be recovered or sent. Returns how many rows were
  // cancelled. Safe to call inside a transaction (the update
  // joins it) or standalone.
  cancelPendingDeliveries(reason = 'cancelled: data source identity changed') {
    const result = this._stmt(
        "UPDATE webhook_deliveries SET status = 'failed', last_error = ?, " +
          'next_attempt_at = NULL ' +
          "WHERE status IN ('pending', 'delivering')",
      )
      .run(sanitizeErrorMessage(reason));
    const cancelled = Number(result.changes);
    if (cancelled > 0) {
      this._bumpDeliveryCounters({ deliveries_failed_total: cancelled });
    }
    return cancelled;
  }

  // Drop cached chain state (deals/activity/stats) when the service
  // is pointed at a different contract, or when the chain itself
  // reset under the same identity; webhook subscriptions and
  // their delivery log are operator state and survive. Queued
  // notifications describe the old cache, so they are cancelled
  // here in the same transaction; the indexer additionally
  // notifies the dispatcher after that transaction commits so
  // its in-memory queues, backoff timers and in-flight
  // attempts stop too, without losing them to a rollback.
  clearChainCache(reason = 'cancelled: data source identity changed') {
    let cancelled = 0;
    this.transaction(() => {
      this.db.exec('DELETE FROM deals');
      this.db.exec('DELETE FROM activity');
      this.db.exec('DELETE FROM activity_skipped');
      this.db.exec('DELETE FROM stats');
      this.db.exec(
        "DELETE FROM meta WHERE key IN ('baseline_done', 'cache_identity', " +
          "'last_source', 'activity_cursor', 'activity_chain_count', " +
          "'activity_floor', 'activity_baseline_until', 'last_skipped_deals', " +
          "'last_skipped_activity')",
      );
      // Queued notifications describe the old cache;
      // delivering them after the switch would report deals the
      // API no longer serves. Subscriptions themselves survive.
      cancelled = this.cancelPendingDeliveries(reason);
    });
    this._activityCursorCache = null;
    this._skippedTotalCache = 0;
    return cancelled;
  }

  // Delete cached deals absent from a complete snapshot (ghost
  // deals left by a chain reset or a removed mock deal), together
  // with their activity rows. Returns the removed deal ids.
  // Callers must only pass a snapshot already proven complete;
  // this is what keeps a truncated page from wiping the cache.
  deleteDealsNotIn(dealIds) {
    const keep = new Set(dealIds);
    const removed = this._stmt('SELECT deal_id FROM deals')
      .all()
      .map((row) => Number(row.deal_id))
      .filter((id) => !keep.has(id));
    for (const id of removed) {
      // Tombstone the removed entries first: their seqs are gone
      // on purpose, and the backfill cursor/gap check must not
      // treat them as a hole to refetch forever.
      this._stmt(
          'INSERT OR IGNORE INTO activity_skipped(seq, reason, created_at) ' +
            "SELECT seq, 'deal_removed', 0 FROM activity WHERE deal_id = ?",
        )
        .run(id);
      this._stmt('DELETE FROM activity WHERE deal_id = ?').run(id);
      this._stmt('DELETE FROM deals WHERE deal_id = ?').run(id);
    }
    // Coverage is unchanged (every removed seq was tombstoned
    // first), so the cursor cache stands; the tombstone count
    // may have grown.
    if (removed.length > 0) this._skippedTotalCache = null;
    return removed;
  }

  // -- meta ---------------------------------------------------------

  setMeta(key, value) {
    // The floor is the base the contiguous-coverage cursor is
    // measured from; moving it (in either direction) invalidates
    // the cached cursor.
    if (key === 'activity_floor') this._activityCursorCache = null;
    // The stored poll error is served from /health; redact and
    // cap it at the storage boundary so no caller can persist
    // an RPC URL key or an unbounded upstream message.
    const stored = key === 'last_error'
      ? sanitizeErrorMessage(value)
      : String(value);
    this._stmt(
        'INSERT INTO meta(key, value) VALUES(?, ?) ' +
          'ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      )
      .run(key, stored);
  }

  getMeta(key) {
    const row = this._stmt('SELECT value FROM meta WHERE key = ?').get(key);
    return row ? row.value : null;
  }

  // -- deals --------------------------------------------------------

  static hashPayload(payload) {
    return crypto.createHash('sha256').update(payload).digest('hex');
  }

  // Insert or update one deal. Returns { created, changed, previous }
  // so the indexer can diff state and raise webhook events.
  upsertDeal(deal, nowSeconds) {
    const payload = JSON.stringify(deal);
    const hash = Store.hashPayload(payload);
    const existing = this._stmt('SELECT payload, payload_hash, state FROM deals WHERE deal_id = ?')
      .get(deal.deal_id);

    if (existing && existing.payload_hash === hash) {
      return { created: false, changed: false, previous: null };
    }
    this._stmt(
        `INSERT INTO deals(deal_id, buyer, seller, seller_assigned, state,
                           amount_wei, title, created_at, payload, payload_hash, updated_at,
                           search_text)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(deal_id) DO UPDATE SET
           buyer = excluded.buyer,
           seller = excluded.seller,
           seller_assigned = excluded.seller_assigned,
           state = excluded.state,
           amount_wei = excluded.amount_wei,
           title = excluded.title,
           created_at = excluded.created_at,
           payload = excluded.payload,
           payload_hash = excluded.payload_hash,
           updated_at = excluded.updated_at,
           search_text = excluded.search_text`,
      )
      .run(
        deal.deal_id,
        deal.buyer,
        deal.seller,
        deal.seller_assigned ? 1 : 0,
        deal.state,
        canonicalWei(deal.amount_wei),
        deal.title || '',
        Number(deal.created_at || 0),
        payload,
        hash,
        nowSeconds,
        dealSearchText(deal),
      );
    return {
      created: !existing,
      changed: true,
      previous: existing ? JSON.parse(existing.payload) : null,
    };
  }

  getDeal(dealId) {
    const row = this._stmt('SELECT payload FROM deals WHERE deal_id = ?')
      .get(dealId);
    return row ? JSON.parse(row.payload) : null;
  }

  // filters: { state, buyer, seller, address, openOnly, q,
  //            minAmountWei, maxAmountWei, deadlineBefore, sort }
  // Pagination is offset-based by default; an opaque `cursor`
  // (the previous page's next_cursor) switches to keyset
  // paging strictly after that page's last row, so inserts or
  // deletes ahead of the cursor cannot repeat or skip rows.
  // Either way the result carries has_more/next_cursor, and
  // `total` always counts the whole filtered set.
  listDeals({
    offset = 0, limit = 50, state, buyer, seller, address, openOnly,
    q, tag, minAmountWei, maxAmountWei, deadlineBefore, sort, cursor,
  } = {}) {
    const sortKey = [
      'newest', 'oldest', 'amount_desc', 'amount_asc', 'ending_soon',
    ].includes(sort) ? sort : 'newest';
    // Deduplicated and capped once, so the fingerprint, the
    // LIKE scans and the word cap all judge the same word set.
    const words = qWords(q);
    const fingerprint = cursorFingerprint({
      state: state || null,
      buyer: buyer ? buyer.toLowerCase() : null,
      seller: seller ? seller.toLowerCase() : null,
      address: address ? address.toLowerCase() : null,
      openOnly: Boolean(openOnly),
      // q is AND-of-words: word order, case and repeats do not
      // change the result set, so they do not change the
      // fingerprint.
      q: words.length ? [...words].sort() : null,
      tag: tag ? String(tag).toLowerCase() : null,
      minAmountWei: minAmountWei === undefined
        ? null : String(minAmountWei).replace(/^0+(?=\d)/, ''),
      maxAmountWei: maxAmountWei === undefined
        ? null : String(maxAmountWei).replace(/^0+(?=\d)/, ''),
      deadlineBefore: deadlineBefore === undefined ? null : deadlineBefore,
      sort: sortKey,
    });
    let position = null;
    if (cursor !== undefined && cursor !== null) {
      if (offset) {
        throw new InvalidCursorError(
          'cursor and offset cannot be combined; page with one or the other',
        );
      }
      const spec = {
        newest: { id: 'int' },
        oldest: { id: 'int' },
        amount_desc: { len: 'int', amt: 'digits', id: 'int' },
        amount_asc: { len: 'int', amt: 'digits', id: 'int' },
        ending_soon: { dl: 'int', id: 'int' },
      }[sortKey];
      position = decodeCursor(cursor, 'deals', fingerprint, (pos, invalid) => {
        exactPosition(pos, spec, invalid);
        if (spec.amt && pos.amt.length !== pos.len) throw invalid('bad position');
        // The amount a cursor names is a stored canonical
        // wei string: a padded spelling ("0005", len 4) or a
        // length no uint256 amount reaches names no row this
        // list could have issued, and the keyset predicate
        // would page from a position that silently skips or
        // repeats rows instead of refusing the cursor.
        if (spec.amt && (pos.len > 78
            || (pos.amt.length > 1 && pos.amt.startsWith('0')))) {
          throw invalid('bad position');
        }
        return pos;
      });
    }
    const where = [];
    const params = [];
    if (openOnly) {
      // Match the contract's get_open_deals: a listing past its
      // deadline can no longer be accepted (the contract still
      // accepts at now == listing_deadline, hence >=), so it
      // is not "open"
      // even though its state is still LISTED until someone
      // cancels or triggers the expiry refund.
      where.push(
        "state = 'LISTED' AND (" +
          "COALESCE(CAST(json_extract(payload, '$.listing_deadline') AS INTEGER), 0) = 0 " +
          "OR CAST(json_extract(payload, '$.listing_deadline') AS INTEGER) >= " +
          "CAST(strftime('%s', 'now') AS INTEGER))",
      );
    }
    if (state) {
      where.push('state = ?');
      params.push(state);
    }
    if (buyer) {
      where.push('buyer = ?');
      params.push(buyer.toLowerCase());
    }
    if (seller) {
      where.push('seller = ? AND seller_assigned = 1');
      params.push(seller.toLowerCase());
    }
    if (address) {
      where.push('(buyer = ? OR (seller = ? AND seller_assigned = 1))');
      params.push(address.toLowerCase(), address.toLowerCase());
    }
    if (tag) {
      // Exact category match over the mirrored tag set
      // (interface 17): json_each walks the payload's tags
      // array, so "logo" never matches "logo-design" the
      // way a LIKE over search_text would.
      where.push(
        'EXISTS (SELECT 1 FROM json_each(payload, \'$.tags\') '
          + 'WHERE value = ?)',
      );
      params.push(String(tag).toLowerCase());
    }
    if (words.length) {
      // Keyword discovery over the public text a buyer wrote:
      // title, criteria, milestone titles/criteria and delivery
      // file commitment names (the whitelisted fields
      // dealSearchText joins, nothing else). Every distinct
      // word must match somewhere (AND semantics, like the web
      // board); repeats were deduplicated in qWords, so they
      // cost no extra scan.
      // LIKE metacharacters in the query are escaped, so a search
      // for "100%" cannot widen into a wildcard scan. The word
      // is JS-lowercased and matched against search_text, the
      // JS-lowercased whitelisted text stored at upsert:
      // SQLite LOWER() folds ASCII only and would never match
      // "änderung" against a stored "Änderung".
      // The cursor fingerprint folds the same words the same
      // way, so equivalent queries share a fingerprint exactly
      // when they share a result set.
      for (const word of words) {
        const pattern = `%${word.replace(/[\\%_]/g, '\\$&')}%`;
        where.push("search_text LIKE ? ESCAPE '\\'");
        params.push(pattern);
      }
    }
    // amount_wei is a canonical decimal string; compare by
    // length first so values past the SQLite integer range
    // stay exact. Bounds are canonicalised too, so a padded
    // spelling ("0005") compares as the amount it names.
    if (minAmountWei !== undefined) {
      const bound = canonicalWei(minAmountWei);
      where.push('(LENGTH(amount_wei) > LENGTH(?) OR ' +
        '(LENGTH(amount_wei) = LENGTH(?) AND amount_wei >= ?))');
      params.push(bound, bound, bound);
    }
    if (maxAmountWei !== undefined) {
      const bound = canonicalWei(maxAmountWei);
      where.push('(LENGTH(amount_wei) < LENGTH(?) OR ' +
        '(LENGTH(amount_wei) = LENGTH(?) AND amount_wei <= ?))');
      params.push(bound, bound, bound);
    }
    if (deadlineBefore !== undefined) {
      where.push(
        '((COALESCE(CAST(json_extract(payload, \'$.listing_deadline\') AS INTEGER), 0) > 0 ' +
          'AND CAST(json_extract(payload, \'$.listing_deadline\') AS INTEGER) <= ?) OR ' +
          '(COALESCE(CAST(json_extract(payload, \'$.delivery_deadline\') AS INTEGER), 0) > 0 ' +
          'AND CAST(json_extract(payload, \'$.delivery_deadline\') AS INTEGER) <= ?))',
      );
      params.push(deadlineBefore, deadlineBefore);
    }
    // The no-deadline sentinel is the largest JS safe integer,
    // not the SQLite int64 maximum: a cursor position carries
    // this value through JSON, where int64-max would round and
    // the keyset predicate below would stop matching the rows
    // it is meant to page past. Ordering is unchanged for any
    // real deadline.
    const deadlineExpr =
      "CASE WHEN COALESCE(CAST(json_extract(payload, '$.listing_deadline') AS INTEGER), 0) > 0 " +
      "THEN CAST(json_extract(payload, '$.listing_deadline') AS INTEGER) " +
      "WHEN COALESCE(CAST(json_extract(payload, '$.delivery_deadline') AS INTEGER), 0) > 0 " +
      "THEN CAST(json_extract(payload, '$.delivery_deadline') AS INTEGER) " +
      'ELSE 9007199254740991 END';
    const orderBy = {
      newest: 'deal_id DESC',
      oldest: 'deal_id ASC',
      amount_desc: 'LENGTH(amount_wei) DESC, amount_wei DESC, deal_id DESC',
      amount_asc: 'LENGTH(amount_wei) ASC, amount_wei ASC, deal_id DESC',
      ending_soon: `${deadlineExpr} ASC, deal_id DESC`,
    }[sortKey];
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = this._stmt(`SELECT COUNT(*) AS n FROM deals ${clause}`)
      .get(...params).n;
    // Keyset predicate: strictly after the cursor row in the
    // sort order. amount_asc still breaks amount ties by
    // deal_id DESC (the order above), so its id comparison
    // points the same way as amount_desc's.
    const pageWhere = [...where];
    const pageParams = [...params];
    if (position) {
      if (sortKey === 'newest') {
        pageWhere.push('deal_id < ?');
        pageParams.push(position.id);
      } else if (sortKey === 'oldest') {
        pageWhere.push('deal_id > ?');
        pageParams.push(position.id);
      } else if (sortKey === 'amount_desc') {
        pageWhere.push(
          '(LENGTH(amount_wei) < ? OR (LENGTH(amount_wei) = ? AND amount_wei < ?) ' +
            'OR (LENGTH(amount_wei) = ? AND amount_wei = ? AND deal_id < ?))',
        );
        pageParams.push(
          position.len, position.len, position.amt,
          position.len, position.amt, position.id,
        );
      } else if (sortKey === 'amount_asc') {
        pageWhere.push(
          '(LENGTH(amount_wei) > ? OR (LENGTH(amount_wei) = ? AND amount_wei > ?) ' +
            'OR (LENGTH(amount_wei) = ? AND amount_wei = ? AND deal_id < ?))',
        );
        pageParams.push(
          position.len, position.len, position.amt,
          position.len, position.amt, position.id,
        );
      } else {
        pageWhere.push(
          `(${deadlineExpr} > ? OR (${deadlineExpr} = ? AND deal_id < ?))`,
        );
        pageParams.push(position.dl, position.dl, position.id);
      }
    }
    const pageClause = pageWhere.length
      ? `WHERE ${pageWhere.join(' AND ')}`
      : '';
    // One extra row answers has_more without a second count.
    const rows = this._stmt(
        'SELECT payload, deal_id, amount_wei, ' +
          `${deadlineExpr} AS cursor_deadline FROM deals ${pageClause} ` +
          `ORDER BY ${orderBy} LIMIT ? OFFSET ?`,
      )
      .all(...pageParams, limit + 1, position ? 0 : offset);
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    let nextCursor = null;
    if (hasMore && page.length > 0) {
      const last = page[page.length - 1];
      const nextPosition = {
        newest: { id: Number(last.deal_id) },
        oldest: { id: Number(last.deal_id) },
        amount_desc: {
          len: String(last.amount_wei).length,
          amt: String(last.amount_wei),
          id: Number(last.deal_id),
        },
        amount_asc: {
          len: String(last.amount_wei).length,
          amt: String(last.amount_wei),
          id: Number(last.deal_id),
        },
        ending_soon: {
          dl: Number(last.cursor_deadline),
          id: Number(last.deal_id),
        },
      }[sortKey];
      nextCursor = encodeCursor('deals', fingerprint, nextPosition);
    }
    return {
      deals: page.map((row) => JSON.parse(row.payload)),
      total: Number(total),
      has_more: hasMore,
      next_cursor: nextCursor,
    };
  }

  dealIds() {
    return this._stmt('SELECT deal_id FROM deals').all()
      .map((row) => Number(row.deal_id));
  }

  dealCount() {
    return Number(this._stmt('SELECT COUNT(*) AS n FROM deals').get().n);
  }

  // Deadline actions settleable right now (see actionable.js for
  // the contract rules mirrored). Derived from the cached payloads
  // on each call, so it can never disagree with the deal reads;
  // offset paging only -- the set changes as deadlines pass and
  // actions land, so a keyset cursor would promise stability the
  // underlying clock does not have.
  listActionable({ limit = 50, offset = 0, address, nowSeconds } = {}) {
    // Prefilter in SQL to deals that can name an action: a
    // closed deal never can (actionableForDeal's deal-level
    // branches are the non-closed states, and its milestone
    // branches need an open/delivered/disputed milestone on a
    // deal that is itself still live), and an address filter
    // names its party. Without this every keeper poll parsed
    // every cached payload, closed history included. The
    // payload check in listActionable still decides; this
    // only narrows what it has to parse. A paused deal keeps
    // its pre-pause state in some payloads, so PAUSED is not
    // the only paused spelling to keep -- every non-closed
    // state stays, which is exactly the set above.
    const where = ["state NOT IN ('RELEASED', 'SETTLED', 'CANCELLED')"];
    const params = [];
    if (address) {
      where.push('(buyer = ? OR (seller = ? AND seller_assigned = 1))');
      const wanted = String(address).toLowerCase();
      params.push(wanted, wanted);
    }
    const rows = this._stmt(
        `SELECT payload FROM deals WHERE ${where.join(' AND ')} ` +
          'ORDER BY deal_id ASC',
      )
      .all(...params);
    const deals = [];
    for (const row of rows) {
      try {
        deals.push(JSON.parse(row.payload));
      } catch {
        // A payload that no longer parses is the poison-record
        // path's problem; it names no deadline anyone can settle.
      }
    }
    const items = listActionable(deals, {
      nowSeconds: nowSeconds ?? Math.floor(Date.now() / 1000),
      address,
    });
    const page = items.slice(offset, offset + limit);
    return {
      actionable: page,
      total: items.length,
      has_more: offset + page.length < items.length,
    };
  }

  // Seller reputation, recomputed from cached milestones with the
  // same rules the contract applies in get_seller_stats:
  //
  // - A milestone counts once it closes by acceptance,
  //   adjudication, settlement or fallback, at its overall
  //   seller share (any partial release included); earned is
  //   the partial release plus the closing share of the
  //   remainder, scored against the original amount. A missed delivery
  //   deadline, an abandonment and a mutual cancellation approved
  //   past halfway each record one failure result (a timeout is
  //   recorded but not a completion): its reputation percent is
  //   the partial-release share capped at
  //   FAILURE_REPUTATION_MAX_PERCENT (49), so ghosting or walking
  //   away after a majority partial release cannot keep a rating
  //   clean or score as a near-full success, while the lifetime
  //   earned total still states what was actually paid. Buyer
  //   cancellations record
  //   nothing. Legacy payloads do not mark the missed milestone,
  //   so that one result is keyed off the timeout_refunded
  //   activity entry and its amount stays out of the scored total.
  // - Successful results are accepted / judged / settled results
  //   at a seller share of at least SUCCESSFUL_MIN_PERCENT (50):
  //   a 25-percent verdict or a 49-percent settlement completes
  //   and earns, but is not successful. One buyer contributes at
  //   most MAX_SUCCESSFUL_PER_BUYER (3) successful results to one
  //   seller's successful totals, in the order the results
  //   closed, exactly as the contract records them, and at most
  //   MAX_REPUTATION_AMOUNT_PER_BUYER_WEI (10 GEN) of counted
  //   earned value across them; over-cap repeats still complete
  //   and earn, and the buyer still counts once toward successful
  //   distinct buyers.
  // - The amount-weighted average counts each buyer's scored
  //   value in closing order under two separate caps, by the
  //   result's reputation percent: at least
  //   SUCCESSFUL_MIN_PERCENT (successful results and the 50/50
  //   fallback alike) counts up to the same 10 GEN cap, while a
  //   result below that share -- a low-share verdict or
  //   settlement, and every failure outcome however much a
  //   partial release already paid -- counts up to the separate
  //   MAX_FAILURE_REPUTATION_AMOUNT_PER_BUYER_WEI (50 GEN)
  //   failure cap, accumulated across that buyer's
  //   failure-bucket results and never consuming the success
  //   cap (or the reverse), so saturating the success cap
  //   cannot make a later abandonment invisible. The earned
  //   share scales in proportion when a result is only partly
  //   counted, so the result's percent is preserved in what
  //   counts; for a failure outcome the counted earned is also
  //   capped at 49 percent of the counted scored value. Every
  //   recorded outcome feeds it. The raw
  //   earned_wei / scored_amount_wei stay uncapped lifetime
  //   totals; weighted_earned_wei / weighted_scored_amount_wei
  //   are the capped inputs, as in get_seller_stats.
  // - Disputed counts only results the buyer disputed
  //   (`ever_disputed`, which survives withdrawal): a lapsed
  //   review window releases in full on the current contract
  //   (and its legacy timeout dispute was never attributed to
  //   the buyer), so it never counts, however it closes.
  sellerStats(address) {
    const seller = address.toLowerCase();
    const rows = this._stmt(
        'SELECT payload FROM deals WHERE seller = ? AND seller_assigned = 1 ' +
          'ORDER BY deal_id ASC',
      )
      .all(seller);
    // Only this seller's deals can consult the set below, so
    // the join bounds the scan to them instead of reading
    // every timeout_refunded entry ever indexed per request.
    const timeoutRefunded = new Set(
      this._stmt(
          'SELECT DISTINCT activity.deal_id FROM activity ' +
            'JOIN deals ON deals.deal_id = activity.deal_id ' +
            "WHERE activity.action = 'timeout_refunded' " +
            'AND deals.seller = ? AND deals.seller_assigned = 1',
        )
        .all(seller)
        .map((row) => row.deal_id),
    );
    let activeDeals = 0;
    // Written buyer reviews on this seller's recorded results
    // (leave_review); qualitative only, it feeds no average
    // or floor below, exactly as on-chain.
    let reviewCount = 0;
    // Collect the recorded results first, then aggregate in
    // closing order: the per-buyer caps keep the first results a
    // buyer contributed, so which results count toward the
    // successful and weighted totals (and how much of each)
    // depends on that order, as it does on-chain.
    const results = [];
    for (const row of rows) {
      const deal = JSON.parse(row.payload);
      if (!['RELEASED', 'SETTLED', 'CANCELLED'].includes(deal.state)) activeDeals += 1;
      const buyer = String(deal.buyer || '').toLowerCase();
      let timeoutScored = false;
      // Legacy cached payloads predate normalization; a
      // non-array milestones field or a non-numeric amount in
      // one must degrade to zeroes, not a 500 for the seller.
      const milestones = Array.isArray(deal.milestones) ? deal.milestones : [];
      milestones.forEach((rawMilestone, position) => {
        const m = rawMilestone && typeof rawMilestone === 'object'
          ? rawMilestone
          : {};
        const weiOf = (value) => {
          const text = String(value ?? '0').trim();
          return /^\d+$/.test(text) ? BigInt(text) : 0n;
        };
        // Partial release: amount_wei is the remainder, the
        // recorded result covers the original amount at the
        // overall percent, earned includes what already paid
        // out early. Legacy payloads carry none of the fields
        // and read exactly as before.
        const remainder = weiOf(m.amount_wei);
        const partialReleased = weiOf(m.partial_released_wei);
        const original = weiOf(m.original_amount_wei);
        const base = {
          buyer,
          dealId: Number(deal.deal_id || 0),
          index: Number.isInteger(m.index) ? m.index : position,
          closedAt: Number(m.closed_at || 0),
          amount: original > 0n ? original : remainder + partialReleased,
          remainder,
          partialReleased,
          overallPercent: m.overall_seller_percent === undefined
            || m.overall_seller_percent === null
            ? null
            : Math.min(100, Math.max(
              0, Math.trunc(Number(m.overall_seller_percent || 0)),
            )),
          wasDisputed: wasBuyerDisputed(m),
        };
        if (typeof m.review_text === 'string' && m.review_text
          && milestoneResultRecorded(m)) {
          reviewCount += 1;
        }
        if (m.outcome === 'timeout' || m.outcome === 'abandoned'
          || m.outcome === 'cancelled') {
          // Recorded results at the partial-release share:
          // timeout (not a completion on-chain), abandonment
          // and mutual cancellation (completions). The
          // remainder refunds, but a partial release already
          // paid still counts as earned in the lifetime total;
          // the aggregation below caps what it contributes to
          // the reputation averages at 49 percent and routes
          // it to the failure bucket. With no partial release
          // these are the old 0-percent, nothing-earned
          // records exactly.
          if (m.outcome === 'timeout') timeoutScored = true;
          results.push(Object.assign(base, {
            outcome: m.outcome,
            percent: base.overallPercent !== null
              ? base.overallPercent
              : Math.min(100, Math.max(
                0, Math.trunc(Number(m.partial_release_percent || 0)),
              )),
            earned: base.partialReleased,
          }));
          return;
        }
        if (m.state !== 'RELEASED' && m.state !== 'SETTLED') return;
        const closingPercent = Math.min(
          100,
          Math.max(0, Math.trunc(Number(m.seller_percent || 0))),
        );
        // Recorded share: overall (partial included) when the
        // payload carries it, else the closing percent.
        const percent = base.overallPercent !== null
          ? base.overallPercent
          : closingPercent;
        // Outcome breakdown mirrors the contract. Legacy payloads
        // carry no outcome: a released milestone was accepted, a
        // settled one is counted as judged (settlement and
        // fallback cannot be told apart after the fact).
        const outcome = ['accepted', 'judged', 'settlement', 'fallback']
          .includes(m.outcome)
          ? m.outcome
          : (m.state === 'RELEASED' ? 'accepted' : 'judged');
        results.push(Object.assign(base, {
          outcome,
          percent,
          // Closing share of the remainder, plus any partial
          // release already paid.
          earned: base.partialReleased
            + (base.remainder * BigInt(closingPercent)) / 100n,
        }));
      });
      if (!timeoutScored && timeoutRefunded.has(deal.deal_id)) {
        // Legacy payload: the missed milestone is not marked, so
        // the 0-percent result counts but its amount is unknown
        // and stays out of the scored total.
        results.push({
          buyer,
          dealId: Number(deal.deal_id || 0),
          index: -1,
          closedAt: 0,
          amount: 0n,
          wasDisputed: false,
          outcome: 'timeout',
          percent: 0,
          earned: 0n,
          unscored: true,
        });
      }
    }
    // Closing order, oldest first. Results without a close time
    // (legacy payloads) sort before timed ones, then by deal and
    // milestone, so the order is deterministic either way.
    results.sort((a, b) => (a.closedAt - b.closedAt)
      || (a.dealId - b.dealId)
      || (a.index - b.index));

    let completed = 0;
    let disputed = 0;
    let totalPercent = 0;
    let earned = 0n;
    let scored = 0n;
    const buyers = new Set();
    const successfulBuyers = new Set();
    const successfulByBuyer = new Map();
    const successfulEarnedByBuyer = new Map();
    const weightedScoredByBuyer = new Map();
    const weightedFailureScoredByBuyer = new Map();
    let successful = 0;
    let successfulScored = 0n;
    let weightedEarned = 0n;
    let weightedScored = 0n;
    const outcomes = {
      accepted: 0, judged: 0, settlement: 0, fallback: 0, timeout: 0,
      abandoned: 0, cancelled: 0,
    };
    for (const result of results) {
      outcomes[result.outcome] += 1;
      if (result.outcome !== 'timeout') completed += 1;
      if (result.wasDisputed) disputed += 1;
      // Reputation reads the outcome, not the share alone: a
      // failure outcome contributes at most 49 percent to the
      // plain average, however much a partial release already
      // paid. The lifetime earned/scored totals beside it stay
      // exact.
      const failureOutcome = FAILURE_OUTCOMES.has(result.outcome);
      const reputationPercent = failureOutcome
        ? Math.min(result.percent, FAILURE_REPUTATION_MAX_PERCENT)
        : result.percent;
      totalPercent += reputationPercent;
      earned += result.earned;
      if (!result.unscored) scored += result.amount;
      buyers.add(result.buyer);
      // Counted weighted inputs: the bucket follows the
      // reputation percent, which is outcome-aware, so a
      // failure outcome feeds the failure bucket (50 GEN cap
      // per buyer) even at a majority partial-release share,
      // and never consumes the success bucket's 10 GEN cap --
      // saturating that cap cannot make a later abandonment
      // invisible. The earned share scales in proportion
      // (floored, as on-chain) when a result is partly
      // counted, and for a failure outcome is also capped at
      // 49 percent of the counted scored value, so the partial
      // release already paid cannot lift the weighted average
      // past 49 on its own. A legacy unscored timeout has no
      // known amount and stays out, like the raw scored total.
      if (!result.unscored && result.amount > 0n) {
        const failureBucket =
          reputationPercent < SUCCESSFUL_MIN_PERCENT;
        const bucketByBuyer = failureBucket
          ? weightedFailureScoredByBuyer
          : weightedScoredByBuyer;
        const bucketCap = failureBucket
          ? MAX_FAILURE_REPUTATION_AMOUNT_PER_BUYER_WEI
          : MAX_REPUTATION_AMOUNT_PER_BUYER_WEI;
        const weightedBefore = bucketByBuyer.get(result.buyer) || 0n;
        const headroom = bucketCap - weightedBefore;
        const countedScored = result.amount < headroom
          ? result.amount
          : (headroom > 0n ? headroom : 0n);
        if (countedScored > 0n) {
          bucketByBuyer.set(
            result.buyer, weightedBefore + countedScored,
          );
          weightedScored += countedScored;
          let countedEarned =
            (result.earned * countedScored) / result.amount;
          if (failureOutcome) {
            const earnedCap = (countedScored
              * BigInt(FAILURE_REPUTATION_MAX_PERCENT)) / 100n;
            if (countedEarned > earnedCap) countedEarned = earnedCap;
          }
          weightedEarned += countedEarned;
        }
      }
      const isSuccessful = ['accepted', 'judged', 'settlement']
        .includes(result.outcome)
        && result.percent >= SUCCESSFUL_MIN_PERCENT;
      if (!isSuccessful) continue;
      successfulBuyers.add(result.buyer);
      const contributed = successfulByBuyer.get(result.buyer) || 0;
      if (contributed >= MAX_SUCCESSFUL_PER_BUYER) continue;
      successfulByBuyer.set(result.buyer, contributed + 1);
      successful += 1;
      // Earned share only: a half-share settlement of a large
      // milestone must not record the full amount as successful
      // volume. The counted value is also capped per buyer: past
      // either per-buyer cap neither the count nor the value
      // grows, though the result still completed and earned in
      // full in the lifetime totals.
      const countedBefore = successfulEarnedByBuyer.get(result.buyer) || 0n;
      const headroom = MAX_REPUTATION_AMOUNT_PER_BUYER_WEI - countedBefore;
      const countedSuccessful = result.earned < headroom
        ? result.earned
        : (headroom > 0n ? headroom : 0n);
      if (countedSuccessful > 0n) {
        successfulEarnedByBuyer.set(
          result.buyer, countedBefore + countedSuccessful,
        );
        successfulScored += countedSuccessful;
      }
    }
    const recorded = results.length;
    return {
      seller,
      completed,
      recorded_count: recorded,
      successful_count: successful,
      successful_distinct_buyers: successfulBuyers.size,
      successful_scored_amount_wei: successfulScored.toString(10),
      disputed,
      total_seller_percent: totalPercent,
      // Denominator is every recorded result, timeouts included.
      avg_seller_percent: recorded > 0 ? Math.floor(totalPercent / recorded) : 0,
      // Counted wei earned over counted wei scored, each buyer
      // capped at 10 GEN of success-bucket scored value and
      // 50 GEN of failure-bucket scored value.
      weighted_avg_seller_percent: weightedScored > 0n
        ? Number((weightedEarned * 100n) / weightedScored)
        : 0,
      distinct_buyers: buyers.size,
      scored_amount_wei: scored.toString(10),
      earned_wei: earned.toString(10),
      weighted_scored_amount_wei: weightedScored.toString(10),
      weighted_earned_wei: weightedEarned.toString(10),
      accepted_count: outcomes.accepted,
      judged_count: outcomes.judged,
      settlement_count: outcomes.settlement,
      fallback_count: outcomes.fallback,
      timeout_count: outcomes.timeout,
      abandoned_count: outcomes.abandoned,
      cancelled_count: outcomes.cancelled,
      review_count: reviewCount,
      // Saved-seller bookmarks pointing at this seller,
      // derived from the indexed follow activity the way
      // the contract maintains follower_count; a bookmark
      // count only, it feeds no average or floor above.
      follower_count: buildFollowerCount(
        this.followActivity({ seller }), seller,
      ),
      // Standing availability mark, replayed from the
      // indexed availability activity the way
      // get_seller_stats serves it; it feeds no average
      // or floor above.
      ...(() => {
        const availability = buildSellerAvailability(
          this.availabilityActivity({ seller }), seller,
          Math.floor(Date.now() / 1000),
        );
        return {
          available: availability.available,
          unavailable_until: availability.unavailable_until,
          availability_note: availability.note,
        };
      })(),
      total_deals: rows.length,
      active_deals: activeDeals,
    };
  }

  // Buyer conduct counters, recomputed from the indexed
  // activity log with the same rules the contract applies in
  // get_buyer_stats:
  //
  // - cancellation_count: deals this buyer ended by their own
  //   choice -- a direct cancel (deal_cancelled), a
  //   seller-approved cancel request (cancel_approved), or
  //   terminating a paused deal (deal_terminated), once per
  //   deal. Expiry refunds, seller rejections/abandonments and
  //   delivery timeouts log other actions and never count.
  // - review_timeout_count: milestones released in full to the
  //   seller because the review window lapsed
  //   (review_timeout_released). The older deployment logged
  //   review_timeout_disputed and opened adjudication instead;
  //   those historical entries are not releases and do not
  //   count here, matching the contract counter, which only
  //   the release increments.
  // - dispute_initiated_count / dispute_withdrawn_count:
  //   delivery_disputed / dispute_withdrawn entries (a dispute
  //   withdrawn and re-opened counts again).
  // - dispute_lost_count: buyer-opened disputes that ended
  //   against the buyer -- adjudicated at a seller share of at
  //   least 50 percent (delivery_judged detail), or conceded in
  //   full from DISPUTED, through either full-pay door:
  //   accepting the delivery (dispute_accepted) or settling at
  //   100 percent of the remainder (settlement_accepted detail
  //   seller_percent=100, interface 25). The dispute source
  //   is tracked per milestone in activity order so a legacy
  //   review-timeout dispute judged or conceded the same way
  //   is not attributed to the buyer, and a settlement from
  //   DELIVERED (no dispute standing) never counts; mutual
  //   settlements short of 100 percent and the 50/50 fallback
  //   are neither wins nor losses.
  //
  // Only activity on deals where the address is the buyer is
  // counted. An address with no indexed deals reads all zeros,
  // as on-chain. The contract figures govern; this mirror can
  // only see activity the indexer has backfilled.
  buyerStats(address) {
    const buyer = address.toLowerCase();
    const totalDeals = this._stmt('SELECT COUNT(*) AS n FROM deals WHERE buyer = ?')
      .get(buyer).n;
    // Standing spending caps, replayed from the indexed
    // cap and creation activity the way get_buyer_stats
    // serves them; they feed no conduct counter. A buyer
    // can hold caps before any deal, so this rides even
    // when total_deals is zero.
    const spending = buildBuyerSpendingLimits(
      this.spendingActivity({ buyer }), buyer,
      Math.floor(Date.now() / 1000),
    );
    const stats = {
      buyer,
      cancellation_count: 0,
      review_timeout_count: 0,
      dispute_initiated_count: 0,
      dispute_lost_count: 0,
      dispute_withdrawn_count: 0,
      spending_limited: spending.limited,
      spending_per_deal_max_wei: spending.per_deal_max_wei,
      spending_window_max_wei: spending.window_max_wei,
      spending_window_used_wei: spending.window_used_wei,
      spending_window_remaining_wei:
        spending.window_remaining_wei,
      spending_pending_effective_at:
        spending.pending_effective_at,
      total_deals: totalDeals,
    };
    if (totalDeals === 0) return stats;
    // Join through deals instead of binding one placeholder
    // per deal id: a buyer with more deals than SQLite's
    // bound-variable limit (999 on older builds, 32766 on
    // current ones) made the IN (...) form throw instead of
    // answering. deals.deal_id is the primary key, so the
    // join cannot duplicate an activity row.
    const entries = this._stmt(
        'SELECT activity.deal_id, activity.milestone_index, ' +
          'activity.action, activity.detail FROM activity ' +
          'JOIN deals ON deals.deal_id = activity.deal_id ' +
          'WHERE deals.buyer = ? ORDER BY activity.seq ASC',
      )
      .all(buyer);
    const cancelledDeals = new Set();
    // deal_id:milestone_index -> 'buyer' | 'review_timeout'
    const disputeSource = new Map();
    for (const entry of entries) {
      const key = `${entry.deal_id}:${entry.milestone_index}`;
      switch (entry.action) {
        case 'deal_cancelled':
        case 'cancel_approved':
        case 'deal_terminated':
          if (!cancelledDeals.has(entry.deal_id)) {
            cancelledDeals.add(entry.deal_id);
            stats.cancellation_count += 1;
          }
          break;
        case 'review_timeout_released':
          stats.review_timeout_count += 1;
          disputeSource.delete(key);
          break;
        case 'delivery_disputed':
          stats.dispute_initiated_count += 1;
          disputeSource.set(key, 'buyer');
          break;
        case 'review_timeout_disputed':
          // Legacy deployment only: adjudication followed, and
          // its outcome is not the buyer's dispute record.
          disputeSource.set(key, 'review_timeout');
          break;
        case 'dispute_withdrawn':
          stats.dispute_withdrawn_count += 1;
          disputeSource.delete(key);
          break;
        case 'delivery_judged': {
          const match = /(?:^|\s)seller_percent=(\d+)(?:\s|$)/.exec(
            String(entry.detail || ''),
          );
          const percent = match ? Number(match[1]) : null;
          if (disputeSource.get(key) === 'buyer'
            && percent !== null && percent >= SUCCESSFUL_MIN_PERCENT) {
            stats.dispute_lost_count += 1;
          }
          disputeSource.delete(key);
          break;
        }
        case 'dispute_accepted':
          if (disputeSource.get(key) === 'buyer') {
            stats.dispute_lost_count += 1;
          }
          disputeSource.delete(key);
          break;
        case 'settlement_accepted': {
          // Settling at 100 percent from DISPUTED is the
          // same full concession dispute_accepted records
          // (interface 25); short of 100, or with no buyer
          // dispute standing, it is neither win nor loss.
          const match = /(?:^|\s)seller_percent=(\d+)(?:\s|$)/
            .exec(String(entry.detail || ''));
          if (disputeSource.get(key) === 'buyer'
            && match && Number(match[1]) === 100) {
            stats.dispute_lost_count += 1;
          }
          disputeSource.delete(key);
          break;
        }
        case 'delivery_accepted':
        case 'fallback_settled':
          disputeSource.delete(key);
          break;
        default:
          break;
      }
    }
    return stats;
  }

  // -- activity -----------------------------------------------------

  // Returns only the entries that were not already cached.
  insertActivity(entries) {
    const insert = this._stmt(
      `INSERT OR IGNORE INTO activity(seq, ts, deal_id, milestone_index,
                                      action, actor, detail, payload)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const fresh = [];
    for (const entry of entries) {
      const result = insert.run(
        entry.seq,
        entry.ts,
        entry.deal_id,
        entry.milestone_index,
        entry.action,
        entry.actor,
        entry.detail,
        JSON.stringify(entry),
      );
      if (Number(result.changes) > 0) fresh.push(entry);
    }
    return fresh;
  }

  // Saved-seller bookmark entries (seller_followed /
  // seller_unfollowed) in landing order, narrowed to one
  // follower (actor) or one seller (the detail names them)
  // when asked. The following list and follower_count are
  // replayed from these (see following.js); the detail
  // match is exact, the spelling the contract writes.
  followActivity({ actor, seller } = {}) {
    const where = [
      "action IN ('seller_followed', 'seller_unfollowed')",
    ];
    const params = [];
    if (actor) {
      where.push('LOWER(actor) = ?');
      params.push(String(actor).toLowerCase());
    }
    if (seller) {
      where.push('detail = ?');
      params.push(`seller=${String(seller).toLowerCase()}`);
    }
    return this._stmt(
        `SELECT payload FROM activity WHERE ${where.join(' AND ')} ` +
          'ORDER BY seq ASC',
      )
      .all(...params)
      .map((row) => JSON.parse(row.payload));
  }

  // Saved-search entries (search_saved / search_deleted)
  // in landing order, narrowed to one owner (actor) when
  // asked. The standing list is replayed from these (see
  // saved-searches.js).
  savedSearchActivity({ owner } = {}) {
    const where = [
      "action IN ('search_saved', 'search_deleted')",
    ];
    const params = [];
    if (owner) {
      where.push('LOWER(actor) = ?');
      params.push(String(owner).toLowerCase());
    }
    return this._stmt(
        `SELECT payload FROM activity WHERE ${where.join(' AND ')} `
          + 'ORDER BY seq ASC',
      )
      .all(...params)
      .map((row) => JSON.parse(row.payload));
  }

  // Seller availability entries (seller_availability_set /
  // seller_availability_cleared) in landing order, narrowed
  // to one seller (actor and the detail's seller=) when
  // asked. The standing mark is replayed from these (see
  // availability.js).
  availabilityActivity({ seller } = {}) {
    const where = [
      "action IN ('seller_availability_set', "
        + "'seller_availability_cleared')",
    ];
    const params = [];
    if (seller) {
      where.push('LOWER(actor) = ?');
      params.push(String(seller).toLowerCase());
    }
    return this._stmt(
        `SELECT payload FROM activity WHERE ${where.join(' AND ')} ` +
          'ORDER BY seq ASC',
      )
      .all(...params)
      .map((row) => JSON.parse(row.payload));
  }

  // Buyer spending-cap entries plus the creations whose
  // funded amounts fill the rolling window, in landing
  // order, narrowed to one buyer (actor) when asked. The
  // standing caps and usage are replayed from these (see
  // spending-limits.js).
  spendingActivity({ buyer } = {}) {
    const where = [
      "action IN ('buyer_spending_limits_set', "
        + "'buyer_spending_limits_cleared', "
        + "'deal_created', 'open_deal_created')",
    ];
    const params = [];
    if (buyer) {
      where.push('LOWER(actor) = ?');
      params.push(String(buyer).toLowerCase());
    }
    return this._stmt(
        `SELECT payload FROM activity WHERE ${where.join(' AND ')} `
          + 'ORDER BY seq ASC',
      )
      .all(...params)
      .map((row) => JSON.parse(row.payload));
  }

  // One deal's audit trail in landing order (seq ascending),
  // bounded by limit so an export read cannot pull an
  // unbounded history into memory; the route asks for one
  // past its cap and refuses past it instead of truncating.
  dealActivity(dealId, limit = 10001) {
    return this._stmt(
        'SELECT payload FROM activity WHERE deal_id = ? ' +
          'ORDER BY seq ASC LIMIT ?',
      )
      .all(dealId, limit)
      .map((row) => JSON.parse(row.payload));
  }

  listActivity({ offset = 0, limit = 50, dealId, action, cursor } = {}) {
    const where = [];
    const params = [];
    if (dealId !== undefined && dealId !== null) {
      where.push('deal_id = ?');
      params.push(dealId);
    }
    if (action) {
      where.push('action = ?');
      params.push(action);
    }
    const fingerprint = cursorFingerprint({
      dealId: dealId === undefined || dealId === null ? null : dealId,
      action: action || null,
    });
    let position = null;
    if (cursor !== undefined && cursor !== null) {
      if (offset) {
        throw new InvalidCursorError(
          'cursor and offset cannot be combined; page with one or the other',
        );
      }
      position = decodeCursor(cursor, 'activity', fingerprint, (pos, invalid) =>
        exactPosition(pos, { seq: 'int' }, invalid));
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = this._stmt(`SELECT COUNT(*) AS n FROM activity ${clause}`)
      .get(...params).n;
    const pageWhere = [...where];
    const pageParams = [...params];
    if (position) {
      // Newest first: the next page is every seq below the
      // last one served, however many entries landed since.
      pageWhere.push('seq < ?');
      pageParams.push(position.seq);
    }
    const pageClause = pageWhere.length
      ? `WHERE ${pageWhere.join(' AND ')}`
      : '';
    const rows = this._stmt(
        `SELECT payload, seq FROM activity ${pageClause} ` +
          'ORDER BY seq DESC LIMIT ? OFFSET ?',
      )
      .all(...pageParams, limit + 1, position ? 0 : offset);
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    return {
      activity: page.map((row) => JSON.parse(row.payload)),
      total: Number(total),
      has_more: hasMore,
      next_cursor: hasMore && page.length > 0
        ? encodeCursor('activity', fingerprint, {
          seq: Number(page[page.length - 1].seq),
        })
        : null,
    };
  }

  // Record seqs that will never be cached (schema-invalid
  // records). The cursor treats them as covered; the count stays
  // visible in health so the loss is never silent.
  recordSkippedActivity(entries, nowSeconds = 0) {
    const insert = this._stmt(
      'INSERT OR IGNORE INTO activity_skipped(seq, reason, created_at) VALUES(?, ?, ?)',
    );
    let recorded = 0;
    for (const entry of entries) {
      if (!Number.isInteger(entry.seq) || entry.seq < 0) continue;
      const result = insert.run(entry.seq, String(entry.reason || 'invalid'), nowSeconds);
      if (Number(result.changes) > 0) recorded += 1;
    }
    if (this._skippedTotalCache !== null) this._skippedTotalCache += recorded;
    return recorded;
  }

  // Highest seq such that every seq from the floor to it is
  // either cached or tombstoned. This is the backfill cursor:
  // the next fetch starts at cursor + 1, so coverage is
  // contiguous by construction and a burst larger than one
  // poll's page budget is caught up over later polls instead of
  // leaving a permanent hole under a newer head.
  //
  // Cost: the first computation after startup (or a floor move /
  // cache clear) is one SQL query for the end of the first
  // covered island; after that the cursor is cached on the
  // instance and each call only advances it past newly covered
  // seqs, one primary-key lookup per step. Coverage only ever
  // grows in this process -- inserts and tombstones add seqs,
  // and removing a deal tombstones its seqs before deleting
  // them -- so the cached value never needs to move backwards
  // and health probes stay O(1) amortized instead of loading
  // every seq into memory per request.
  activityCursor() {
    if (this._activityCursorCache !== null) {
      let cursor = this._activityCursorCache;
      const covered = this._stmt(
        'SELECT 1 AS ok FROM activity WHERE seq = ? ' +
          'UNION ALL SELECT 1 FROM activity_skipped WHERE seq = ? LIMIT 1',
      );
      while (covered.get(cursor + 1, cursor + 1)) cursor += 1;
      this._activityCursorCache = cursor;
      return cursor;
    }
    const floor = Number(this.getMeta('activity_floor') ?? 0);
    const floorCovered = this._stmt(
        'SELECT 1 AS ok FROM activity WHERE seq = ? ' +
          'UNION ALL SELECT 1 FROM activity_skipped WHERE seq = ? LIMIT 1',
      )
      .get(floor, floor);
    let cursor = floor - 1;
    if (floorCovered) {
      // End of the covered island that starts at the floor: the
      // smallest covered seq at or above the floor whose
      // successor is not covered. Islands above a hole end
      // higher, so the minimum is the first island's end.
      const row = this._stmt(
          `WITH covered AS (
             SELECT seq FROM activity
             UNION
             SELECT seq FROM activity_skipped
           )
           SELECT MIN(c.seq) AS cursor FROM covered c
           WHERE c.seq >= ?
             AND NOT EXISTS (SELECT 1 FROM covered n WHERE n.seq = c.seq + 1)`,
        )
        .get(floor);
      if (row && row.cursor !== null) cursor = Number(row.cursor);
    }
    this._activityCursorCache = cursor;
    return cursor;
  }

  // Gap report for health: where coverage ends, how far the
  // chain head is (when known), and how many seqs inside the
  // covered range are missing outright. `gap` is true while
  // backfill still owes entries or a hole exists.
  activityStatus() {
    const cursor = this.activityCursor();
    const maxRow = this._stmt('SELECT MAX(seq) AS n FROM activity').get();
    const maxSeq = maxRow.n === null ? null : Number(maxRow.n);
    const chainCountRaw = this.getMeta('activity_chain_count');
    const chainCount = chainCountRaw === null ? null : Number(chainCountRaw);
    if (this._skippedTotalCache === null) {
      this._skippedTotalCache = Number(
        this._stmt('SELECT COUNT(*) AS n FROM activity_skipped').get().n,
      );
    }
    const skippedTotal = this._skippedTotalCache;
    let missing = 0;
    if (maxSeq !== null && maxSeq > cursor) {
      const presentAbove = Number(
        this._stmt('SELECT COUNT(*) AS n FROM activity WHERE seq > ?').get(cursor).n,
      );
      const skippedAbove = Number(
        this._stmt('SELECT COUNT(*) AS n FROM activity_skipped WHERE seq > ? AND seq <= ?')
          .get(cursor, maxSeq).n,
      );
      missing = Math.max(0, maxSeq - cursor - presentAbove - skippedAbove);
    }
    const behind = chainCount !== null && chainCount > cursor + 1;
    return {
      cursor,
      max_seq: maxSeq,
      chain_count: chainCount,
      missing,
      skipped_total: skippedTotal,
      gap: missing > 0 || behind,
    };
  }

  // -- stats --------------------------------------------------------

  saveStats(stats, nowSeconds) {
    this._stmt(
        `INSERT INTO stats(id, payload, updated_at) VALUES(1, ?, ?)
         ON CONFLICT(id) DO UPDATE SET payload = excluded.payload,
                                       updated_at = excluded.updated_at`,
      )
      .run(JSON.stringify(stats), nowSeconds);
  }

  getStats() {
    const row = this._stmt('SELECT payload, updated_at FROM stats WHERE id = 1').get();
    if (!row) return null;
    return { stats: JSON.parse(row.payload), updated_at: Number(row.updated_at) };
  }

  // -- webhooks -----------------------------------------------------

  createWebhook({ id, url, secret, events, address, createdAt }) {
    this._stmt(
        'INSERT INTO webhooks(id, url, secret, events, address, active, created_at) ' +
          'VALUES(?, ?, ?, ?, ?, 1, ?)',
      )
      .run(id, url, secret, JSON.stringify(events), address || null, createdAt);
    return this.getWebhook(id);
  }

  getWebhook(id) {
    const row = this._stmt('SELECT * FROM webhooks WHERE id = ?').get(id);
    return row ? Store.webhookRow(row) : null;
  }

  // Newest first, offset paging by default; an opaque
  // `cursor` (the previous page's next_cursor) switches to
  // keyset paging strictly after that page's last row, like
  // the deals/activity/deliveries lists. Either way the
  // result carries has_more/next_cursor, and `total` always
  // counts the whole filtered set.
  listWebhooks({ limit = 100, offset = 0, active, cursor } = {}) {
    const where = [];
    const params = [];
    if (active !== undefined) {
      where.push('active = ?');
      params.push(active ? 1 : 0);
    }
    const fingerprint = cursorFingerprint({
      active: active === undefined ? null : Boolean(active),
    });
    let position = null;
    if (cursor !== undefined && cursor !== null) {
      if (offset) {
        throw new InvalidCursorError(
          'cursor and offset cannot be combined; page with one or the other',
        );
      }
      position = decodeCursor(cursor, 'webhooks', fingerprint, (pos, invalid) =>
        exactPosition(pos, { created_at: 'int', id: 'string' }, invalid));
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = Number(
      this._stmt(`SELECT COUNT(*) AS n FROM webhooks ${clause}`).get(...params).n,
    );
    const pageWhere = [...where];
    const pageParams = [...params];
    if (position) {
      // created_at has one-second resolution, so same-second
      // rows are common; the subscription id is the tie-breaker
      // in both the order and the keyset predicate. Ids are
      // stable for the row's life, unlike rowid, which SQLite
      // can hand to a different row after a delete -- a cursor
      // naming a reused rowid would page from the wrong place.
      pageWhere.push('(created_at < ? OR (created_at = ? AND id < ?))');
      pageParams.push(position.created_at, position.created_at, position.id);
    }
    const pageClause = pageWhere.length ? `WHERE ${pageWhere.join(' AND ')}` : '';
    // One extra row answers has_more without a second count.
    const rows = this._stmt(
        `SELECT * FROM webhooks ${pageClause} ` +
          'ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?',
      )
      .all(...pageParams, limit + 1, position ? 0 : offset);
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    return {
      webhooks: page.map((row) => Store.webhookRow(row)),
      total,
      has_more: hasMore,
      next_cursor: hasMore && page.length > 0
        ? encodeCursor('webhooks', fingerprint, {
          created_at: Number(page[page.length - 1].created_at),
          id: String(page[page.length - 1].id),
        })
        : null,
    };
  }

  // Patch one subscription in place: url/events/address/active
  // and the signing secret are the mutable fields (the route
  // validates them exactly as registration does). Only fields
  // present in `fields` change. Returns the updated row, or
  // null when the subscription no longer exists.
  updateWebhook(id, fields) {
    const sets = [];
    const params = [];
    if (fields.url !== undefined) { sets.push('url = ?'); params.push(fields.url); }
    if (fields.secret !== undefined) { sets.push('secret = ?'); params.push(fields.secret); }
    if (fields.events !== undefined) {
      sets.push('events = ?');
      params.push(JSON.stringify(fields.events));
    }
    if (fields.address !== undefined) {
      sets.push('address = ?');
      params.push(fields.address || null);
    }
    if (fields.active !== undefined) {
      sets.push('active = ?');
      params.push(fields.active ? 1 : 0);
    }
    if (sets.length === 0) return this.getWebhook(id);
    // The standing secret, read before the update, decides
    // below whether this PATCH rotates anything at all.
    const before = fields.secret !== undefined
      ? this.getWebhook(id) : null;
    const result = this._stmt(`UPDATE webhooks SET ${sets.join(', ')} WHERE id = ?`)
      .run(...params, id);
    if (Number(result.changes) === 0) return null;
    if (fields.secret !== undefined && before
        && before.secret !== fields.secret) {
      // Secret rotation invalidates the stored creation
      // response: it embeds the previous secret, and replaying
      // the creation Idempotency-Key after a rotation must
      // never hand that retired secret back out. Dropping the
      // record (same transaction as the update, when the
      // caller wraps one) makes a replay create a fresh
      // subscription instead. Test/redeliver records carry no
      // secret and survive. A PATCH naming the standing
      // secret rotates nothing -- the stored creation
      // response still names the live secret -- so it must
      // not drop the record: doing so turned the creation
      // retry the key exists for into a second subscription.
      this._stmt(
          'DELETE FROM idempotency_keys ' +
            "WHERE route = 'POST /api/webhooks' AND resource_id = ?",
        )
        .run(id);
    }
    return this.getWebhook(id);
  }

  // Settle one subscription's queued rows as failed, e.g. when
  // it is disabled: they must not sit pending until a restart
  // (recovery would delete them as orphans of an inactive
  // subscription) nor fire if it is re-enabled later. Returns
  // how many rows were cancelled.
  cancelPendingDeliveriesForWebhook(webhookId, reason) {
    const result = this._stmt(
        "UPDATE webhook_deliveries SET status = 'failed', last_error = ?, " +
          'next_attempt_at = NULL ' +
          "WHERE webhook_id = ? AND status IN ('pending', 'delivering')",
      )
      .run(sanitizeErrorMessage(reason), webhookId);
    const cancelled = Number(result.changes);
    if (cancelled > 0) {
      this._bumpDeliveryCounters({ deliveries_failed_total: cancelled });
    }
    return cancelled;
  }

  activeWebhooks() {
    return this._stmt('SELECT * FROM webhooks WHERE active = 1')
      .all()
      .map((row) => Store.webhookRow(row));
  }

  webhookCount() {
    return Number(this._stmt('SELECT COUNT(*) AS n FROM webhooks').get().n);
  }

  // Deleting a subscription cascades to its delivery log in the
  // same transaction: rows for a subscription that no longer
  // exists are unreachable through the API (every delivery route
  // checks the subscription first) and would otherwise linger as
  // orphans that recovery has to special-case. In-flight sends
  // are stopped by the dispatcher, which re-checks subscription
  // existence before every attempt and before recording results,
  // and recordDelivery refuses to resurrect a row afterwards.
  deleteWebhook(id) {
    return this.transaction(() => {
      // Still-owed rows the cascade removes are settled as
      // failed in the cumulative counters, like the bulk
      // cancels settle theirs: they were counted at creation,
      // so deleting them uncounted would leave created ahead
      // of delivered + failed + dropped + still-owed at every
      // later scrape. Terminal rows were counted when they
      // settled and are not counted again.
      const owed = this._stmt(
          'SELECT COUNT(*) AS n FROM webhook_deliveries ' +
            "WHERE webhook_id = ? AND status IN ('pending', 'delivering')",
        )
        .get(id);
      this._stmt('DELETE FROM webhook_deliveries WHERE webhook_id = ?').run(id);
      if (Number(owed.n) > 0) {
        this._bumpDeliveryCounters({
          deliveries_failed_total: Number(owed.n),
        });
      }
      this._stmt('DELETE FROM webhook_delivery_sequences WHERE webhook_id = ?')
        .run(id);
      // Stored idempotent responses for this subscription must
      // go with it: replaying the creation response after the
      // delete would hand back a webhook (and secret) that no
      // longer exists instead of creating a fresh one, and the
      // test/redeliver rows name deliveries that were just
      // cascade-deleted. The creation row is keyed by
      // resource_id; the per-subscription routes carry the id
      // in the route itself. PATCH/DELETE records are the
      // exception: they carry no secret and name no delivery,
      // and replaying them after the delete is exactly how a
      // caller that timed out learns its write landed, so
      // they survive until the usual 24-hour expiry.
      const escaped = String(id).replace(/[\\%_]/g, (ch) => `\\${ch}`);
      this._stmt(
          'DELETE FROM idempotency_keys WHERE ' +
            "(resource_id = ? AND route NOT LIKE 'PATCH /api/webhooks/%' " +
            "AND route NOT LIKE 'DELETE /api/webhooks/%') " +
            "OR route LIKE ? ESCAPE '\\'",
        )
        .run(id, `POST /api/webhooks/${escaped}/%`);
      const result = this._stmt('DELETE FROM webhooks WHERE id = ?').run(id);
      return Number(result.changes) > 0;
    });
  }

  static webhookRow(row) {
    return {
      id: row.id,
      // Canonical on read as well as on write, like the
      // event set below: a row stored with an empty query
      // marker or an encoded unreserved character serves
      // -- and ETags, and delivers to -- the receiver it
      // names, so an equivalent PATCH is the no-op it
      // looks like.
      url: canonicalWebhookUrl(row.url),
      secret: row.secret,
      // Canonical on read as well as on write: a row stored
      // before the set spelling was normalised (reordered,
      // repeated, or '*' beside the events it already
      // names) serves -- and ETags -- as the set it is, so
      // an equivalent PATCH is the no-op it looks like.
      events: canonicalWebhookEvents(JSON.parse(row.events)),
      // Canonical on read as well as on write, like the
      // URL and event set above: a row stored with a padded
      // or checksummed address filter serves -- and ETags,
      // and matches -- as the address it names (the padded
      // spelling equals no deal party, so it matched
      // nothing), and a blank filter is the no-filter
      // registration stores as null. A value that is not an
      // address at all is served as written: folding it to
      // null would widen the subscription to every deal.
      address: canonicalWebhookAddress(row.address),
      active: Boolean(row.active),
      created_at: Number(row.created_at),
    };
  }

  recordDelivery(delivery, { webhookKnown = false } = {}) {
    // A subscription deleted while a delivery was in flight must
    // not have its row resurrected by the late result write.
    // webhookKnown is only for a synchronous enqueue round that
    // just loaded the subscription list itself: no delete can
    // interleave inside the round, so re-reading the row per
    // delivery would be pure overhead.
    if (!webhookKnown && !this.getWebhook(delivery.webhook_id)) return false;
    // Every delivery carries its per-subscription sequence:
    // UNIQUE(webhook_id, seq) cannot see NULLs as duplicates,
    // so a sequence-less row would slip past the constraint
    // the ordering guarantee rests on. Allocation happens at
    // enqueue (nextDeliverySequence); updates re-record the
    // sequence the row was created with.
    if (!Number.isInteger(delivery.seq) || delivery.seq < 0) {
      throw new TypeError(
        'delivery seq must be a non-negative integer, got ' +
          JSON.stringify(delivery.seq ?? null),
      );
    }
    // Delivery errors are served back through the API and can
    // embed the receiver URL; redact/cap at the storage
    // boundary and keep the in-memory record identical to the
    // stored row.
    if (delivery.last_error !== null && delivery.last_error !== undefined) {
      delivery.last_error = sanitizeErrorMessage(delivery.last_error);
    }
    // The persisted retry due time is epoch seconds, like
    // every other *_at timestamp this service stores and
    // serves. It must be a sane timestamp or NULL; a malformed
    // value would either retry immediately or park the row
    // past every recovery. The ceiling (2100-01-01) also
    // refuses a millisecond value written by mistake, which
    // would otherwise park the row for millennia.
    if (delivery.next_attempt_at !== null
        && delivery.next_attempt_at !== undefined
        && (!Number.isSafeInteger(delivery.next_attempt_at)
          || delivery.next_attempt_at < 0
          || delivery.next_attempt_at > 4102444800)) {
      throw new TypeError(
        'delivery next_attempt_at must be a non-negative integer ' +
          '(epoch seconds) or null, got ' +
          JSON.stringify(delivery.next_attempt_at),
      );
    }
    // The row's previous status decides the cumulative
    // delivery counters below: created counts a row once when
    // it first lands, and delivered/failed/dropped count its
    // first transition into a terminal state, however many
    // times the row is re-recorded along the way (every
    // attempt rewrites it). Read before the upsert, inside
    // whatever transaction the caller opened, so a rollback
    // rolls the counters back with the row.
    const existing = this._stmt('SELECT status FROM webhook_deliveries WHERE id = ?')
      .get(delivery.id);
    this._stmt(
        `INSERT INTO webhook_deliveries(id, webhook_id, event, deal_id, status,
                                        attempts, last_status_code, last_error,
                                        payload, created_at, delivered_at, seq,
                                        next_attempt_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           status = excluded.status,
           attempts = excluded.attempts,
           last_status_code = excluded.last_status_code,
           last_error = excluded.last_error,
           delivered_at = excluded.delivered_at,
           next_attempt_at = excluded.next_attempt_at`,
      )
      .run(
        delivery.id,
        delivery.webhook_id,
        delivery.event,
        delivery.deal_id ?? null,
        delivery.status,
        delivery.attempts,
        delivery.last_status_code ?? null,
        delivery.last_error ?? null,
        delivery.payload,
        delivery.created_at,
        delivery.delivered_at ?? null,
        delivery.seq ?? null,
        delivery.next_attempt_at ?? null,
      );
    // Advance the persisted per-subscription sequence counter
    // past this row, in the same transaction: pruning or
    // deleting the highest-seq row afterwards must not let
    // MAX(seq) allocation reissue its number to a different
    // delivery (receivers dedupe/order by sequence). The
    // counter only ever moves forward.
    this._stmt(
        'INSERT INTO webhook_delivery_sequences(webhook_id, next_seq) ' +
          'VALUES(?, ?) ON CONFLICT(webhook_id) DO UPDATE SET ' +
          'next_seq = MAX(next_seq, excluded.next_seq)',
      )
      .run(delivery.webhook_id, delivery.seq + 1);
    const deltas = {};
    if (!existing) deltas.deliveries_created_total = 1;
    const wasTerminal = existing
      && (existing.status === 'delivered' || existing.status === 'failed');
    if (!wasTerminal && delivery.status === 'delivered') {
      deltas.deliveries_delivered_total = 1;
    } else if (!wasTerminal && delivery.status === 'failed') {
      // A dropped row is its own outcome, not also a failure:
      // the dispatcher marks it failed with zero attempts and
      // the 'dropped:' last_error prefix. Keeping the outcomes
      // disjoint lets created = delivered + failed + dropped
      // + still-owed hold at any scrape.
      if (delivery.attempts === 0
          && typeof delivery.last_error === 'string'
          && delivery.last_error.startsWith('dropped:')) {
        deltas.deliveries_dropped_total = 1;
      } else {
        deltas.deliveries_failed_total = 1;
      }
    }
    if (Object.keys(deltas).length > 0) this._bumpDeliveryCounters(deltas);
    return true;
  }

  // Cumulative delivery counters behind /metrics, persisted
  // in meta so they survive restarts and the terminal-log
  // prune (the retained-log counts in deliveryStats shrink
  // when rows are pruned or a subscription is deleted; these
  // only ever move forward). Seeded from the retained log by
  // the v11 migration, so an upgraded database starts from
  // what it still holds rather than from zero.
  _bumpDeliveryCounters(deltas) {
    const bump = this._stmt(
      'INSERT INTO meta(key, value) VALUES(?, ?) ' +
        'ON CONFLICT(key) DO UPDATE SET ' +
        'value = CAST(value AS INTEGER) + CAST(excluded.value AS INTEGER)',
    );
    for (const [key, delta] of Object.entries(deltas)) {
      if (delta) bump.run(key, String(delta));
    }
  }

  deliveryCounters() {
    const read = (key) => {
      const value = Number(this.getMeta(key));
      return Number.isSafeInteger(value) && value > 0 ? value : 0;
    };
    return {
      deliveries_created_total: read('deliveries_created_total'),
      deliveries_delivered_total: read('deliveries_delivered_total'),
      deliveries_failed_total: read('deliveries_failed_total'),
      deliveries_dropped_total: read('deliveries_dropped_total'),
    };
  }

  // Next per-subscription sequence. Synchronous and single-writer,
  // and callers allocate inside the same transaction that inserts
  // the delivery row, so a rollback also rolls the number back.
  // A peek, not an allocation: the persisted counter advances
  // when a row actually lands (recordDelivery), so an abandoned
  // allocation burns nothing, while a landed row's number is
  // never reissued even after the row is pruned or deleted.
  // MAX(seq) is folded in for rows written before the counter
  // existed (or by hand) that the counter has not seen.
  nextDeliverySequence(webhookId) {
    const row = this._stmt(
        'SELECT COALESCE(MAX(seq), 0) AS n FROM webhook_deliveries WHERE webhook_id = ?',
      )
      .get(webhookId);
    const counter = this._stmt(
        'SELECT next_seq FROM webhook_delivery_sequences WHERE webhook_id = ?',
      )
      .get(webhookId);
    return Math.max(
      Number(row.n) + 1,
      counter ? Number(counter.next_seq) : 1,
    );
  }

  deleteDelivery(id) {
    return this.transaction(() => {
      const row = this._stmt(
          'SELECT status FROM webhook_deliveries WHERE id = ?',
        )
        .get(id);
      const result = this._stmt(
        'DELETE FROM webhook_deliveries WHERE id = ?',
      ).run(id);
      const deleted = Number(result.changes) > 0;
      // A still-owed row removed here (recovery deleting an
      // orphan) settles as failed in the cumulative counters,
      // as in deleteWebhook's cascade; a terminal row was
      // counted when it settled.
      if (deleted && row
          && (row.status === 'pending' || row.status === 'delivering')) {
        this._bumpDeliveryCounters({ deliveries_failed_total: 1 });
      }
      return deleted;
    });
  }

  getDelivery(id) {
    const row = this._stmt('SELECT * FROM webhook_deliveries WHERE id = ?')
      .get(id);
    return row ? Store.deliveryRow(row) : null;
  }

  // Pending/delivering row count per subscription, in one query:
  // the dispatcher's backpressure check for a whole enqueue
  // round reads this once instead of counting per event.
  pendingDeliveryCounts() {
    const rows = this._stmt(
        "SELECT webhook_id, COUNT(*) AS n FROM webhook_deliveries " +
          "WHERE status IN ('pending', 'delivering') GROUP BY webhook_id",
      )
      .all();
    return new Map(rows.map((row) => [row.webhook_id, Number(row.n)]));
  }

  pendingDeliveryCount(webhookId) {
    const row = this._stmt(
        "SELECT COUNT(*) AS n FROM webhook_deliveries " +
          "WHERE webhook_id = ? AND status IN ('pending', 'delivering')",
      )
      .get(webhookId);
    return Number(row.n);
  }

  // Outbox recovery: deliveries that were queued or mid-attempt
  // when the process stopped, oldest first.
  pendingDeliveries(limit = 1000, offset = 0) {
    return this._stmt(
        "SELECT * FROM webhook_deliveries " +
          "WHERE status IN ('pending', 'delivering') " +
          // seq is the stable per-subscription order; rowid
          // can be reused by a later row after a delete.
          'ORDER BY created_at, webhook_id, seq LIMIT ? OFFSET ?',
      )
      .all(limit, offset)
      .map((row) => Store.deliveryRow(row));
  }

  static deliveryRow(row) {
    return {
      id: row.id,
      webhook_id: row.webhook_id,
      event: row.event,
      deal_id: row.deal_id === null ? null : Number(row.deal_id),
      status: row.status,
      attempts: Number(row.attempts),
      last_status_code:
        row.last_status_code === null ? null : Number(row.last_status_code),
      last_error: row.last_error === null ? null : sanitizeErrorMessage(row.last_error),
      payload: row.payload,
      created_at: Number(row.created_at),
      delivered_at: row.delivered_at === null ? null : Number(row.delivered_at),
      seq: row.seq === null || row.seq === undefined ? null : Number(row.seq),
      next_attempt_at: row.next_attempt_at === null
        || row.next_attempt_at === undefined
        ? null
        : Number(row.next_attempt_at),
    };
  }

  // Delivery-log aggregates for /health, in one query: queue
  // depth (rows still owed a send), the age of the oldest
  // such row, and the retained log's success/failure counts.
  // The log is pruned to the newest rows per subscription, so
  // delivered/failed count retained rows, not lifetime totals.
  deliveryStats(nowSeconds = Math.floor(Date.now() / 1000)) {
    const row = this._stmt(
        'SELECT ' +
          "COALESCE(SUM(status = 'pending'), 0) AS pending, " +
          "COALESCE(SUM(status = 'delivering'), 0) AS delivering, " +
          "COALESCE(SUM(status = 'delivered'), 0) AS delivered, " +
          "COALESCE(SUM(status = 'failed'), 0) AS failed, " +
          "MIN(CASE WHEN status IN ('pending', 'delivering') " +
          'THEN created_at END) AS oldest_pending_at ' +
          'FROM webhook_deliveries',
      )
      .get();
    const pending = Number(row.pending);
    const delivering = Number(row.delivering);
    const oldestPendingAt = row.oldest_pending_at === null
      || row.oldest_pending_at === undefined
      ? null
      : Number(row.oldest_pending_at);
    return {
      queue_depth: pending + delivering,
      pending,
      delivering,
      oldest_pending_at: oldestPendingAt,
      oldest_pending_age_seconds: oldestPendingAt === null
        ? null
        : Math.max(0, nowSeconds - oldestPendingAt),
      delivered_total: Number(row.delivered),
      failed_total: Number(row.failed),
    };
  }

  listDeliveries(webhookId, limit = 50, offset = 0, status, { cursor } = {}) {
    const clause = status === undefined
      ? 'WHERE webhook_id = ?'
      : 'WHERE webhook_id = ? AND status = ?';
    const params = status === undefined ? [webhookId] : [webhookId, status];
    const fingerprint = cursorFingerprint({
      webhookId: String(webhookId),
      status: status === undefined ? null : status,
    });
    let position = null;
    if (cursor !== undefined && cursor !== null) {
      if (offset) {
        throw new InvalidCursorError(
          'cursor and offset cannot be combined; page with one or the other',
        );
      }
      position = decodeCursor(cursor, 'deliveries', fingerprint, (pos, invalid) =>
        exactPosition(pos, { seq: 'int' }, invalid));
    }
    const total = Number(
      this._stmt(`SELECT COUNT(*) AS n FROM webhook_deliveries ${clause}`)
        .get(...params).n,
    );
    const pageClause = position
      ? `${clause} AND seq < ?`
      : clause;
    const pageParams = position ? [...params, position.seq] : params;
    // Newest first by the per-subscription sequence itself:
    // unique, monotonic, and stable for the row's life, where
    // created_at ties within a second and rowid can be reused
    // by a different row after a delete. The cursor names the
    // last seq served, so the next page is every seq below it.
    const rows = this._stmt(
        `SELECT id, webhook_id, event, deal_id,
                status, attempts, seq, last_status_code, last_error,
                created_at, delivered_at, next_attempt_at
         FROM webhook_deliveries ${pageClause}
         ORDER BY seq DESC LIMIT ? OFFSET ?`,
      )
      .all(...pageParams, limit + 1, position ? 0 : offset);
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const deliveries = page
      .map((row) => ({
        id: row.id,
        webhook_id: row.webhook_id,
        event: row.event,
        deal_id: row.deal_id === null ? null : Number(row.deal_id),
        status: row.status,
        attempts: Number(row.attempts),
        seq: row.seq === null || row.seq === undefined ? null : Number(row.seq),
        last_status_code:
          row.last_status_code === null ? null : Number(row.last_status_code),
        last_error: row.last_error === null ? null : sanitizeErrorMessage(row.last_error),
        created_at: Number(row.created_at),
        delivered_at: row.delivered_at === null ? null : Number(row.delivered_at),
        next_attempt_at: row.next_attempt_at === null
          || row.next_attempt_at === undefined
          ? null
          : Number(row.next_attempt_at),
      }));
    return {
      deliveries,
      total,
      has_more: hasMore,
      next_cursor: hasMore && page.length > 0
        ? encodeCursor('deliveries', fingerprint, {
          seq: Number(page[page.length - 1].seq),
        })
        : null,
    };
  }

  // -- idempotency keys ---------------------------------------------
  // Stored POST responses, replayed for a repeated
  // Idempotency-Key with an identical body. Rows expire after
  // the TTL (pruned on write); the stored body of a webhook
  // creation contains its secret, which already lives in the
  // webhooks table, so this adds no new exposure class.

  getIdempotencyKey(route, key, nowSeconds, ttlSeconds = 86400) {
    const row = this._stmt('SELECT * FROM idempotency_keys WHERE route = ? AND key = ?')
      .get(route, key);
    if (!row) return null;
    // Expiry is enforced on read, not only pruned on the next
    // write: a key nobody writes over must still stop replaying
    // (its stored response can contain a webhook secret).
    const now = nowSeconds === undefined
      ? Math.floor(Date.now() / 1000)
      : nowSeconds;
    if (Number(row.created_at) < now - ttlSeconds) {
      this._stmt('DELETE FROM idempotency_keys WHERE route = ? AND key = ?')
        .run(route, key);
      return null;
    }
    return {
      route: row.route,
      key: row.key,
      request_hash: row.request_hash,
      response_status: Number(row.response_status),
      response_body: row.response_body,
      resource_id: row.resource_id,
      created_at: Number(row.created_at),
    };
  }

  putIdempotencyKey({ route, key, requestHash, responseStatus, responseBody, resourceId, createdAt, ttlSeconds = 86400 }) {
    this._stmt('DELETE FROM idempotency_keys WHERE created_at < ?')
      .run(createdAt - ttlSeconds);
    this._stmt(
        'INSERT INTO idempotency_keys(route, key, request_hash, response_status, ' +
          'response_body, resource_id, created_at) VALUES(?, ?, ?, ?, ?, ?, ?) ' +
          'ON CONFLICT(route, key) DO NOTHING',
      )
      .run(route, key, requestHash, responseStatus, responseBody, resourceId || null, createdAt);
  }

  // Keep the delivery log bounded: newest `keep` finished rows
  // per webhook. Pending/delivering rows are never pruned --
  // they are the outbox, and deleting one loses a notification
  // that has not been sent yet.
  pruneDeliveries(webhookId, keep = 500) {
    this._stmt(
        `DELETE FROM webhook_deliveries
         WHERE webhook_id = ?
           AND status IN ('delivered', 'failed')
           AND seq NOT IN (
             SELECT seq FROM webhook_deliveries
             WHERE webhook_id = ? AND status IN ('delivered', 'failed')
             ORDER BY seq DESC LIMIT ?
           )`,
      )
      .run(webhookId, webhookId, keep);
  }
}

Store.SCHEMA_VERSION = 12;

Store.MIGRATIONS = {
  // v1: the original cache, subscriptions and delivery log.
  1(db) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS deals (
        deal_id INTEGER PRIMARY KEY,
        buyer TEXT NOT NULL,
        seller TEXT NOT NULL,
        seller_assigned INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL,
        amount_wei TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL DEFAULT 0,
        payload TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_deals_state ON deals(state);
      CREATE INDEX IF NOT EXISTS idx_deals_buyer ON deals(buyer);
      CREATE INDEX IF NOT EXISTS idx_deals_seller ON deals(seller);

      CREATE TABLE IF NOT EXISTS activity (
        seq INTEGER PRIMARY KEY,
        ts INTEGER NOT NULL DEFAULT 0,
        deal_id INTEGER NOT NULL,
        milestone_index INTEGER NOT NULL DEFAULT -1,
        action TEXT NOT NULL DEFAULT '',
        actor TEXT NOT NULL DEFAULT '',
        detail TEXT NOT NULL DEFAULT '',
        payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_activity_deal ON activity(deal_id);
      CREATE INDEX IF NOT EXISTS idx_activity_action ON activity(action);

      CREATE TABLE IF NOT EXISTS stats (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        payload TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS webhooks (
        id TEXT PRIMARY KEY,
        url TEXT NOT NULL,
        secret TEXT NOT NULL,
        events TEXT NOT NULL,
        address TEXT,
        active INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS webhook_deliveries (
        id TEXT PRIMARY KEY,
        webhook_id TEXT NOT NULL,
        event TEXT NOT NULL,
        deal_id INTEGER,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_status_code INTEGER,
        last_error TEXT,
        payload TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        delivered_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_deliveries_webhook
        ON webhook_deliveries(webhook_id, created_at DESC);
    `);
  },

  // v2: outbox sequence, a per-subscription monotonic number
  // assigned when the delivery row is created, so receivers can
  // order and gap-check events. Existing rows are backfilled in
  // insertion order.
  2(db) {
    const columns = db
      .prepare('PRAGMA table_info(webhook_deliveries)')
      .all()
      .map((row) => row.name);
    if (!columns.includes('seq')) {
      db.exec('ALTER TABLE webhook_deliveries ADD COLUMN seq INTEGER');
      const rows = db
        .prepare(
          'SELECT rowid, webhook_id FROM webhook_deliveries ORDER BY webhook_id, rowid',
        )
        .all();
      const counters = new Map();
      const update = db.prepare(
        'UPDATE webhook_deliveries SET seq = ? WHERE rowid = ?',
      );
      for (const row of rows) {
        const next = (counters.get(row.webhook_id) || 0) + 1;
        counters.set(row.webhook_id, next);
        update.run(next, row.rowid);
      }
    }
    db.exec(
      'CREATE INDEX IF NOT EXISTS idx_deliveries_status ' +
        'ON webhook_deliveries(status, created_at)',
    );
  },

  // v3: POST idempotency keys, and tombstones for activity seqs
  // that are known-unavailable (schema-invalid records, entries
  // of removed deals) so the backfill cursor can advance past
  // them instead of refetching the same hole forever.
  3(db) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS idempotency_keys (
        route TEXT NOT NULL,
        key TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        response_status INTEGER NOT NULL,
        response_body TEXT NOT NULL,
        resource_id TEXT,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (route, key)
      );
      CREATE INDEX IF NOT EXISTS idx_idempotency_created
        ON idempotency_keys(created_at);

      CREATE TABLE IF NOT EXISTS activity_skipped (
        seq INTEGER PRIMARY KEY,
        reason TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL DEFAULT 0
      );
    `);
  },

  // v4: index for the per-subscription sequence allocation
  // (MAX(seq) for one webhook) and sequence-ordered lookups.
  // The v1 (webhook_id, created_at) index cannot answer MAX(seq)
  // without scanning every delivery the subscription ever had,
  // which made each enqueue slower as the log grew.
  4(db) {
    db.exec(
      'CREATE INDEX IF NOT EXISTS idx_deliveries_webhook_seq ' +
        'ON webhook_deliveries(webhook_id, seq)',
    );
  },

  // v5: UNIQUE(webhook_id, seq) on the delivery outbox. The
  // per-subscription sequence is how receivers order events
  // and spot gaps, so two rows for one subscription must
  // never share it. Allocation (MAX(seq) + 1 inside the
  // enqueue transaction) already guarantees that for one
  // writer, and the instance lock now refuses a second
  // writer; the unique index is the backstop that turns any
  // remaining race (a lock bypassed by hand, a restored
  // backup written by two instances) into a failed insert
  // and a rolled-back sync instead of a duplicate sequence
  // reaching a receiver. The other tables already carry
  // their key uniqueness as primary keys: deals(deal_id),
  // activity(seq), activity_skipped(seq), meta(key),
  // stats(id), webhooks(id) and
  // idempotency_keys(route, key).
  //
  // Existing databases may already hold the duplicates this
  // forbids, so they are repaired first, in this same
  // transaction: the earliest row (by rowid) keeps its
  // sequence, later duplicates and NULL sequences are
  // reassigned above the subscription's current maximum in
  // rowid order. A reassigned row that is still owed a send
  // also has its payload sequence rewritten to match, so the
  // body a receiver gets agrees with the sequence header; a
  // finished row's payload is the audit record of what was
  // sent and is left alone.
  5(db) {
    const rows = db
      .prepare(
        'SELECT rowid, webhook_id, seq, status, payload ' +
          'FROM webhook_deliveries ORDER BY webhook_id, rowid',
      )
      .all();
    const maximum = new Map();
    for (const row of rows) {
      if (row.seq === null || row.seq === undefined) continue;
      const seq = Number(row.seq);
      if (seq > (maximum.get(row.webhook_id) || 0)) {
        maximum.set(row.webhook_id, seq);
      }
    }
    const seen = new Map();
    const updateSeq = db.prepare(
      'UPDATE webhook_deliveries SET seq = ? WHERE rowid = ?',
    );
    const updateSeqAndPayload = db.prepare(
      'UPDATE webhook_deliveries SET seq = ?, payload = ? WHERE rowid = ?',
    );
    for (const row of rows) {
      let kept = seen.get(row.webhook_id);
      if (!kept) {
        kept = new Set();
        seen.set(row.webhook_id, kept);
      }
      const seq = row.seq === null || row.seq === undefined
        ? null
        : Number(row.seq);
      if (seq !== null && !kept.has(seq)) {
        kept.add(seq);
        continue;
      }
      const reassigned = (maximum.get(row.webhook_id) || 0) + 1;
      maximum.set(row.webhook_id, reassigned);
      kept.add(reassigned);
      let payload = null;
      if (row.status === 'pending' || row.status === 'delivering') {
        try {
          const parsed = JSON.parse(row.payload);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            parsed.sequence = reassigned;
            payload = JSON.stringify(parsed);
          }
        } catch {
          // An unparseable payload is left as stored; the row
          // sequence and header still carry the repair.
        }
      }
      if (payload === null) updateSeq.run(reassigned, row.rowid);
      else updateSeqAndPayload.run(reassigned, payload, row.rowid);
    }
    // Replace the v4 lookup index with its unique twin under
    // the same name: MAX(seq) allocation keeps using it.
    db.exec('DROP INDEX IF EXISTS idx_deliveries_webhook_seq');
    db.exec(
      'CREATE UNIQUE INDEX idx_deliveries_webhook_seq ' +
        'ON webhook_deliveries(webhook_id, seq)',
    );
  },

  // v6: next_attempt_at on the delivery outbox (NULL when no
  // retry is scheduled). The retry backoff used to live only
  // in a process timer, so a restart during the wait
  // recovered the row as immediately due and retried at once
  // -- ignoring both the backoff schedule and a receiver's
  // Retry-After. Persisting the due time lets recovery re-arm
  // the remaining wait instead.
  6(db) {
    const columns = db
      .prepare('PRAGMA table_info(webhook_deliveries)')
      .all()
      .map((row) => row.name);
    if (!columns.includes('next_attempt_at')) {
      db.exec(
        'ALTER TABLE webhook_deliveries ADD COLUMN next_attempt_at INTEGER',
      );
    }
  },

  // v7: next_attempt_at moves from epoch milliseconds to
  // epoch seconds, the unit of every other *_at timestamp
  // stored and served. Existing millisecond values (anything
  // past 2100-01-01 read as seconds, which no retry schedule
  // can reach) are converted rounding up, so a pending retry
  // never becomes due earlier than its persisted schedule.
  7(db) {
    db.exec(
      'UPDATE webhook_deliveries ' +
        'SET next_attempt_at = (next_attempt_at + 999) / 1000 ' +
        'WHERE next_attempt_at > 4102444800',
    );
  },

  // v8: deals.search_text, the JS-lowercased title / criteria
  // / milestones blob q matches against (SQLite LOWER folds
  // ASCII only, so non-ASCII case-insensitive search never
  // matched), backfilled from the stored payload. The same
  // pass canonicalises padded wei spellings ("0005") in the
  // amount_wei column and in payload wei fields, rewriting
  // payload_hash to match, so amount sorting/filtering is
  // numeric for rows indexed before weiString canonicalised
  // and the next sync does not report a spurious update.
  8(db) {
    const columns = db
      .prepare('PRAGMA table_info(deals)')
      .all()
      .map((row) => row.name);
    if (!columns.includes('search_text')) {
      db.exec(
        "ALTER TABLE deals ADD COLUMN search_text TEXT NOT NULL DEFAULT ''",
      );
    }
    const rows = db
      .prepare('SELECT deal_id, title, amount_wei, payload FROM deals')
      .all();
    const update = db.prepare(
      'UPDATE deals SET amount_wei = ?, search_text = ?, ' +
        'payload = ?, payload_hash = ? WHERE deal_id = ?',
    );
    for (const row of rows) {
      let payload = row.payload;
      let searchText = String(row.title || '').toLowerCase();
      try {
        const deal = JSON.parse(row.payload);
        if (deal && typeof deal === 'object' && !Array.isArray(deal)) {
          for (const field of [
            'amount_wei', 'total_amount_wei',
            'min_successful_scored_amount_wei',
          ]) {
            if (typeof deal[field] === 'string') {
              deal[field] = canonicalWei(deal[field]);
            }
          }
          if (Array.isArray(deal.milestones)) {
            for (const milestone of deal.milestones) {
              if (milestone && typeof milestone.amount_wei === 'string') {
                milestone.amount_wei = canonicalWei(milestone.amount_wei);
              }
            }
          }
          payload = JSON.stringify(deal);
          searchText = dealSearchText(deal);
        }
      } catch {
        // An unparseable payload keeps its stored bytes; the
        // title still seeds search_text.
      }
      update.run(
        canonicalWei(row.amount_wei),
        searchText,
        payload,
        crypto.createHash('sha256').update(payload).digest('hex'),
        row.deal_id,
      );
    }
  },

  // v9: persisted per-subscription delivery sequence counter.
  // Allocation was MAX(seq) + 1, so deleting or pruning the
  // highest-seq row let its number be reissued to a different
  // delivery -- receivers ordering/deduping by sequence would
  // see two events share one. The counter records the next
  // number to issue, advances in recordDelivery's transaction
  // whenever a row lands, and survives pruning/deletion of
  // delivery rows. Backfilled above each subscription's
  // current maximum.
  9(db) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS webhook_delivery_sequences (
        webhook_id TEXT PRIMARY KEY,
        next_seq INTEGER NOT NULL
      );
    `);
    db.exec(
      'INSERT INTO webhook_delivery_sequences(webhook_id, next_seq) ' +
        'SELECT webhook_id, COALESCE(MAX(seq), 0) + 1 ' +
        'FROM webhook_deliveries GROUP BY webhook_id ' +
        'ON CONFLICT(webhook_id) DO UPDATE SET ' +
        'next_seq = MAX(next_seq, excluded.next_seq)',
    );
  },

  // v10: rebuild deals.search_text from the whitelisted text
  // fields only. Rows indexed before this version joined the
  // whole milestones JSON, so q matched key names
  // ("settlement_proposer") and non-text values; an unchanged
  // payload never re-upserts, so without this pass those rows
  // would keep matching until the deal next changed.
  10(db) {
    const rows = db
      .prepare('SELECT deal_id, title, payload FROM deals')
      .all();
    const update = db.prepare(
      'UPDATE deals SET search_text = ? WHERE deal_id = ?',
    );
    for (const row of rows) {
      let searchText = String(row.title || '').toLowerCase();
      try {
        const deal = JSON.parse(row.payload);
        if (deal && typeof deal === 'object' && !Array.isArray(deal)) {
          searchText = dealSearchText(deal);
        }
      } catch {
        // An unparseable payload keeps its stored bytes; the
        // title still seeds search_text, as in v8.
      }
      update.run(searchText, row.deal_id);
    }
  },

  // v11: cumulative delivery counters in meta (created /
  // delivered / failed / dropped), for /metrics. The
  // retained delivery log is pruned, so counting its rows
  // understates lifetime totals and can move backwards;
  // these counters are bumped transactionally as rows are
  // created and settle (recordDelivery and the bulk cancels)
  // and never decrease. Seeded here from the rows the log
  // still retains -- a lower bound on the true lifetime
  // totals for a database that predates the counters, and
  // exact from the upgrade on. Dropped rows are the failed,
  // zero-attempt rows carrying the dispatcher's 'dropped:'
  // last_error marker; they are seeded apart from failures
  // so the outcomes stay disjoint.
  11(db) {
    const seed = (key, select) => {
      db.exec(
        `INSERT OR IGNORE INTO meta(key, value) ` +
          `SELECT '${key}', CAST((${select}) AS TEXT)`,
      );
    };
    seed('deliveries_created_total',
      'SELECT COUNT(*) FROM webhook_deliveries');
    seed('deliveries_delivered_total',
      "SELECT COUNT(*) FROM webhook_deliveries WHERE status = 'delivered'");
    seed('deliveries_dropped_total',
      'SELECT COUNT(*) FROM webhook_deliveries ' +
        "WHERE status = 'failed' AND attempts = 0 " +
        "AND substr(last_error, 1, 8) = 'dropped:'");
    seed('deliveries_failed_total',
      'SELECT COUNT(*) FROM webhook_deliveries ' +
        "WHERE status = 'failed' AND (attempts <> 0 " +
        'OR last_error IS NULL ' +
        "OR substr(last_error, 1, 8) <> 'dropped:')");
  },

  // v12: rebuild deals.search_text with the Unicode NFC
  // fold q now applies to its words. Rows indexed before
  // this version keep whichever canonical form the deal
  // text arrived in, so a composed query still missed a
  // decomposed title; an unchanged payload never
  // re-upserts, so without this pass those rows would keep
  // missing until the deal next changed, as in v10.
  12(db) {
    const rows = db
      .prepare('SELECT deal_id, title, payload FROM deals')
      .all();
    const update = db.prepare(
      'UPDATE deals SET search_text = ? WHERE deal_id = ?',
    );
    for (const row of rows) {
      let searchText = String(row.title || '')
        .toLowerCase().normalize('NFC');
      try {
        const deal = JSON.parse(row.payload);
        if (deal && typeof deal === 'object' && !Array.isArray(deal)) {
          searchText = dealSearchText(deal);
        }
      } catch {
        // An unparseable payload keeps its stored bytes; the
        // title still seeds search_text, as in v10.
      }
      update.run(searchText, row.deal_id);
    }
  },
};

module.exports = { Store, MAX_Q_WORDS };
