'use strict';

const { parseRetryAfterMs } = require('./http-date');
const { parseMaybe, strictInt, MAX_SNAPSHOT_DEALS } = require('./normalize');

// Reads the escrow contract through genlayer-js. The package is an
// ESM dependency, so it is loaded with a dynamic import and only
// when chain mode is actually used; mock mode never touches it.
// Full-jitter exponential backoff: delay in [0, base * 2^attempt).
// Jitter keeps many pollers (or many retries after an outage)
// from landing on the endpoint in lockstep.
// Describe an unexpected payload by shape, not by content:
// embedding the whole value in the error bloats logs/health
// (the indexer caps it, but the retry classifier also reads
// it, and a payload containing "500" must not look like an
// HTTP 500), and JSON.stringify itself throws on BigInt or
// circular values, masking the real failure.
function describePayload(value) {
  if (Array.isArray(value)) return `array of ${value.length}`;
  if (value === null) return 'null';
  return typeof value;
}

function backoffDelayMs(attempt, baseMs, random = Math.random) {
  if (!baseMs || baseMs <= 0) return 0;
  const cap = baseMs * 2 ** attempt;
  return Math.floor(random() * cap);
}

// Transport errors arrive wrapped, sometimes several layers
// deep (genlayer-js over viem over fetch): the status, code
// and Retry-After that classify a failure routinely sit on a
// cause two or three levels down, under a generic outer
// message. Walk the chain (bounded, cycle-safe) instead of
// reading only the outermost error -- the same shape the
// SDK's read retry already handles.
function errorChain(error) {
  const chain = [];
  const seen = new Set();
  let current = error;
  while (current && typeof current === 'object'
    && !seen.has(current) && chain.length < 8) {
    chain.push(current);
    seen.add(current);
    current = current.cause;
  }
  return chain;
}

const RPC_RETRY_AFTER_CAP_MS = 30_000;

// Retry-After from wherever the transport put it: a numeric
// retryAfterMs, delta-seconds / HTTP-date retryAfter, or a
// headers bag (Headers-like with get(), or a plain object) on
// the error or a wrapped cause. Capped, so a hostile or
// broken endpoint cannot park the poller: the wait is inside
// one read's retry budget, and the poll loop's own backoff
// takes over after that.
function rpcRetryAfterMs(error, nowMs = Date.now()) {
  if (!error) return null;
  let raw;
  for (const level of errorChain(error)) {
    if (Number.isFinite(level.retryAfterMs) && level.retryAfterMs > 0) {
      return Math.min(level.retryAfterMs, RPC_RETRY_AFTER_CAP_MS);
    }
    raw = level.retryAfter ?? level.retry_after;
    const headers = level.headers || level.response?.headers;
    if (raw === undefined && headers) {
      raw = typeof headers.get === 'function'
        ? headers.get('retry-after')
        : headers['retry-after'] ?? headers['Retry-After'];
    }
    if (raw !== undefined && raw !== null && raw !== '') break;
    raw = undefined;
  }
  // Judged by the shared strict parser: delta-seconds or an
  // HTTP-date in one of its three wire spellings, never the
  // informal zone-less dates Date.parse would read in this
  // process's local timezone.
  return parseRetryAfterMs(raw, nowMs, RPC_RETRY_AFTER_CAP_MS);
}

// Only failures that can plausibly clear on their own are
// retried. Execution errors (missing view, bad parameters) and
// other deterministic rejections would fail identically and
// only add latency to the poll.
function isRetryableRpcError(error) {
  if (!error) return false;
  const chain = errorChain(error);
  if (chain.some((level) => level.code === 'RPC_TIMEOUT')) return true;
  const messages = chain.map((level) => String(level.message || level));
  // A deterministic rejection anywhere in the chain never
  // retries, however transient a wrapped cause underneath it
  // sounds ("execution failed: timeout" is a contract
  // outcome, not a slow RPC).
  if (messages.some((message) => /execution failed|missing or invalid parameters|method not found|unknown function/i.test(message))) {
    return false;
  }
  if (chain.some((level) => [
    'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ETIMEDOUT',
    'EAI_AGAIN', 'ENOTFOUND', 'EPIPE', 'ENETUNREACH',
    'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
    'UND_ERR_SOCKET', 'UND_ERR_ABORTED',
  ].includes(String(level.code || '')))) {
    return true;
  }
  // The HTTP status rides on the error object in most client
  // stacks (viem/fetch wrappers), not in the message: a 503
  // whose message is just "Service Unavailable" is transient
  // whatever its wording. JSON-RPC server errors are the
  // -32000..-32099 band (limit exceeded, server error), plus
  // -32603 internal error; the deterministic -326xx protocol
  // errors (invalid params, method not found) are not, and
  // an execution-failed message above already ruled those out.
  for (const level of chain) {
    for (const candidate of [
      level.status, level.statusCode, level.response?.status,
    ]) {
      const status = Number(candidate);
      if (Number.isInteger(status) && status >= 100 && status <= 599) {
        return status === 408 || status === 425 || status === 429
          || (status >= 500 && status <= 599);
      }
    }
    const rpcCode = Number(level.code);
    if (Number.isInteger(rpcCode)
        && ((rpcCode <= -32000 && rpcCode >= -32099)
          || rpcCode === -32603)) {
      return true;
    }
  }
  // A bare three-digit number in prose is not an HTTP status
  // ("deal 500 not found" must not retry): the status shapes
  // are an HTTP/status context or the standard reason phrase.
  return messages.some((message) => /timed out|timeout|fetch failed|network|socket|rate limit|too many requests|temporarily unavailable|service unavailable|bad gateway|gateway timeout|internal server error|\b(?:http|status|code)\D{0,20}(?:408|425|429|5\d\d)\b|\b(?:408|425|429|5\d\d)\s+(?:request timeout|too many requests|too early|internal|bad gateway|service unavailable|gateway timeout)/i.test(message));
}

// Only the package itself being absent may degrade "auto" to
// mock data. A genlayer-js that is installed but broken -- a
// transitive dependency missing, a syntax error, an exports
// map that refuses the entry point -- is a broken deployment,
// and serving demo data over it would hide exactly the failure
// the operator needs to see. Node reports both shapes as
// ERR_MODULE_NOT_FOUND; the package named in the message is
// what tells them apart.
function isGenlayerJsMissing(error) {
  if (!error || error.code !== 'ERR_MODULE_NOT_FOUND') return false;
  return /Cannot find (?:package|module) 'genlayer-js'/.test(
    String(error.message || ''),
  );
}

class ChainSource {
  constructor(config, deps = {}) {
    this.kind = 'chain';
    this.config = config;
    this.client = null;
    // Deployments predating get_activity_page reject that call. Once
    // seen, go straight to the legacy view instead of paying a
    // failed RPC (and its stderr noise) on every poll; re-probe
    // occasionally so a redeploy is picked up without a restart.
    this.legacyActivity = false;
    this.pollsSinceActivityProbe = 0;
    // Injectable for tests; production uses real timers/random.
    this.sleepImpl = deps.sleepImpl || ((ms) => new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      if (timer.unref) timer.unref();
    }));
    this.randomImpl = deps.randomImpl || Math.random;
    // Injectable for tests; production imports the real package.
    this.importImpl = deps.importImpl || (() => import('genlayer-js'));
  }

  async init() {
    let mod;
    try {
      mod = await this.importImpl();
    } catch (error) {
      if (!isGenlayerJsMissing(error)) throw error;
      const missing = new Error(
        'genlayer-js is not installed; run `npm install` in backend/ ' +
          'or start with DATA_SOURCE=mock for demo data',
      );
      missing.code = 'GENLAYER_JS_MISSING';
      missing.cause = error;
      throw missing;
    }
    const chains = mod.chains || {};
    // Chain identity and the consensus contract addresses in the
    // preset must move together; relabelling a preset with a
    // different chain id would read against a mismatched preset.
    // A custom RPC endpoint is fine, a custom id is not. Clarke
    // (4221) is the current deployment and the default; Studio
    // Next (61997) is the historical full build, still readable
    // when CHAIN_ID, CONTRACT_ADDRESS and RPC_URL move together.
    const presets = {
      4221: { exports: ['testnetClarke'], label: 'GenLayer Clarke testnet' },
      61997: {
        exports: ['studioDevnet', 'studionet'],
        label: 'GenLayer Studio Next (historical)',
      },
    };
    const preset = presets[Number(this.config.chainId)];
    if (!preset) {
      throw new Error(
        `CHAIN_ID=${this.config.chainId} is not a supported preset; ` +
          'this backend reads Clarke (4221, the default) or the ' +
          'historical Studio Next (61997). Set CHAIN_ID to one of ' +
          'those (a custom RPC_URL is still honoured).',
      );
    }
    const base = preset.exports
      .map((name) => chains[name])
      .find((chain) => chain && Number(chain.id) === Number(this.config.chainId));
    if (typeof mod.createClient !== 'function' || !base) {
      throw new Error(
        'unexpected genlayer-js exports: createClient/' +
          `${preset.exports.join('/')} (chain ${this.config.chainId}, ` +
          `${preset.label}) not found`,
      );
    }
    const chain = Object.assign({}, base, {
      rpcUrls: { default: { http: [this.config.rpcUrl] } },
    });
    this.client = mod.createClient({ chain });
    return this;
  }

  // One contract read, bounded and retried. Every attempt gets
  // an AbortSignal that fires at the timeout: clients that
  // honour it cancel the transport instead of leaving a hung
  // request behind, and the race bounds the wait regardless.
  // Transient failures retry with exponential backoff and full
  // jitter; deterministic execution errors surface immediately.
  async read(functionName, args = []) {
    if (!this.client) await this.init();
    const timeoutMs = this.config.rpcTimeoutMs || 30000;
    const maxRetries = this.config.rpcMaxRetries ?? 2;
    const retryBaseMs = this.config.rpcRetryBaseMs ?? 250;
    let lastError;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      if (attempt > 0) {
        // Never sooner than a Retry-After the endpoint asked
        // for: retrying a 429 after the ~250ms base backoff
        // when it said "come back in 30s" is how a poller
        // turns a rate limit into a ban. The maximum, not a
        // replacement, so a short Retry-After cannot shrink
        // the backoff either.
        await this.sleepImpl(Math.max(
          backoffDelayMs(attempt - 1, retryBaseMs, this.randomImpl),
          rpcRetryAfterMs(lastError) ?? 0,
        ));
      }
      const controller = new AbortController();
      let timer;
      try {
        const raw = await Promise.race([
          this.client.readContract({
            address: this.config.contractAddress,
            functionName,
            args,
            signal: controller.signal,
          }),
          new Promise((_, reject) => {
            timer = setTimeout(() => {
              const error = new Error(
                `RPC read ${functionName} timed out after ${timeoutMs}ms`,
              );
              error.code = 'RPC_TIMEOUT';
              controller.abort(error);
              reject(error);
            }, timeoutMs);
            if (timer.unref) timer.unref();
          }),
        ]).finally(() => clearTimeout(timer));
        return parseMaybe(raw);
      } catch (error) {
        lastError = error;
        // A client that honours the signal rejects with an abort
        // error rather than our timeout; normalise it so callers
        // (and the legacy-view check) see one shape.
        if (controller.signal.aborted && lastError.code !== 'RPC_TIMEOUT') {
          const timeout = new Error(
            `RPC read ${functionName} timed out after ${timeoutMs}ms`,
          );
          timeout.code = 'RPC_TIMEOUT';
          timeout.cause = error;
          lastError = timeout;
        }
        if (attempt >= maxRetries || !isRetryableRpcError(lastError)) {
          throw lastError;
        }
      }
    }
    throw lastError;
  }

  // One full snapshot: stats, every deal (paged, newest first from
  // the contract), and the latest activity entries. The deal count
  // is small enough on Clarke that a full sweep per poll is
  // cheap; the SQLite cache absorbs read traffic between polls.
  async fetchSnapshot(options = {}) {
    const stats = await this._readStats();
    const total = strictInt(stats.deal_count);
    if (total > MAX_SNAPSHOT_DEALS) {
      // Refuse before the sweep, not after accumulating it:
      // the whole set is held and diffed in memory per poll.
      throw new Error(
        `get_stats reports ${total} deals, over the ` +
          `${MAX_SNAPSHOT_DEALS} sanity ceiling; refusing the sweep`,
      );
    }

    // Offset paging over a newest-first list races creations: a
    // deal landing between pages shifts every later page, which
    // repeats one deal and drops another, and a single-page
    // sweep can silently swap the oldest deal for the new one.
    // The sweep is therefore validated as a set, not a count:
    // exactly `total` records, no duplicate or out-of-range id,
    // and the only ids in [0, total) left unclaimed are the ones
    // bad-deal_id records must belong to. Those records are
    // passed through untouched for the indexer to skip as
    // poison -- dropping them here would fail every poll whole
    // for one unreadable record. Any other inconsistency fails
    // the round; the next poll re-reads a settled list.
    const records = [];
    const pageSize = this.config.pageSize;
    for (let offset = 0; offset < total; offset += pageSize) {
      const page = await this.read('get_deals', [BigInt(offset), BigInt(pageSize)]);
      if (!Array.isArray(page)) {
        throw new Error(`get_deals returned an unexpected payload (${describePayload(page)})`);
      }
      if (page.length > pageSize) {
        throw new Error(
          `inconsistent snapshot: get_deals page at offset ${offset} ` +
            `returned ${page.length} deals, more than the ${pageSize} requested`,
        );
      }
      records.push(...page);
      if (page.length < pageSize) break;
    }
    if (records.length !== total) {
      // A short (or long) sweep must fail the poll: applying it
      // would make the indexer treat the missing deals as
      // deleted, or invent ones stats never declared.
      throw new Error(
        `incomplete snapshot: get_stats reports ${total} deals, ` +
          `get_deals returned ${records.length}`,
      );
    }
    const seenIds = new Set();
    let unidentified = 0;
    for (const record of records) {
      const id = record && typeof record === 'object' && !Array.isArray(record)
        ? strictInt(record.deal_id)
        : null;
      if (id === null || id < 0) {
        unidentified += 1;
        continue;
      }
      if (id >= total) {
        throw new Error(
          `inconsistent snapshot: deal_id ${id} is outside the ` +
            `${total} deals get_stats declared (sweep raced a creation)`,
        );
      }
      if (seenIds.has(id)) {
        throw new Error(
          `inconsistent snapshot: deal_id ${id} appeared twice in ` +
            'the sweep (page offsets shifted mid-read)',
        );
      }
      seenIds.add(id);
    }
    if (seenIds.size + unidentified !== total) {
      throw new Error(
        `inconsistent snapshot: sweep claimed ${seenIds.size} of ` +
          `${total} deal ids with ${unidentified} unidentifiable record(s)`,
      );
    }

    // Re-read stats after the sweep: a creation (or any counter
    // move) during the pages means the records and the stats
    // describe different chain states, and the diff would
    // ghost-delete or misreport. Fail the round whole; the
    // last good cache keeps serving until a settled poll.
    const confirm = await this._readStats();
    const changed = ChainSource._statsChanges(stats, confirm);
    if (changed.length > 0) {
      throw new Error(
        `inconsistent snapshot: get_stats changed during the deal ` +
          `sweep (${changed.join(', ')}); retrying next poll`,
      );
    }

    const activity = await this.fetchActivity(options.activityCursor ?? -1);

    return {
      stats,
      deals: records,
      activity: activity.entries,
      activity_total: activity.total,
      // Only a total read from get_activity_count is
      // authoritative. A total inferred from the newest seq a
      // legacy / count-less page happened to show is a lower
      // bound, not the head: the newest entry may be missing
      // or unreadable, so the inferred value can sit below
      // the real total and must never be read as a regression
      // (chain reset) by the indexer.
      activity_total_authoritative: activity.authoritative === true,
      activity_floor: activity.floor,
    };
  }

  async _readStats() {
    const stats = await this.read('get_stats');
    const count = stats && typeof stats === 'object' && !Array.isArray(stats)
      ? strictInt(stats.deal_count)
      : null;
    if (count === null || count < 0) {
      // A malformed stats payload must fail the poll so the last
      // good cache keeps serving, not overwrite it with zeroes.
      throw new Error(`get_stats returned an unexpected payload (${describePayload(stats)})`);
    }
    return stats;
  }

  // Fields that must not move between the two stats reads of one
  // sweep. Compared as strings so a counter spelled as a JSON
  // number in one read and a string in the other is not a move;
  // a field present in only one read is.
  static _statsChanges(before, after) {
    const fields = [
      'deal_count', 'total_locked_wei', 'total_released_wei',
      'total_paid_to_sellers_wei', 'total_refunded_to_buyers_wei',
      'total_claimable_wei', 'interface_version',
      'settled_count', 'open_count', 'listed_count',
      'cancelled_count', 'pending_seller_accept_count',
      'paused_count', 'min_escrow_amount_wei',
      'min_milestone_amount_wei',
    ];
    const changed = [];
    for (const field of fields) {
      const a = before[field];
      const b = after[field];
      if (a === undefined && b === undefined) continue;
      if (a === undefined || b === undefined || String(a) !== String(b)) {
        changed.push(`${field}: ${a} -> ${b}`);
      }
    }
    return changed;
  }

  // Activity backfill from the stored cursor. The cursor is the
  // highest seq covered contiguously, so the fetch targets
  // exactly the missing window (cursor, cursor + page budget]
  // oldest-first: coverage never leapfrogs a hole, and a burst
  // larger than one poll's budget is caught up over later polls
  // with health reporting the gap meanwhile. get_activity_count
  // gives the head so window offsets can be computed directly
  // (entry seq s sits at offset count-1-s in the newest-first
  // paging view). Entries appended mid-fetch shift offsets and
  // can duplicate or defer a few entries; the store dedupes by
  // seq and the next poll's window starts at the new cursor, so
  // the window still closes without holes.
  //
  // Deployments predating the paginated view reject those calls;
  // fall back to the original get_activity(limit) signature,
  // which can only see the newest page. Its floor (the oldest
  // seq it can show) is reported so health does not demand
  // history the deployment cannot serve; a burst larger than
  // one page between polls still leaves a real, reported gap.
  async fetchActivity(cursor = -1) {
    const pageSize = this.config.activityLimit;
    const maxPages = this.config.activityBackfillMaxPages || 50;
    if (this.legacyActivity) {
      this.pollsSinceActivityProbe += 1;
      if (this.pollsSinceActivityProbe < 20) {
        return this._fetchLegacyActivity(pageSize);
      }
      this.pollsSinceActivityProbe = 0;
      this.legacyActivity = false; // re-probe below
    }

    let total = null;
    try {
      const count = await this.read('get_activity_count');
      const parsed = strictInt(count);
      if (parsed !== null && parsed >= 0) total = parsed;
    } catch (error) {
      if (!ChainSource.isMissingViewError(error)) throw error;
      // Count view missing but the page view may exist; page
      // newest-first until the cursor is reached instead.
    }

    if (total !== null) {
      const start = cursor + 1;
      const end = Math.min(total, start + pageSize * maxPages);
      const entries = [];
      for (let windowStart = start; windowStart < end; windowStart += pageSize) {
        const windowEnd = Math.min(windowStart + pageSize, end);
        let batch;
        try {
          batch = await this.read('get_activity_page', [
            BigInt(total - windowEnd),
            BigInt(windowEnd - windowStart),
          ]);
        } catch (error) {
          if (!ChainSource.isMissingViewError(error)) throw error;
          this.legacyActivity = true;
          this.pollsSinceActivityProbe = 0;
          return this._fetchLegacyActivity(pageSize);
        }
        if (!Array.isArray(batch) || batch.length > windowEnd - windowStart) {
          throw new Error(
            `get_activity_page returned an unexpected payload (${describePayload(batch)})`,
          );
        }
        entries.push(...batch);
        if (batch.length === 0) break;
      }
      return { entries, total, authoritative: true, floor: null };
    }

    // No count view: page newest-first until the oldest entry
    // seen reaches the cursor, the history runs out, or the
    // page budget is spent (gap reported by health).
    const entries = [];
    let floor = null;
    for (let page = 0; page < maxPages; page += 1) {
      let batch;
      try {
        batch = await this.read('get_activity_page', [
          BigInt(page * pageSize),
          BigInt(pageSize),
        ]);
      } catch (error) {
        if (page > 0) break;
        if (!ChainSource.isMissingViewError(error)) throw error;
        this.legacyActivity = true;
        this.pollsSinceActivityProbe = 0;
        return this._fetchLegacyActivity(pageSize);
      }
      if (!Array.isArray(batch) || batch.length > pageSize) {
        throw new Error(
          `get_activity_page returned an unexpected payload (${describePayload(batch)})`,
        );
      }
      if (batch.length === 0) break;
      entries.push(...batch);
      const seqs = batch.map((entry) => strictInt(entry && entry.seq))
        .filter((seq) => seq !== null);
      const oldest = seqs.length ? Math.min(...seqs) : null;
      if (batch.length < pageSize) {
        floor = oldest; // reached the start of history
        break;
      }
      if (oldest !== null && oldest <= cursor + 1) break;
    }
    const seqs = entries.map((entry) => strictInt(entry && entry.seq))
      .filter((seq) => seq !== null);
    return {
      entries,
      // Inferred from the newest seq seen, not read from a
      // count view: a lower bound only (see fetchSnapshot).
      total: seqs.length ? Math.max(...seqs) + 1 : null,
      authoritative: false,
      floor,
    };
  }

  async _fetchLegacyActivity(pageSize) {
    const legacy = await this.read('get_activity', [BigInt(pageSize)]);
    if (!Array.isArray(legacy) || legacy.length > pageSize) {
      throw new Error(`get_activity returned an unexpected payload (${describePayload(legacy)})`);
    }
    const seqs = legacy.map((entry) => strictInt(entry && entry.seq))
      .filter((seq) => seq !== null);
    return {
      entries: legacy,
      // Inferred from the newest seq on the page, not read
      // from a count view: a lower bound only. If the newest
      // entries are unreadable (bad seq), this sits below the
      // real head and below totals recorded earlier -- that
      // is a page artifact, not a chain reset.
      total: seqs.length ? Math.max(...seqs) + 1 : null,
      authoritative: false,
      floor: seqs.length ? Math.min(...seqs) : null,
    };
  }

  // A deployment without get_activity_page fails the call with an
  // execution error. Timeouts and transport failures say nothing
  // about the view existing, so they must not trigger the legacy
  // downgrade (which would silently cap activity at one page).
  // The verdict walks the cause chain like the retry
  // classifier: the transport wraps the execution error under
  // a generic outer message ("request failed"), and judging
  // only the outer spelling meant a legacy deployment behind
  // such a wrapper never downgraded -- every poll failed
  // whole instead of serving the legacy activity page. A
  // timeout anywhere in the chain still vetoes the downgrade,
  // and the JSON-RPC method-not-found code (-32601) counts
  // wherever it rides.
  static isMissingViewError(error) {
    if (!error) return false;
    const chain = errorChain(error);
    if (chain.some((level) => level.code === 'RPC_TIMEOUT')) return false;
    if (chain.some((level) => Number(level.code) === -32601)) return true;
    return chain.some((level) => /execution failed|missing or invalid parameters|method not found|unknown function/i.test(
      String(level.message || level),
    ));
  }
}

module.exports = {
  ChainSource,
  backoffDelayMs,
  isRetryableRpcError,
  rpcRetryAfterMs,
  isGenlayerJsMissing,
};
