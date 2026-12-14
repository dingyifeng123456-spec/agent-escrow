'use strict';

const {
  normalizeDeal,
  normalizeStats,
  normalizeActivity,
  strictInt,
  isAddress,
  ZERO_ADDRESS,
  DEAL_STATES: DEAL_STATE_LIST,
  MAX_WEI_DIGITS,
  MAX_MILESTONES,
  MAX_SNAPSHOT_DEALS,
  MAX_SNAPSHOT_ACTIVITY,
} = require('./normalize');
const { sanitizeErrorMessage } = require('./errors');

const DEAL_STATES = new Set(DEAL_STATE_LIST);
const MILESTONE_STATES = new Set([
  'PENDING', 'OPEN', 'DELIVERED', 'DISPUTED', 'RELEASED', 'SETTLED', 'CANCELLED',
]);

function integrityError(message) {
  const error = new Error(`snapshot integrity check failed: ${message}`);
  error.code = 'SNAPSHOT_INTEGRITY';
  return error;
}

function isIntLike(value) {
  return strictInt(value) !== null;
}

function isWeiLike(value) {
  if (typeof value === 'bigint') {
    return value >= 0n && value.toString(10).length <= MAX_WEI_DIGITS;
  }
  if (Number.isSafeInteger(value)) return value >= 0;
  // Judged by canonical length, like weiString: leading-zero
  // padding is normalized away, not overflow.
  return typeof value === 'string' && /^\d+$/.test(value.trim())
    && value.trim().replace(/^0+(?=\d)/, '').length <= MAX_WEI_DIGITS;
}

const DEAL_STRING_FIELDS = [
  'title', 'criteria', 'delivery_url', 'delivery_note',
  'dispute_reason', 'verdict', 'verdict_reason',
];

// Schema-check one raw deal. Returns a reason string when the
// record is poison (present in the snapshot but unusable), or
// null when it is safe to normalize and store.
function dealPoisonReason(raw, deal, declaredCount) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'not an object';
  if (!deal) return 'bad deal_id';
  if (declaredCount !== null && deal.deal_id >= declaredCount) {
    return `deal_id outside deal_count ${declaredCount}`;
  }
  if (!isAddress(deal.buyer) || deal.buyer === ZERO_ADDRESS) return 'invalid buyer';
  if (!isAddress(deal.seller)) return 'invalid seller';
  if (deal.seller_assigned && deal.seller === ZERO_ADDRESS) {
    return 'assigned to the zero address';
  }
  if (raw.state !== undefined && typeof raw.state !== 'string') return 'bad state';
  if (!DEAL_STATES.has(deal.state)) return `unknown state "${deal.state}"`;
  if (!isWeiLike(raw.total_amount_wei ?? raw.amount_wei)) return 'bad amount_wei';
  for (const field of DEAL_STRING_FIELDS) {
    if (raw[field] !== undefined && typeof raw[field] !== 'string') {
      return `bad ${field}`;
    }
  }
  if (raw.milestones !== undefined && !Array.isArray(raw.milestones)) {
    return 'milestones is not an array';
  }
  if (Array.isArray(raw.milestones) && raw.milestones.length > MAX_MILESTONES) {
    return `too many milestones (${raw.milestones.length})`;
  }
  if (raw.milestone_count !== undefined) {
    // The contract reports milestone_count as the length of
    // the milestones array it sends alongside. A mismatch
    // means the record was truncated or fabricated in transit;
    // serving it would understate the deal (and its seller
    // stats) with no sign anything is missing.
    const declared = strictInt(raw.milestone_count);
    if (declared === null || declared < 0) return 'bad milestone_count';
    if (Array.isArray(raw.milestones) && declared !== raw.milestones.length) {
      return `milestone_count is ${declared} but ${raw.milestones.length} milestones sent`;
    }
    if (!Array.isArray(raw.milestones) && declared > 0) {
      return 'milestone_count without milestones';
    }
  }
  let milestoneTotal = 0n;
  for (let i = 0; i < deal.milestones.length; i += 1) {
    const milestone = deal.milestones[i];
    if (!milestone || typeof milestone !== 'object') return 'bad milestone';
    if (!MILESTONE_STATES.has(String(milestone.state || '').toUpperCase())) {
      return `milestone in unknown state "${milestone.state}"`;
    }
    // Judge the amount as written, not as normalized: a
    // non-numeric amount normalizes to "0", which would pass
    // here and silently rewrite the milestone's value whenever
    // the remaining amounts happened to sum to the total.
    const rawMilestone = Array.isArray(raw.milestones) ? raw.milestones[i] : null;
    if (rawMilestone && rawMilestone.index !== undefined
        && strictInt(rawMilestone.index) !== i) {
      // Milestones are positional: a shuffled or duplicated
      // index would reorder closing results (the per-buyer
      // successful cap is order-sensitive) and mislabel every
      // milestone the API serves.
      return 'milestone index out of position';
    }
    if (rawMilestone && rawMilestone.amount_wei !== undefined
        && !isWeiLike(rawMilestone.amount_wei)) {
      return 'milestone with bad amount_wei';
    }
    if (!isWeiLike(milestone.amount_wei)) return 'milestone with bad amount_wei';
    for (const field of ['original_amount_wei', 'partial_released_wei']) {
      if (rawMilestone && rawMilestone[field] !== undefined
          && !isWeiLike(rawMilestone[field])) {
        return `milestone with bad ${field}`;
      }
    }
    // amount_wei is the remainder after any partial release;
    // the original amounts are what sum to the deal total.
    milestoneTotal += BigInt(
      milestone.original_amount_wei ?? milestone.amount_wei,
    );
  }
  if (deal.milestones.length > 0 && milestoneTotal !== BigInt(deal.amount_wei)) {
    return `milestone amounts sum to ${milestoneTotal}, not the deal total ${deal.amount_wei}`;
  }
  return null;
}

// Schema check only. Whether the referenced deal is known is
// the caller's call, because the two unknown cases tombstone
// differently (see validateSnapshot).
function activityPoisonReason(raw, entry) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'not an object';
  if (!entry) return 'bad seq';
  // payment_withdrawn, the saved-seller bookmarks
  // (seller_followed / seller_unfollowed), the seller
  // availability marks, the buyer spending-cap changes
  // and the saved-search changes belong to no deal (deal_id -1
  // on-chain); every other action names a real deal.
  const dealLess = entry.action === 'payment_withdrawn'
    || entry.action === 'seller_followed'
    || entry.action === 'seller_unfollowed'
    || entry.action === 'seller_availability_set'
    || entry.action === 'seller_availability_cleared'
    || entry.action === 'buyer_spending_limits_set'
    || entry.action === 'buyer_spending_limits_cleared'
    || entry.action === 'search_saved'
    || entry.action === 'search_deleted';
  if (!isIntLike(raw.deal_id)
      || entry.deal_id < (dealLess ? -1 : 0)) {
    return 'bad deal_id';
  }
  if (typeof raw.action !== 'string' || !raw.action || raw.action.length > 128) {
    return 'bad action';
  }
  if (raw.ts !== undefined && (!isIntLike(raw.ts) || Number(raw.ts) < 0)) return 'bad ts';
  if (raw.milestone_index !== undefined && !isIntLike(raw.milestone_index)) {
    return 'bad milestone_index';
  }
  if (raw.actor !== undefined && raw.actor !== '' && !isAddress(String(raw.actor))) {
    return 'bad actor';
  }
  if (raw.detail !== undefined && typeof raw.detail !== 'string') return 'bad detail';
  return null;
}

// A snapshot is applied whole or not at all -- with one
// exception: individual poison records. A single schema-invalid
// deal or activity entry must not freeze the whole cache (the
// record is on-chain and will be invalid on every poll), so it
// is skipped, counted, and reported through the sync result and
// health, while the rest of the snapshot applies. Structural
// problems still fail the poll whole: a truncated sweep
// (fewer raw deals than stats.deal_count) would make the diff
// treat missing deals as deletions, and malformed stats cannot
// be served at all. Skipped deal ids are returned so the ghost
// sweep keeps any previously cached copy instead of deleting a
// deal that is still on-chain but currently unreadable.
function validateSnapshot(snapshot, options = {}) {
  if (!snapshot || typeof snapshot !== 'object') {
    throw integrityError('source returned no snapshot object');
  }
  if (!Array.isArray(snapshot.deals)) {
    throw integrityError('deals is not an array');
  }
  if (snapshot.deals.length > MAX_SNAPSHOT_DEALS) {
    throw integrityError(
      `snapshot carries ${snapshot.deals.length} deals, over the ` +
        `${MAX_SNAPSHOT_DEALS} sanity ceiling`,
    );
  }
  if (snapshot.activity !== undefined && !Array.isArray(snapshot.activity)) {
    throw integrityError('activity is not an array');
  }
  if (Array.isArray(snapshot.activity)
      && snapshot.activity.length > MAX_SNAPSHOT_ACTIVITY) {
    throw integrityError(
      `snapshot carries ${snapshot.activity.length} activity entries, ` +
        `over the ${MAX_SNAPSHOT_ACTIVITY} sanity ceiling`,
    );
  }
  const rawStats = snapshot.stats && typeof snapshot.stats === 'object'
    ? snapshot.stats
    : {};

  let declaredCount = null;
  if (rawStats.deal_count !== undefined && rawStats.deal_count !== null) {
    // Strict, like every other id/count from the source:
    // Number() would read true, "" and [] as a count the
    // payload never carried.
    declaredCount = strictInt(rawStats.deal_count);
    if (declaredCount === null || declaredCount < 0) {
      throw integrityError(`stats.deal_count is not a count: ${rawStats.deal_count}`);
    }
    if (snapshot.deals.length !== declaredCount) {
      // Fewer deals than declared is a truncated sweep; more is
      // a sweep that raced a creation (or a lying source). Either
      // way the id set cannot be the declared one, and applying
      // it would ghost-delete or invent deals, so the round
      // fails whole and the next poll re-reads.
      throw integrityError(
        `stats.deal_count is ${declaredCount} but the snapshot carries ` +
          `${snapshot.deals.length} deals`,
      );
    }
  }
  for (const field of ['total_locked_wei', 'total_released_wei',
                       'total_paid_to_sellers_wei',
                       'total_refunded_to_buyers_wei',
                       'total_claimable_wei',
                       'min_escrow_amount_wei', 'min_milestone_amount_wei']) {
    // Judged as written (isWeiLike): String() would read an
    // array ["5"] as the wei amount 5.
    if (rawStats[field] !== undefined && !isWeiLike(rawStats[field])) {
      throw integrityError(
        `stats.${field} is not a wei integer within ${MAX_WEI_DIGITS} digits`,
      );
    }
  }
  if (rawStats.interface_version !== undefined) {
    const version = strictInt(rawStats.interface_version);
    if (version === null || version < 0) {
      throw integrityError(
        `stats.interface_version is not a version: ${rawStats.interface_version}`,
      );
    }
  }
  for (const field of ['open_count', 'settled_count', 'listed_count',
                       'cancelled_count', 'pending_seller_accept_count',
                       'paused_count']) {
    if (rawStats[field] === undefined) continue;
    const value = strictInt(rawStats[field]);
    if (value === null || value < 0) {
      throw integrityError(`stats.${field} is not a count: ${rawStats[field]}`);
    }
    if (declaredCount !== null && value > declaredCount) {
      // Every sub-count is a subset of the deals that exist;
      // one larger than deal_count cannot describe this
      // snapshot, and serving it would put /api/stats at odds
      // with the deal list it summarizes.
      throw integrityError(
        `stats.${field} is ${value}, more than deal_count ${declaredCount}`,
      );
    }
  }

  const deals = [];
  const skippedDeals = [];
  const seenDealIds = new Set();
  for (const raw of snapshot.deals) {
    const deal = normalizeDeal(raw);
    const dealId = deal ? deal.deal_id : null;
    if (dealId !== null && seenDealIds.has(dealId)) {
      skippedDeals.push({ deal_id: dealId, reason: 'duplicate deal_id' });
      continue;
    }
    if (dealId !== null) seenDealIds.add(dealId);
    const reason = dealPoisonReason(raw, deal, declaredCount);
    if (reason) {
      skippedDeals.push({ deal_id: dealId, reason });
      continue;
    }
    deals.push(deal);
  }

  // Activity may reference a deal that was skipped this poll but
  // is already cached from an earlier good snapshot; those
  // entries are still stored.
  //
  // A deal that is present in the snapshot but unreadable
  // (poison, or the missing id a bad-deal_id record must belong
  // to) will be unreadable on every poll, so its entries are
  // skipped and tombstoned: the cursor advances and the loss is
  // counted. A deal that is absent from the snapshot entirely
  // is different -- it is most likely a deal created between
  // the deal sweep and the activity fetch, whose record the
  // next poll will carry. Tombstoning its entries would drop
  // them permanently and let the cursor leapfrog the hole, so
  // those entries are skipped WITHOUT a tombstone: the cursor
  // stops below them, health reports the gap, and the next
  // poll refetches from the cursor once the deal is known.
  const knownDealIds = new Set(deals.map((deal) => deal.deal_id));
  for (const id of options.knownDealIds || []) knownDealIds.add(id);
  const unreadableDealIds = new Set();
  let unidentifiedDeals = 0;
  for (const entry of skippedDeals) {
    if (entry.deal_id === null) {
      unidentifiedDeals += 1;
    } else if (declaredCount === null || entry.deal_id < declaredCount) {
      unreadableDealIds.add(entry.deal_id);
    }
  }
  if (unidentifiedDeals > 0 && declaredCount !== null) {
    // The ids in [0, deal_count) that no readable record claims
    // are the ones the bad-deal_id records belong to.
    for (let id = 0; id < declaredCount; id += 1) {
      if (!seenDealIds.has(id)) unreadableDealIds.add(id);
    }
  }

  // The declared activity total bounds the valid seq range:
  // seqs are 0..activity_total-1. An entry at or past the total
  // describes activity the source itself says does not exist
  // yet (a page that raced ahead, or a lying source). Storing
  // it would put a future entry in the log, stretch the gap
  // report to a head that is not real, and -- once the real
  // entry with that seq lands -- shadow it behind the
  // INSERT OR IGNORE. Tombstoning it is just as wrong: the
  // real entry must still be fetchable when the total catches
  // up. So it is skipped and counted as poison, with no row
  // and no tombstone, exactly like an entry for a deal that
  // has not appeared yet.
  let activityTotal = null;
  if (snapshot.activity_total !== undefined && snapshot.activity_total !== null) {
    activityTotal = strictInt(snapshot.activity_total);
    if (activityTotal === null || activityTotal < 0) {
      throw integrityError(
        `activity_total is not a count: ${snapshot.activity_total}`,
      );
    }
    // A non-authoritative total is inferred from the newest
    // seq a legacy / count-less page showed -- a lower bound,
    // not the head. It must not bound the valid seq range:
    // an entry past it is proof the real head is higher, not
    // a future entry. Only a total read from a count view
    // (flag absent means the source declares its total)
    // bounds seqs, and only that kind can regress.
    if (snapshot.activity_total_authoritative === false) {
      activityTotal = null;
    }
  }

  // Activity pages can overlap when entries land between page
  // fetches, so identical duplicates dedupe; the same seq with
  // different content is poison and the later copy is skipped.
  const activityBySeq = new Map();
  const skippedActivity = [];
  for (const raw of snapshot.activity || []) {
    const entry = normalizeActivity(raw);
    if (entry && activityTotal !== null && entry.seq >= activityTotal) {
      skippedActivity.push({
        seq: entry.seq,
        reason: `seq outside activity_total ${activityTotal}`,
        tombstone: false,
      });
      continue;
    }
    const reason = activityPoisonReason(raw, entry);
    if (reason) {
      skippedActivity.push({ seq: entry ? entry.seq : null, reason });
      continue;
    }
    if (entry.deal_id >= 0 && !knownDealIds.has(entry.deal_id)) {
      if (unreadableDealIds.has(entry.deal_id)) {
        skippedActivity.push({
          seq: entry.seq,
          reason: 'references a skipped deal',
        });
      } else {
        skippedActivity.push({
          seq: entry.seq,
          reason: 'references an unknown deal',
          tombstone: false,
        });
      }
      continue;
    }
    const previous = activityBySeq.get(entry.seq);
    if (previous) {
      // Every normalized field must agree, not just deal and
      // action: a duplicate naming a different actor or
      // detail (the payee/seller an address-filtered webhook
      // routes on) is a conflicting copy, and silently
      // keeping the first would route -- or withhold -- the
      // notification on whichever spelling the page race
      // happened to put first, with nothing counted as
      // skipped. Identical duplicates still dedupe.
      if (previous.deal_id !== entry.deal_id
          || previous.action !== entry.action
          || previous.ts !== entry.ts
          || previous.milestone_index !== entry.milestone_index
          || previous.actor !== entry.actor
          || previous.detail !== entry.detail) {
        skippedActivity.push({ seq: entry.seq, reason: 'conflicting duplicate seq', tombstone: false });
      }
      continue;
    }
    activityBySeq.set(entry.seq, entry);
  }
  const activity = [...activityBySeq.values()].sort((a, b) => a.seq - b.seq);
  deals.sort((a, b) => a.deal_id - b.deal_id);
  return {
    deals,
    activity,
    stats: normalizeStats(rawStats, deals),
    skipped: { deals: skippedDeals, activity: skippedActivity },
  };
}

// Chain reset / reorg detection. Deal ids and activity seqs are
// append-only on an honest chain: deal_count and activity_total
// never go backwards. When they do -- a Studio Next reset, a
// redeploy under the same address, a deep reorg -- the cache
// describes a chain that no longer exists, and diffing against
// it is actively harmful: reused deal ids look like updates to
// unrelated deals, and stored activity rows shadow the new
// chain's entries behind INSERT OR IGNORE. The only sound
// response is the identity-change treatment: drop the cache,
// cancel queued notifications, and rebuild from a baseline.
//
// The activity check is exact (any regression of the head below
// already-covered seqs, or below the previously recorded head
// while a backfill is still catching up). The deal_count check
// requires a large drop -- at least CHAIN_RESET_DEAL_DROP_MIN
// deals and at least half the cached count -- because a small
// disappearance is the ghost-deal path's job (a removed demo
// deal), not evidence the whole chain was replaced.
const CHAIN_RESET_DEAL_DROP_MIN = 5;

function detectChainReset({
  activityTotal,
  activityTotalAuthoritative = true,
  activityCursor,
  previousActivityTotal,
  cachedDealCount,
  snapshotDealCount,
}) {
  const reasons = [];
  // Only an authoritative count can regress. An inferred
  // total (newest seq a legacy page happened to show) sits
  // below the real head whenever the newest entries are
  // unreadable, and treating that page artifact as a reset
  // would wipe a healthy cache.
  if (activityTotalAuthoritative === false) activityTotal = null;
  if (activityTotal !== null && activityTotal !== undefined
      && activityTotal < activityCursor + 1) {
    reasons.push(
      `activity_total regressed to ${activityTotal}, below the ` +
        `covered cursor ${activityCursor}`,
    );
  } else if (activityTotal !== null && activityTotal !== undefined
      && previousActivityTotal !== null && previousActivityTotal !== undefined
      && activityTotal < previousActivityTotal) {
    reasons.push(
      `activity_total regressed ${previousActivityTotal} -> ${activityTotal}`,
    );
  }
  const drop = cachedDealCount - snapshotDealCount;
  if (drop >= CHAIN_RESET_DEAL_DROP_MIN
      && snapshotDealCount * 2 <= cachedDealCount) {
    reasons.push(
      `deal_count collapsed ${cachedDealCount} -> ${snapshotDealCount}`,
    );
  }
  return reasons.length > 0 ? reasons.join('; ') : null;
}

// Poller failure backoff. A failing poll (RPC down, rate
// limited) must not hammer the endpoint at the normal interval
// forever: the delay doubles per consecutive failure, jittered
// to [cap/2, cap] so a fleet of pollers does not retry in
// lockstep, and capped at five minutes. The delay never drops
// below the configured interval, so an operator who configured
// a longer interval keeps it even while failing. A successful
// poll resets the failure count and with it the delay.
const POLL_BACKOFF_MAX_MS = 5 * 60 * 1000;

function pollBackoffDelayMs(consecutiveFailures, pollIntervalMs, random = Math.random) {
  const interval = pollIntervalMs > 0 ? pollIntervalMs : 15000;
  if (!consecutiveFailures || consecutiveFailures < 1) return interval;
  const cap = Math.min(
    Math.max(interval, POLL_BACKOFF_MAX_MS),
    interval * 2 ** consecutiveFailures,
  );
  const roll = Math.min(1, Math.max(0, random()));
  const jittered = Math.floor(cap * (0.5 + roll * 0.5));
  return Math.max(interval, Math.min(cap, jittered));
}

// Polls the data source (contract views or mock data), writes the
// snapshot into SQLite, diffs it against the previous cache and
// raises webhook events for what changed:
//
//   deal.created        a deal id that was not in the cache before
//   deal.state_changed  state moved (LISTED -> OPEN -> DELIVERED ...)
//   deal.updated        payload changed without a state move
//                       (cancel requested, delivery note, ...)
//   activity            a new on-chain activity entry
//
// The first sync after an empty cache is a baseline: existing deals
// are stored without events, unless EMIT_ON_FIRST_SYNC=1.
class Indexer {
  constructor({
    source, store, dispatcher, config, logger = console, randomImpl,
  }) {
    this.source = source;
    this.store = store;
    this.dispatcher = dispatcher;
    this.config = config;
    this.logger = logger;
    // Injectable for tests; production uses Math.random.
    this.randomImpl = randomImpl || Math.random;
    this.timer = null;
    this.polling = false;
    this.pollGeneration = 0;
    this.nextPollDelayMs = null;
    this.inflight = null;
    // Seed freshness from the previous process so health is
    // honest between startup and the first completed poll.
    const metaInt = (key) => {
      try {
        const value = store.getMeta(key);
        return value === null || value === '' ? null : Number(value);
      } catch {
        return null;
      }
    };
    this.lastPollAt = metaInt('last_poll_at');
    this.lastSuccessAt = metaInt('last_success_at');
    try {
      // Rows written before error sanitising existed can still
      // carry a raw RPC URL; never serve one back.
      const storedError = store.getMeta('last_error');
      this.lastError = storedError ? sanitizeErrorMessage(storedError) : null;
    } catch {
      this.lastError = null;
    }
    this.lastChainResetAt = metaInt('last_chain_reset_at');
    try {
      this.lastChainResetReason = store.getMeta('last_chain_reset_reason') || null;
    } catch {
      this.lastChainResetReason = null;
    }
    this.consecutiveFailures = 0;
    this.lastSyncDurationMs = null;
    // Seed the skipped counts from the last sync before the
    // restart, like the freshness fields above: health that
    // reports zero poison records until the first poll lands
    // contradicts the degraded state the previous process
    // left recorded in meta.
    const skippedInt = (key) => {
      const value = metaInt(key);
      return value !== null && value > 0 ? value : 0;
    };
    this.lastSkipped = {
      deals: skippedInt('last_skipped_deals'),
      activity: skippedInt('last_skipped_activity'),
    };
    this.lastDroppedDeliveries = 0;
    this.lastResult = null;
  }

  // Concurrent callers share the in-flight sync instead of getting
  // a stale (or null) previous result back.
  syncOnce() {
    if (this.inflight) return this.inflight;
    this.inflight = this._sync().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  async whenIdle() {
    if (this.inflight) await this.inflight.catch(() => {});
  }

  // The cache is only valid for one data identity: source kind,
  // chain and contract together.
  identity() {
    const contract = String(this.config.contractAddress || '').toLowerCase();
    return `${this.source.kind}:${this.config.chainId}:${contract}`;
  }

  // Compare the recorded cache identity with the configured
  // one. `trusted` says the cached cursor/deal ids may be used
  // for the next fetch; `mismatch` says cached state (and the
  // queued notifications describing it) belongs to another
  // identity and must be discarded. A database with no recorded
  // identity and no cached chain state is neither: there is
  // nothing to trust and nothing to cancel, so queued rows
  // written before the first sync (a test ping) survive.
  // Cache written before identities were recorded is judged by
  // its legacy provenance (last_source / contract_address).
  cacheIdentityState() {
    const identity = this.identity();
    const cachedIdentity = this.store.getMeta('cache_identity');
    if (cachedIdentity) {
      const matches = cachedIdentity === identity;
      return { identity, cachedIdentity, trusted: matches, mismatch: !matches };
    }
    const hasCache = this.store.dealCount() > 0 || Boolean(this.store.getStats());
    if (!hasCache) {
      return { identity, cachedIdentity, trusted: false, mismatch: false };
    }
    const contract = String(this.config.contractAddress || '').toLowerCase();
    const legacySource = this.store.getMeta('last_source');
    const legacyContract = this.store.getMeta('contract_address');
    const matches = legacySource === this.source.kind
      && (!contract || legacyContract === contract);
    return { identity, cachedIdentity, trusted: matches, mismatch: !matches };
  }

  // Startup ordering: pending deliveries describe the cache
  // identity they were queued under. If that identity no
  // longer matches the configured source, they must be
  // cancelled BEFORE dispatcher.recover() re-queues (and
  // immediately sends) them -- the first sync's cache clear
  // comes too late for a receiver that already got the stale
  // notification. The cache itself is left in place here: it
  // is cleared by the first successful sync, so a failed first
  // poll still serves the old data with the error in health.
  // Returns how many pending deliveries were cancelled.
  cancelPendingOnIdentityMismatch() {
    const { identity, cachedIdentity, mismatch } = this.cacheIdentityState();
    if (!mismatch) return 0;
    this.logger.warn(
      `[indexer] cached data identity ${cachedIdentity || '(legacy provenance)'} ` +
        `does not match configured identity ${identity}; cancelling pending ` +
        'deliveries before recovery',
    );
    return this._cancelAllDeliveries('cancelled: data source identity changed');
  }

  _cancelAllDeliveries(reason) {
    if (typeof this.dispatcher.cancelAll === 'function') {
      return this.dispatcher.cancelAll(reason);
    }
    // Dispatcher without an in-memory queue to stop (test
    // stubs, dispatch-only adapters): cancelling the rows is
    // the whole job.
    try {
      return this.store.cancelPendingDeliveries(reason);
    } catch {
      return 0;
    }
  }

  // Delivery ids the dispatcher currently holds in memory
  // (queued, waiting out a backoff, in flight). Captured
  // immediately before a cache-clearing apply transaction so
  // exactly those -- the notifications describing the old
  // cache -- can be cancelled in memory after the commit,
  // while deliveries the transaction itself enqueues (the new
  // baseline's events) are not in the set and keep flowing.
  _heldDeliveryIds() {
    const ids = new Set();
    const dispatcher = this.dispatcher || {};
    if (Array.isArray(dispatcher.queue)) {
      for (const id of dispatcher.queue) ids.add(id);
    }
    if (dispatcher.delayed instanceof Map) {
      for (const id of dispatcher.delayed.keys()) ids.add(id);
    }
    if (dispatcher.active instanceof Map) {
      for (const id of dispatcher.active.keys()) ids.add(id);
    }
    return [...ids];
  }

  // In-memory half of a cache clear, run only after the apply
  // transaction commits: the rows are already settled failed
  // by clearChainCache inside that transaction, so this just
  // drops queued ids, backoff timers and in-flight attempts
  // for the pre-clear set. Cancelling before the commit would
  // lose those notifications if the apply then rolled back
  // and the old cache kept serving.
  _cancelHeldDeliveries(ids) {
    if (!ids || ids.length === 0) return;
    if (typeof this.dispatcher.cancelInMemory !== 'function') return;
    try {
      this.dispatcher.cancelInMemory(ids);
    } catch (error) {
      this.logger.error(
        '[indexer] cancelling held deliveries after cache clear failed: ' +
          sanitizeErrorMessage(error),
      );
    }
  }

  async _sync() {
    const startedAt = Math.floor(Date.now() / 1000);
    const startedMs = performance.now();
    try {
      // The cache is only valid for one data identity: source kind,
      // chain and contract together. Pointing the same database at
      // mock data after chain data (or another chain/contract)
      // must start clean rather than diffing across identities and
      // serving ghost deals. Webhook subscriptions survive; queued
      // deliveries for the old identity are cancelled by the clear.
      // Identity is resolved before the fetch so the activity
      // backfill cursor is only trusted for the identity it was
      // recorded under; the clear itself still waits for a
      // successful fetch, so a failed poll keeps the old cache.
      const contract = String(this.config.contractAddress || '').toLowerCase();
      const { identity, cachedIdentity, trusted, mismatch } =
        this.cacheIdentityState();
      const activityCursor = trusted ? this.store.activityCursor() : -1;
      const knownDealIds = trusted ? this.store.dealIds() : [];
      const cachedDealCount = trusted ? this.store.dealCount() : 0;
      const previousActivityTotalRaw = trusted
        ? this.store.getMeta('activity_chain_count')
        : null;
      const previousActivityTotal = previousActivityTotalRaw === null
        || previousActivityTotalRaw === ''
        ? null
        : Number(previousActivityTotalRaw);
      let snapshot = await this.source.fetchSnapshot({ activityCursor });
      let { deals, activity, stats, skipped } = validateSnapshot(snapshot, {
        knownDealIds,
      });

      // Chain reset / reorg under the same identity: the head
      // regressed below what the cache already covers, or the
      // deal count collapsed. The snapshot just fetched was
      // windowed by the old cursor, so it cannot rebuild the
      // new chain's early activity; refetch from scratch first
      // (a failed refetch fails the poll and keeps the old
      // cache, exactly like a failed fetch), then clear and
      // let the baseline path rebuild in this same round.
      let chainResetReason = null;
      let cancelledDeliveries = 0;
      // Set when this round must discard the cache (chain
      // reset or identity mismatch). The clear itself runs
      // inside the apply transaction below, not before it: a
      // failed apply then rolls the clear back with everything
      // else and the old cache (and its queued notifications)
      // keep serving until a round actually lands.
      let clearReason = null;
      if (trusted) {
        const activityTotal = snapshot.activity_total === null
          || snapshot.activity_total === undefined
          ? null
          : strictInt(snapshot.activity_total);
        chainResetReason = detectChainReset({
          activityTotal,
          activityTotalAuthoritative:
            snapshot.activity_total_authoritative !== false,
          activityCursor,
          previousActivityTotal: Number.isInteger(previousActivityTotal)
            ? previousActivityTotal
            : null,
          cachedDealCount,
          snapshotDealCount: Array.isArray(snapshot.deals)
            ? snapshot.deals.length
            : deals.length,
        });
      }
      if (chainResetReason) {
        snapshot = await this.source.fetchSnapshot({ activityCursor: -1 });
        ({ deals, activity, stats, skipped } = validateSnapshot(snapshot, {
          knownDealIds: [],
        }));
        this.logger.error(
          '[indexer] ============================================================\n' +
            `[indexer] CHAIN RESET / REORG DETECTED: ${chainResetReason}\n` +
            '[indexer] The cached deals/activity describe a chain state that ' +
            'no longer exists. Clearing the cache, cancelling queued ' +
            'deliveries and rebuilding from a fresh baseline.\n' +
            '[indexer] ============================================================',
        );
        clearReason = 'cancelled: chain reset detected';
        this.lastChainResetAt = startedAt;
        this.lastChainResetReason = chainResetReason;
      } else if (mismatch) {
        this.logger.warn(
          cachedIdentity
            ? `[indexer] data identity changed ${cachedIdentity} -> ${identity}; clearing cache`
            : '[indexer] cached data has no matching provenance; clearing cache',
        );
        clearReason = 'cancelled: data source identity changed';
      }

      // Baseline only the very first successful sync on an empty
      // cache. Keying this off "cache currently empty" would also
      // swallow the first real deal on a fresh contract (cache
      // still empty when it appears), so remember it in meta.
      // A clearing round is a first sync by construction: the
      // clear inside the transaction deletes baseline_done and
      // every cached deal before the snapshot applies.
      const firstSync = clearReason !== null
        || this.store.getMeta('baseline_done') === null;
      const baseline = firstSync
        && (clearReason !== null || this.store.dealCount() === 0)
        && !this.config.emitOnFirstSync;
      const events = [];
      let freshActivity = [];
      let removedDeals = [];
      let queuedDeliveries = 0;
      let droppedDeliveries = 0;
      let activityStatus = null;
      const useOutbox = typeof this.dispatcher.enqueue === 'function';

      const heldDeliveryIds = clearReason ? this._heldDeliveryIds() : [];
      // Freshness is judged from when the snapshot landed, not
      // when the poll started: a sweep that takes minutes
      // (many pages, RPC retries) would otherwise report
      // itself stale the moment it succeeds, and Age /
      // X-Snapshot-At would date the data to before it was
      // read. The apply below is local and fast, so this is
      // the snapshot's completion second.
      const completedAt = Math.floor(Date.now() / 1000);
      this.store.transaction(() => {
        if (clearReason) {
          // Cache clear and snapshot apply commit or roll back
          // together; queued notifications for the old cache
          // are settled failed here, in the same transaction.
          cancelledDeliveries = this.store.clearChainCache(clearReason);
        }
        for (const deal of deals) {
          const { created, changed, previous } = this.store.upsertDeal(deal, startedAt);
          if (!changed || baseline) continue;
          if (created) {
            events.push(['deal.created', { deal, previous_state: null, state: deal.state }]);
          } else if (previous && previous.state !== deal.state) {
            events.push([
              'deal.state_changed',
              { deal, previous_state: previous.state, state: deal.state },
            ]);
          } else {
            events.push([
              'deal.updated',
              { deal, previous_state: previous ? previous.state : null, state: deal.state },
            ]);
          }
        }

        // The floor is the oldest seq the source can serve
        // (legacy deployments only expose the newest page). It
        // is recorded when coverage starts and only ever moves
        // down: a later, higher floor must not jump over a real
        // hole and erase it, while a lower floor (the paginated
        // view appearing after a redeploy) reopens the history
        // below it for backfill, suppressed as baseline history
        // rather than emitted as news.
        let baselineUntil = Number(this.store.getMeta('activity_baseline_until') ?? -1);
        if (snapshot.activity_floor !== null && snapshot.activity_floor !== undefined) {
          const storedFloor = this.store.getMeta('activity_floor');
          if (storedFloor === null) {
            this.store.setMeta('activity_floor', snapshot.activity_floor);
          } else if (snapshot.activity_floor < Number(storedFloor)) {
            baselineUntil = Math.max(baselineUntil, Number(storedFloor) - 1);
            this.store.setMeta('activity_baseline_until', baselineUntil);
            this.store.setMeta('activity_floor', snapshot.activity_floor);
          }
        }
        freshActivity = this.store.insertActivity(activity);
        this.store.recordSkippedActivity(
          skipped.activity.filter((entry) => entry.tombstone !== false),
          startedAt,
        );
        if (snapshot.activity_total !== null
            && snapshot.activity_total !== undefined
            && snapshot.activity_total_authoritative !== false) {
          // Only the authoritative head is recorded: it is
          // the baseline a later authoritative count is
          // compared against for reset detection, and an
          // inferred lower bound stored here would either
          // mask a real regression or, read back against a
          // still-lower inference, fabricate one.
          this.store.setMeta('activity_chain_count', snapshot.activity_total);
        }

        // Ghost deals: cached ids a complete snapshot no longer
        // contains (chain reset, removed demo deal). Deleted with
        // their activity so lists, stats and seller reputation
        // never report deals the source does not have. Poison
        // deals are still on-chain, so their cached copy (if
        // any) is kept rather than deleted as a ghost. This runs
        // after the activity insert so entries that arrived for
        // a ghost deal are tombstoned and removed with it.
        const keepIds = deals.map((deal) => deal.deal_id);
        let unidentified = false;
        for (const entry of skipped.deals) {
          if (entry.deal_id !== null) keepIds.push(entry.deal_id);
          else unidentified = true;
        }
        // A bad-deal_id record cannot be matched to the cached
        // copy it belongs to, so no cached deal can be proven a
        // ghost this round: deleting the unmatched ones would
        // drop a live deal (and tombstone its activity) for a
        // record that is still on-chain. Ghost cleanup resumes
        // on the first round where every record is identifiable.
        removedDeals = unidentified
          ? []
          : this.store.deleteDealsNotIn(keepIds);

        // Baseline suppression spans the whole initial backfill,
        // which can take several polls on a long history: entries
        // up to the head seen on the first sync are history, not
        // news, whenever they land.
        if (baseline && snapshot.activity_total) {
          baselineUntil = Math.max(baselineUntil, snapshot.activity_total - 1);
          this.store.setMeta('activity_baseline_until', baselineUntil);
        }
        if (!baseline || baselineUntil >= 0) {
          for (const entry of freshActivity) {
            if (entry.seq <= baselineUntil) continue;
            if (entry.deal_id < 0) {
              // Deal-less entry (payment_withdrawn, a saved-
              // seller bookmark): still an activity event;
              // address-filtered subscriptions match on the
              // named parties (webhooks.js).
              events.push(['activity', { activity: entry, deal: null }]);
              continue;
            }
            const deal = this.store.getDeal(entry.deal_id);
            if (!deal) continue; // ghost deal removed above
            events.push(['activity', { activity: entry, deal }]);
          }
        }
        activityStatus = this.store.activityStatus();
        if (baselineUntil >= 0 && activityStatus.cursor >= baselineUntil) {
          this.store.setMeta('activity_baseline_until', -1);
        }
        this.store.setMeta('last_skipped_deals', skipped.deals.length);
        this.store.setMeta('last_skipped_activity', skipped.activity.length);

        this.store.saveStats(stats, completedAt);
        this.store.setMeta('last_poll_at', completedAt);
        this.store.setMeta('last_success_at', completedAt);
        this.store.setMeta('last_source', this.source.kind);
        this.store.setMeta('cache_identity', identity);
        this.store.setMeta('last_error', '');
        this.store.setMeta('baseline_done', '1');
        if (contract) this.store.setMeta('contract_address', contract);
        if (chainResetReason) {
          // Written after the clear inside this transaction, so
          // health can report the last reset across restarts,
          // not just in this process.
          this.store.setMeta('last_chain_reset_at', startedAt);
          this.store.setMeta('last_chain_reset_reason', chainResetReason);
        }

        // Outbox: delivery rows land in the same transaction as
        // the snapshot diff, so a crash after commit cannot lose
        // a notification and a rollback cannot send one. Sending
        // starts only after commit (kick below).
        if (useOutbox && events.length > 0) {
          if (typeof this.dispatcher.enqueueMany === 'function') {
            // One subscription lookup (and one pending-count
            // read) for the whole round, however many events it
            // carries; the dispatcher applies the pending cap
            // as backpressure and reports what it dropped.
            const outcome = this.dispatcher.enqueueMany(events, { kick: false });
            queuedDeliveries += outcome.records.length;
            droppedDeliveries += outcome.dropped;
          } else {
            for (const [event, data] of events) {
              queuedDeliveries += this.dispatcher.enqueue(event, data, { kick: false }).length;
            }
          }
        }
      });
      // Committed: now stop the pre-clear deliveries in memory
      // (queued ids, backoff timers, in-flight attempts). New
      // deliveries enqueued by the transaction are untouched.
      if (clearReason) this._cancelHeldDeliveries(heldDeliveryIds);
      this.lastPollAt = completedAt;
      this.lastSuccessAt = completedAt;
      this.lastSyncDurationMs = Math.round(performance.now() - startedMs);
      this.lastError = null;
      this.consecutiveFailures = 0;
      this.lastSkipped = {
        deals: skipped.deals.length,
        activity: skipped.activity.length,
      };
      this.lastDroppedDeliveries = droppedDeliveries;
      if (droppedDeliveries > 0) {
        this.logger.warn(
          `[indexer] webhook pending limit reached; ` +
            `${droppedDeliveries} deliver(ies) dropped this round`,
        );
      }
      if (skipped.deals.length > 0 || skipped.activity.length > 0) {
        this.logger.warn(
          `[indexer] skipped poison records: ${skipped.deals.length} deal(s), ` +
            `${skipped.activity.length} activity entr(ies)`,
        );
      }
      this.lastResult = {
        ok: true,
        source: this.source.kind,
        deals: deals.length,
        new_activity: freshActivity.length,
        removed_deals: removedDeals.length,
        events: events.length,
        queued_deliveries: queuedDeliveries,
        dropped_deliveries: droppedDeliveries,
        skipped_deals: skipped.deals.length,
        skipped_activity: skipped.activity.length,
        activity_cursor: activityStatus ? activityStatus.cursor : null,
        activity_gap: activityStatus ? activityStatus.gap : false,
        baseline,
        chain_reset: Boolean(chainResetReason),
        chain_reset_reason: chainResetReason,
        cancelled_deliveries: cancelledDeliveries,
        at: completedAt,
        duration_ms: this.lastSyncDurationMs,
      };

      // Send after the cache is committed, so a receiver that
      // immediately queries the API sees the new state. Delivery
      // failures are isolated inside the dispatcher and never
      // mark the (committed) sync failed.
      if (useOutbox) {
        try {
          this.dispatcher.kick();
        } catch (error) {
          this.logger.error(`[indexer] webhook kick failed: ${sanitizeErrorMessage(error)}`);
        }
      } else {
        for (const [event, data] of events) {
          try {
            const result = this.dispatcher.dispatch(event, data);
            if (result && typeof result.catch === 'function') {
              result.catch((error) =>
                this.logger.error(`[indexer] webhook dispatch failed: ${sanitizeErrorMessage(error)}`),
              );
            }
          } catch (error) {
            this.logger.error(`[indexer] webhook dispatch failed: ${sanitizeErrorMessage(error)}`);
          }
        }
      }
      return this.lastResult;
    } catch (error) {
      // Redacted and capped before it is stored, served from
      // health, or logged: RPC failures embed the endpoint URL,
      // whose path/query can carry the provider key.
      this.lastError = sanitizeErrorMessage(error);
      const failedAt = Math.floor(Date.now() / 1000);
      this.lastSyncDurationMs = Math.round(performance.now() - startedMs);
      try {
        this.store.setMeta('last_error', this.lastError);
        this.store.setMeta('last_poll_at', failedAt);
      } catch {
        // Store already closed (shutdown racing a poll); the error
        // is still reported through status()/lastResult.
      }
      this.lastPollAt = failedAt;
      this.consecutiveFailures += 1;
      this.lastResult = {
        ok: false,
        source: this.source.kind,
        error: this.lastError,
        at: failedAt,
        duration_ms: this.lastSyncDurationMs,
      };
      this.logger.error(`[indexer] sync failed: ${this.lastError}`);
      return this.lastResult;
    }
  }

  // Delay before the next scheduled poll, from the current
  // failure streak: the plain interval after a success,
  // exponential backoff with jitter (capped at five minutes)
  // while polls keep failing.
  pollDelayMs() {
    return pollBackoffDelayMs(
      this.consecutiveFailures,
      this.config.pollIntervalMs,
      this.randomImpl,
    );
  }

  start(immediate = true) {
    if (this.polling) return;
    this.polling = true;
    const generation = ++this.pollGeneration;
    const schedule = (delay) => {
      if (!this.polling || generation !== this.pollGeneration) return;
      this.nextPollDelayMs = delay;
      this.timer = setTimeout(tick, delay);
      if (this.timer.unref) this.timer.unref();
    };
    const tick = async () => {
      this.timer = null;
      this.nextPollDelayMs = null;
      try {
        await this.syncOnce();
      } catch (error) {
        // _sync records its own failures; reaching here is a
        // bug, isolated so the poll loop survives it.
        this.logger.error(
          `[indexer] unexpected error: ${sanitizeErrorMessage(error)}`,
        );
      } finally {
        // Schedule from completion, not from a fixed interval:
        // a slow poll never overlaps the next one, and the
        // failure streak the poll just updated decides the
        // backoff. A stop() (or a stop/start pair) during the
        // poll invalidates this generation, so a stale tick
        // cannot resurrect a second timer chain.
        schedule(this.pollDelayMs());
      }
    };
    if (immediate) {
      tick();
    } else {
      // First poll already ran (startup sync): wait one delay,
      // which is a backoff delay when that sync failed.
      schedule(this.pollDelayMs());
    }
  }

  stop() {
    this.polling = false;
    this.pollGeneration += 1;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.nextPollDelayMs = null;
  }

  status() {
    let activity = null;
    try {
      activity = this.store.activityStatus();
    } catch {
      // Store closed during shutdown; health still answers.
    }
    return {
      source: this.source.kind,
      last_poll_at: this.lastPollAt,
      last_success_at: this.lastSuccessAt,
      // Sanitised at capture; sanitise again so a legacy stored
      // value can never reach health raw.
      last_error: this.lastError ? sanitizeErrorMessage(this.lastError) : null,
      consecutive_failures: this.consecutiveFailures,
      last_sync_duration_ms: this.lastSyncDurationMs ?? null,
      poll_interval_ms: this.config.pollIntervalMs,
      next_poll_delay_ms: this.nextPollDelayMs,
      last_chain_reset_at: this.lastChainResetAt ?? null,
      last_chain_reset_reason: this.lastChainResetReason ?? null,
      skipped: { ...this.lastSkipped },
      dropped_deliveries: this.lastDroppedDeliveries ?? 0,
      activity,
    };
  }
}

module.exports = {
  Indexer,
  validateSnapshot,
  detectChainReset,
  pollBackoffDelayMs,
  POLL_BACKOFF_MAX_MS,
  CHAIN_RESET_DEAL_DROP_MIN,
};
