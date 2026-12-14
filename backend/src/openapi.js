'use strict';

// Machine-readable contract for the REST API, served at
// GET /api/openapi.json. The prose reference (docs/api.md and
// backend/README.md) explains behaviour; this document is the
// shape a client generator or an agent tool-loader consumes, so
// it must not drift from the router: enums that the server
// validates against are imported from the same modules the
// server imports, and the test suite compares every path and
// method below against the router's own Allow answers.
//
// The document describes this instance (contract, chain, data
// source) but carries no credentials and no cached data, so it
// is public like the service-info route; webhook management
// stays behind the API key exactly as the operations declare.

const { DEAL_STATES, ACTIVITY_ACTIONS } = require('./normalize');
const { KNOWN_EVENTS, DEFAULT_EVENTS } = require('./webhooks');
const { REMINDER_KINDS } = require('./reminders');

// Mirrors DEAL_SORTS / DELIVERY_STATUSES in server.js, which
// validate the sort and status query parameters.
const DEAL_SORTS = ['newest', 'oldest', 'amount_desc', 'amount_asc', 'ending_soon'];
const DELIVERY_STATUSES = ['pending', 'delivering', 'delivered', 'failed'];
const ACTIONABLE_KINDS = [
  'listing_expired',
  'seller_accept_expired',
  'pause_expired',
  'delivery_timeout_refund',
  'review_timeout_release',
  'judge_available',
  'judge_first_attempt',
  'judge_fallback',
];
const READINESS_REASONS = [
  'starting',
  'shutting_down',
  'never_synced',
  'last_poll_failed',
  'stale',
  'activity_gap',
  'poison_records_skipped',
  'store_unavailable',
];

const ref = (name) => ({ $ref: `#/components/schemas/${name}` });
const paramRef = (name) => ({ $ref: `#/components/parameters/${name}` });
const responseRef = (name) => ({ $ref: `#/components/responses/${name}` });

const integer = (extra = {}) => ({ type: 'integer', ...extra });
const nonNegative = (extra = {}) => integer({ minimum: 0, ...extra });
const string = (extra = {}) => ({ type: 'string', ...extra });
const boolean = () => ({ type: 'boolean' });
const nullable = (schema) => ({ ...schema, type: [schema.type, 'null'] });

function jsonResponse(description, schema, headers) {
  const response = {
    description,
    content: { 'application/json': { schema } },
  };
  if (headers) response.headers = headers;
  return response;
}

// Errors every operation can produce. Chain-data reads add the
// 503 not_indexed answer, webhook management adds 401, and
// mutations add the body-shape answers (409/413/415) where the
// route can actually produce them.
function errorResponses({
  notIndexed = false, auth = false, body = false, precondition = false,
} = {}) {
  const responses = {
    400: responseRef('BadRequest'),
    405: responseRef('MethodNotAllowed'),
    406: responseRef('NotAcceptable'),
    421: responseRef('MisdirectedRequest'),
    429: responseRef('RateLimited'),
    500: responseRef('InternalError'),
  };
  if (auth) responses[401] = responseRef('Unauthorized');
  if (body) {
    responses[409] = responseRef('Conflict');
    responses[413] = responseRef('PayloadTooLarge');
    responses[415] = responseRef('UnsupportedMediaType');
  }
  if (precondition) responses[412] = responseRef('PreconditionFailed');
  if (notIndexed) responses[503] = responseRef('NotIndexed');
  return responses;
}

// List envelope shared by every paginated route: the items key
// varies, the paging fields do not. next_cursor is null exactly
// when has_more is false (the actionable list is offset-only and
// always reports null).
function pageSchema(itemsKey, itemSchema, extraProperties = {}) {
  return {
    type: 'object',
    required: [itemsKey, 'total', 'limit', 'offset', 'has_more', 'next_cursor'],
    properties: {
      ...extraProperties,
      [itemsKey]: { type: 'array', items: itemSchema },
      total: nonNegative(),
      limit: integer({ minimum: 1 }),
      offset: nonNegative(),
      has_more: boolean(),
      next_cursor: nullable(string()),
    },
  };
}

function queryParam(name, schema, description) {
  return { name, in: 'query', required: false, description, schema };
}

function pathParam(name, schema, description) {
  return { name, in: 'path', required: true, description, schema };
}

const discoveryParams = () => [
  queryParam('q', string(),
    'Whitespace-separated words (at most 200 characters once '
    + 'trimmed); every distinct word (at most 16, '
    + 'repeats deduplicated) must match in the deal/milestone '
    + 'title or criteria or a file-commitment name, folding case '
    + 'and Unicode canonical form.'),
  queryParam('tag', string({
    pattern: '^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,22}[a-z0-9]$',
  }), 'Exact category tag (interface 17): only deals the '
    + 'buyer classified with this label.'),
  queryParam('min_amount_wei', string({ pattern: '^\\d+$' }),
    'Inclusive lower bound on the deal amount, in wei; '
    + 'leading zeros name the same bound (at most 78 '
    + 'significant digits).'),
  queryParam('max_amount_wei', string({ pattern: '^\\d+$' }),
    'Inclusive upper bound on the deal amount, in wei; '
    + 'leading zeros name the same bound (at most 78 '
    + 'significant digits).'),
  queryParam('deadline_before', nonNegative(),
    'Unix seconds; the listing or delivery deadline is set and at or before it.'),
  queryParam('sort', string({ enum: DEAL_SORTS, default: 'newest' }),
    'Ordering; amount sorts are numeric wei order, ending_soon puts '
    + 'deals with no deadline last.'),
];

const paginationParams = (limitRef = 'Limit') => [
  paramRef(limitRef),
  paramRef('Offset'),
  paramRef('Cursor'),
];

const addressPathParam = () => pathParam(
  'address',
  ref('Address'),
  '0x-prefixed 40-hex-character address; the zero address is a 400.',
);

const webhookIdParam = () => pathParam(
  'id', string(), 'Subscription id returned at registration.',
);

// Webhook management requires the key only when the operator
// configured one (required for any non-loopback bind), so the
// operations declare the scheme as one alternative next to
// anonymous access instead of claiming it always applies.
const webhookSecurity = [{ ApiKeyAuth: [] }, { BearerAuth: [] }, {}];

const linkHeader = {
  Link: {
    description: 'GitHub-style paging links with the request '
      + 'filters carried over: rel="next" while another page '
      + 'follows (cursor where the list supports it, offset '
      + 'on the offset-only lists -- omitted at the offset cap, where '
      + 'the next page would name an offset this service '
      + 'refuses), rel="prev" on offset pages past the '
      + 'first, rel="first" whenever this page is not the '
      + 'first. No rel="last": a keyset cursor cannot name it.',
    schema: string(),
  },
};

// Freshness of the indexed snapshot behind every chain-data
// answer (stats, actionable, deals, open, one deal, user
// deals, sellers, buyers, activity -- a deal 404 included).
// Headers rather than body fields, so the age can move every
// second without churning the ETag a 304 revalidation keys
// on; a 304 carries the current values too.
const freshnessHeaders = {
  Age: {
    description: 'Seconds since the indexed snapshot behind '
      + 'this answer was taken.',
    schema: nonNegative(),
  },
  'X-Snapshot-At': {
    description: 'Unix epoch second the indexed snapshot '
      + 'behind this answer was taken (the stats '
      + 'updated_at).',
    schema: nonNegative(),
  },
  Warning: {
    description: 'Present as `110 - "Response is stale"` '
      + 'when the snapshot age passes the readiness '
      + 'freshness budget (see /health freshness); absent '
      + 'while the snapshot is within budget.',
    schema: string(),
  },
};

const etagHeader = {
  ETag: {
    description: 'Validator of the subscription as a GET would '
      + 'now issue it (the one-time creation secret is not part '
      + 'of that representation): usable directly as If-Match '
      + 'or If-None-Match on the next write, no re-read needed.',
    schema: string(),
  },
};

const locationHeader = (description) => ({
  Location: { description, schema: string() },
});

const idempotencyHeader = {
  'Idempotent-Replay': {
    description: 'Present as `true` when this response replays the stored '
      + 'answer to an earlier request with the same Idempotency-Key.',
    schema: string({ enum: ['true'] }),
  },
};

function buildOpenApiDocument({ version, contract, chainId, source }) {
  const document = {
    openapi: '3.1.0',
    info: {
      title: 'Agent Escrow Backend API',
      version,
      description:
        'Cached index of the Agent Escrow contract on GenLayer Studio '
        + 'Next: deal reads, deadline actions, activity, and webhook '
        + 'subscriptions. The backend never custodies funds; acting on '
        + 'a deal means calling the contract from your own wallet.\n\n'
        + 'Conventions: wei amounts are decimal strings; timestamps '
        + 'are Unix epoch seconds; query parameters are whitelisted '
        + 'per route (unknown, repeated or empty-valued parameters '
        + 'are a 400, the price-guidance tag excepted: empty is '
        + 'the whole board); every GET route also answers HEAD with the '
        + 'same headers and no body, and OPTIONS answers 204 with an '
        + 'Allow header on known routes. Successful GET/HEAD '
        + 'responses carry a strong ETag with '
        + '`Cache-Control: private, no-cache`, answer 304 to a '
        + 'matching If-None-Match, and answer 412 to an If-Match '
        + 'that no longer matches (evaluated first, strong '
        + 'comparison; a malformed precondition header is a 400). '
        + 'Every response carries '
        + 'x-request-id and x-ratelimit-limit/-remaining/-reset. '
        + 'Mutating routes (POST, PATCH and DELETE on webhook '
        + 'subscriptions) honour an Idempotency-Key header: a '
        + 'repeat of the same write (judged in the normalised '
        + 'form registration stores, so an equivalent spelling '
        + 'counts) replays the stored response, the same '
        + 'key with a different write is a 409, keys expire '
        + 'after 24 hours, and the header sent twice is a '
        + '400 naming it. Subscription writes (PATCH, DELETE, '
        + 'test ping and redeliver) also '
        + 'honour If-Match against the ETag a GET issued (412 on '
        + 'a stale read) and If-None-Match against it (412 when '
        + 'the current subscription still matches); creation and '
        + 'PATCH answers carry that ETag for the next write. '
        + 'Creation and the mock simulate trigger have no '
        + 'current representation to judge, so a precondition '
        + 'header there is a 400 naming it instead of a guard '
        + 'silently dropped. The date preconditions '
        + '(If-Modified-Since, If-Unmodified-Since) are a 400 '
        + 'naming the header on every route that answers: no '
        + 'Last-Modified validator is issued, so the ETag is '
        + 'the only guard. '
        + 'Chain-data answers (stats, actionable, deals, open, '
        + 'one deal, user deals, sellers, buyers, activity) '
        + 'carry Age and X-Snapshot-At headers naming the '
        + 'indexed snapshot behind them, plus Warning 110 '
        + 'once that snapshot is older than the readiness '
        + 'freshness budget, so a stale cache is never '
        + 'mistaken for live chain state. '
        + 'The operator key is accepted as x-api-key or as '
        + 'Authorization: Bearer; a configured key must meet '
        + 'the strength bar (at least 16 characters with real '
        + 'entropy) on any bind, loopback development '
        + 'included, or the service refuses to start. '
        + 'Request bodies may be coded '
        + 'with Content-Encoding: gzip, deflate or br, at '
        + 'most two codings stacked (the '
        + '64 KiB cap binds the decoded body; other codings '
        + 'and deeper stacks are a 415). '
        + 'Content negotiation follows RFC 9110 '
        + 'q-values: routes serve application/json only (406 when '
        + 'Accept refuses it; /metrics also serves text/plain), '
        + 'and successful GET responses of 1 KiB or more are '
        + 'gzip-coded when Accept-Encoding allows it, with a '
        + 'per-coding ETag and Vary: Accept, Accept-Encoding. '
        + 'Mutation responses are identity-coded only, so '
        + 'refusing the identity coding on a write is a 406 '
        + 'before the write lands. '
        + 'List pages carry Link rel="next"/"prev"/"first" '
        + 'headers, and 201/202 answers carry Location '
        + 'naming the created or queued resource. '
        + 'Request targets are judged as written: origin-form, '
        + 'absolute-form whose authority matches the Host '
        + 'header, and asterisk-form for OPTIONS only; dot '
        + 'segments, empty segments, backslashes, fragments '
        + '(wherever they sit) and empty userinfo are a 400 '
        + 'rather than an alias of a route, and an '
        + 'absolute-form target with no path routes as / '
        + 'rather than as a route named in its query. JSON '
        + 'bodies must be UTF-8 (a charset parameter naming '
        + 'anything else is a 415).',
      'x-contract': contract,
      'x-chain-id': chainId,
      'x-data-source': source,
    },
    servers: [{ url: '/', description: 'This backend instance.' }],
    tags: [
      { name: 'service', description: 'Service info, probes and metrics.' },
      { name: 'deals', description: 'Indexed deal reads.' },
      { name: 'webhooks', description: 'Webhook subscription management.' },
    ],
    paths: {
      '/': {
        get: {
          tags: ['service'],
          operationId: 'getServiceInfo',
          summary: 'Service info and endpoint list',
          responses: {
            200: jsonResponse('Service info.', ref('ServiceInfo')),
            ...errorResponses(),
          },
        },
      },
      '/api/openapi.json': {
        get: {
          tags: ['service'],
          operationId: 'getOpenApiDocument',
          summary: 'This OpenAPI 3.1 document',
          responses: {
            200: jsonResponse('The OpenAPI document.', {
              type: 'object',
              description: 'An OpenAPI 3.1 document describing this API.',
            }),
            ...errorResponses(),
          },
        },
      },
      '/health/live': {
        get: {
          tags: ['service'],
          operationId: 'getLiveness',
          summary: 'Liveness probe',
          description: '200 whenever the process answers; use it for '
            + 'restart decisions, never for routing.',
          responses: {
            200: jsonResponse('The process is live.', {
              type: 'object',
              required: ['status', 'uptime_seconds'],
              properties: {
                status: string({ enum: ['live'] }),
                uptime_seconds: nonNegative(),
              },
            }),
            ...errorResponses(),
          },
        },
      },
      '/health/ready': {
        get: {
          tags: ['service'],
          operationId: 'getReadiness',
          summary: 'Readiness probe',
          description: '200 when the cache is fresh (status ready, or '
            + 'degraded when the only reasons are an activity backfill '
            + 'gap and/or skipped poison records); 503 with status '
            + 'not_ready and machine-readable reasons otherwise.',
          responses: {
            200: jsonResponse('Ready, possibly degraded.', ref('ReadinessReport')),
            503: jsonResponse('Not ready; see reasons.', ref('ReadinessReport')),
            400: responseRef('BadRequest'),
            405: responseRef('MethodNotAllowed'),
            406: responseRef('NotAcceptable'),
            421: responseRef('MisdirectedRequest'),
            429: responseRef('RateLimited'),
            500: responseRef('InternalError'),
          },
        },
      },
      '/health': {
        get: {
          tags: ['service'],
          operationId: 'getHealth',
          summary: 'Readiness report',
          description: 'The full report behind /health/ready, with '
            + 'status ok/degraded; the status-code rule is the same.',
          responses: {
            200: jsonResponse('Ready, possibly degraded.', ref('HealthReport')),
            503: jsonResponse('Not ready; see reasons.', ref('HealthReport')),
            400: responseRef('BadRequest'),
            405: responseRef('MethodNotAllowed'),
            406: responseRef('NotAcceptable'),
            421: responseRef('MisdirectedRequest'),
            429: responseRef('RateLimited'),
            500: responseRef('InternalError'),
          },
        },
      },
      '/metrics': {
        get: {
          tags: ['service'],
          operationId: 'getMetrics',
          summary: 'Request counters and domain metrics',
          description: 'Prometheus text by default; the same numbers '
            + 'as JSON when Accept prefers application/json by '
            + 'q-value (text wins a tie; refusing both is a 406). '
            + 'A scrape '
            + 'reports every completed request before it and is itself '
            + 'counted by the next scrape. The domain block carries '
            + 'the webhook queue depth and oldest pending age, the '
            + 'cumulative delivery outcomes (persisted across '
            + 'restarts), and the sync lag; a null domain value '
            + 'omits its Prometheus series.',
          parameters: [{
            name: 'Accept',
            in: 'header',
            required: false,
            description: 'Send application/json for the JSON form; '
              + 'q-values decide when both forms are listed.',
            schema: string(),
          }],
          responses: {
            200: {
              description: 'Request counters and domain metrics.',
              content: {
                'text/plain': { schema: string() },
                'application/json': { schema: ref('Metrics') },
              },
            },
            ...errorResponses(),
          },
        },
      },
      '/api/stats': {
        get: {
          tags: ['deals'],
          operationId: 'getStats',
          summary: 'Contract totals',
          responses: {
            200: jsonResponse('Contract totals with provenance.', ref('Stats'),
              freshnessHeaders),
            ...errorResponses({ notIndexed: true }),
          },
        },
      },
      '/api/actionable': {
        get: {
          tags: ['deals'],
          operationId: 'listActionable',
          summary: 'Deadline actions settleable right now',
          description: 'Longest-overdue first. Each entry names the '
            + 'contract method to call from your own wallet; the '
            + 'backend only reads. Offset paging only: the set is a '
            + 'function of the clock, so a cursor parameter is a 400 '
            + 'and next_cursor is always null.',
          parameters: [
            queryParam('address', ref('Address'),
              'Only deals where the address is buyer or assigned seller.'),
            paramRef('Limit'),
            paramRef('Offset'),
          ],
          responses: {
            200: jsonResponse('Actionable deadline entries.',
              pageSchema('actionable', ref('ActionableEntry')),
              { ...linkHeader, ...freshnessHeaders }),
            ...errorResponses({ notIndexed: true }),
          },
        },
      },
      '/api/deals': {
        get: {
          tags: ['deals'],
          operationId: 'listDeals',
          summary: 'List deals',
          description: 'Newest first unless sort says otherwise.',
          parameters: [
            queryParam('state', string({ enum: DEAL_STATES }),
              'Deal state filter; accepted in any case.'),
            queryParam('buyer', ref('Address'), 'Buyer address filter.'),
            queryParam('seller', ref('Address'), 'Seller address filter.'),
            ...discoveryParams(),
            ...paginationParams(),
          ],
          responses: {
            200: jsonResponse('A page of deals.', pageSchema('deals', ref('Deal')),
              { ...linkHeader, ...freshnessHeaders }),
            ...errorResponses({ notIndexed: true }),
          },
        },
      },
      '/api/deals/{id}': {
        get: {
          tags: ['deals'],
          operationId: 'getDeal',
          summary: 'One deal',
          parameters: [
            pathParam('id', nonNegative(), 'Deal id.'),
          ],
          responses: {
            200: jsonResponse('The deal.', {
              type: 'object',
              required: ['deal'],
              properties: { deal: ref('Deal') },
            }, freshnessHeaders),
            404: responseRef('NotFound'),
            ...errorResponses({ notIndexed: true }),
          },
        },
      },
      '/api/deals/{id}/template': {
        get: {
          tags: ['deals'],
          operationId: 'getDealTemplate',
          summary: 'Reusable creation terms of one deal',
          description: 'The terms a repeat deal or re-posted '
            + 'listing prefills from: title, criteria, the '
            + 'milestone split at original amounts (a partial '
            + 'release shrinks the live remainder, never the '
            + 'template), delivery / review windows, and for a '
            + 'deal that started as an open listing its listing '
            + 'window and rating floor. kind names how the '
            + 'source deal started; seller / seller_assigned '
            + 'name who ended up assigned. State, evidence and '
            + 'dispute history are stripped.',
          parameters: [
            pathParam('id', nonNegative(), 'Deal id.'),
          ],
          responses: {
            200: jsonResponse('The deal template.', {
              type: 'object',
              required: ['template', 'contract', 'chain_id'],
              properties: {
                template: ref('DealTemplate'),
                contract: ref('Address'),
                chain_id: integer(),
              },
            }, freshnessHeaders),
            404: responseRef('NotFound'),
            ...errorResponses({ notIndexed: true }),
          },
        },
      },
      '/api/deals/{id}/delivery-history': {
        get: {
          tags: ['deals'],
          operationId: 'getDeliveryHistory',
          summary: 'Delivery version history of one milestone',
          description: 'Every landed submission of the '
            + 'milestone, oldest first: version, submission '
            + 'time, delivery round, resubmission and '
            + 'same-evidence flags, delivery URL origin, note, '
            + 'primary evidence hash, every pinned page origin '
            + 'and hash, and the file commitments. Replacing a '
            + 'snapshot moves what adjudication reads, never '
            + 'this record. Derived from the mirrored deal '
            + 'with the contract get_delivery_history '
            + 'semantics; against a deployment predating the '
            + 'history only the standing version is known, '
            + 'flagged complete: false with a current_only '
            + 'entry. Origins and hashes only.',
          parameters: [
            pathParam('id', nonNegative(), 'Deal id.'),
            queryParam('milestone_index', nonNegative(),
              'Milestone index; defaults to 0.'),
          ],
          responses: {
            200: jsonResponse('The delivery version history.',
              ref('DeliveryHistory'), freshnessHeaders),
            404: responseRef('NotFound'),
            ...errorResponses({ notIndexed: true }),
          },
        },
      },
      '/api/deals/{id}/audit-log': {
        get: {
          tags: ['deals'],
          operationId: 'getDealAuditLog',
          summary: 'Audit trail export of one deal, oldest first',
          description: 'Every activity entry naming the deal '
            + 'in landing order -- the chronological record '
            + 'behind the contract get_deal_activity, derived '
            + 'from the indexed log so it also serves older '
            + 'deployments. total plus first_seq / last_seq '
            + 'name the record served; complete is false '
            + 'while the indexer owes entries, skipped poison '
            + 'records, or pruned below a floor. '
            + 'format=csv downloads the same entries as a '
            + 'spreadsheet file (ISO dates, '
            + 'formula-injection-safe text cells). Deal-less '
            + 'entries belong to no trail.',
          parameters: [
            pathParam('id', nonNegative(), 'Deal id.'),
            queryParam('format', string({ enum: ['json', 'csv'] }),
              'json (default) or csv download.'),
          ],
          responses: {
            200: {
              description: 'The audit trail (JSON, or CSV when '
                + 'format=csv).',
              content: {
                'application/json': { schema: ref('AuditLog') },
                'text/csv': { schema: string() },
              },
              headers: freshnessHeaders,
            },
            404: responseRef('NotFound'),
            413: responseRef('PayloadTooLarge'),
            ...errorResponses({ notIndexed: true }),
          },
        },
      },
      '/api/deals/{id}/bids': {
        get: {
          tags: ['deals'],
          operationId: 'getDealBids',
          summary: 'Bid book of one budget-range listing',
          description: 'Every bid on the listing in placement '
            + 'order, each with its status (active, withdrawn, '
            + 'rejected, accepted, not_selected, '
            + 'listing_closed), derived '
            + 'from the mirrored deal with the contract '
            + 'get_bids semantics (interface 13; a full book '
            + 'prunes its oldest withdrawn entries to admit a '
            + 'new seller from interface 24, the buyer may '
            + 'decline the exact bid read with reject_bid '
            + 'from interface 25 -- freeing its active slot, '
            + 'the entry staying marked rejected -- and a '
            + 'full book then prunes rejected tombstones '
            + 'beside withdrawn ones, so a pruned '
            + 'tombstone simply leaves the book). total counts '
            + 'the whole book, active_count the bids still '
            + 'standing, and lowest_active_wei / '
            + 'highest_active_wei bound the standing prices '
            + '(null when none stand). A fixed-price deal '
            + 'answers an empty book with zero range fields.',
          parameters: [
            pathParam('id', nonNegative(), 'Deal id.'),
            paramRef('LimitReviews'),
            paramRef('Offset'),
          ],
          responses: {
            200: jsonResponse('The bid book.',
              ref('BidBook'), { ...linkHeader, ...freshnessHeaders }),
            404: responseRef('NotFound'),
            ...errorResponses({ notIndexed: true }),
          },
        },
      },
      '/api/deals/{id}/tags': {
        get: {
          tags: ['deals'],
          operationId: 'getDealTags',
          summary: 'Category tags of one deal',
          description: 'The buyer\'s public classification '
            + 'of the deal (set_deal_tags, interface 17): up '
            + 'to five canonical labels, sorted, derived '
            + 'from the mirrored deal with the contract '
            + 'get_deal_tags semantics. An untagged deal '
            + 'answers the empty list. The same labels ride '
            + 'in the deal payload and match exactly under '
            + 'the tag discovery filter.',
          parameters: [pathParam('id', nonNegative(), 'Deal id.')],
          responses: {
            200: jsonResponse('The deal tags.',
              ref('DealTags'), freshnessHeaders),
            404: responseRef('NotFound'),
            ...errorResponses({ notIndexed: true }),
          },
        },
      },
      '/api/price-guidance': {
        get: {
          tags: ['deals'],
          operationId: 'getPriceGuidance',
          summary: 'Typical rate for a category, from '
            + 'successfully completed deals',
          description: 'The agreed amount of deals that ran '
            + 'to a successful completion (every milestone '
            + 'accepted, judged or settled at an overall '
            + 'seller share of at least half) among the '
            + 'newest 500 deals, narrowed to one category tag '
            + 'when tag is given (empty or absent is the whole '
            + 'board), with the contract get_price_guidance '
            + 'semantics (interface 19; successful-completion '
            + 'sample from interface 21, per-seller cap from '
            + 'interface 23): a merely SETTLED deal '
            + '(0-percent settlement, 50/50 fallback, '
            + 'refunded remainder), cancelled deals and '
            + 'live asking prices never enter, one buyer and '
            + 'one seller each contribute at most three '
            + 'samples, and a '
            + 'suggestion (median inside the interquartile '
            + 'range) stands only with at least five samples '
            + 'from at least three buyers. Guidance gates '
            + 'nothing and moves no funds.',
          parameters: [
            queryParam('tag', string({
              pattern: '^$|^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,22}[a-z0-9]$',
            }), 'One canonical category tag; empty or absent '
              + 'is the whole board.'),
          ],
          responses: {
            200: jsonResponse('The price guidance.',
              ref('PriceGuidance'), freshnessHeaders),
            ...errorResponses({ notIndexed: true }),
          },
        },
      },
      '/api/open': {
        get: {
          tags: ['deals'],
          operationId: 'listOpenDeals',
          summary: 'Open board: listings waiting for a seller',
          parameters: [...discoveryParams(), ...paginationParams()],
          responses: {
            200: jsonResponse('A page of listed deals.',
              pageSchema('deals', ref('Deal')),
              { ...linkHeader, ...freshnessHeaders }),
            ...errorResponses({ notIndexed: true }),
          },
        },
      },
      '/api/users/{address}/recommendations': {
        get: {
          tags: ['deals'],
          operationId: 'getUserRecommendations',
          summary: 'Recommended live listings for one seller',
          description: 'Every LISTED deal among the newest '
            + '500 that the address could still take or bid '
            + 'on (not its own listing, not expired, no '
            + 'active bid of its own standing), scored out '
            + 'of 100 with the contract '
            + 'get_recommended_deals semantics (interface '
            + '20; successful-completion history from '
            + 'interface 21, won-bid tags counted once from '
            + 'interface 23, a withdrawn bid no interest and '
            + 'no history-cap bypass through interest from '
            + 'interface 24, a buyer-rejected bid still '
            + 'interest and ranking again from interface '
            + '25, a full active bid book excluded from '
            + 'interface 30): personal points from category '
            + 'tags the address successfully completed work '
            + 'under or bid on (a successfully completed deal '
            + 'won by bidding counts its tags through history '
            + 'alone, counted or capped out), repeat '
            + 'buyers and an amount '
            + 'near its median successfully completed '
            + 'amount (one buyer contributes at '
            + 'most three counted completions), generic '
            + 'points from freshness, low bid competition '
            + 'and listing runway. Each row names its '
            + 'reasons; the zero address and a cold address '
            + 'rank on the generic points alone. Ranking '
            + 'gates nothing and moves no funds.',
          parameters: [
            addressPathParam(),
            paramRef('LimitReviews'),
            paramRef('Offset'),
          ],
          responses: {
            200: jsonResponse('The recommended deals.',
              ref('Recommendations'), { ...linkHeader, ...freshnessHeaders }),
            ...errorResponses({ notIndexed: true }),
          },
        },
      },
      '/api/users/{address}/deals': {
        get: {
          tags: ['deals'],
          operationId: 'listUserDeals',
          summary: 'Deals where the address is buyer or assigned seller',
          parameters: [addressPathParam(), ...paginationParams()],
          responses: {
            200: jsonResponse('A page of deals.',
              pageSchema('deals', ref('Deal'), { address: ref('Address') }),
              { ...linkHeader, ...freshnessHeaders }),
            ...errorResponses({ notIndexed: true }),
          },
        },
      },
      '/api/users/{address}/statement': {
        get: {
          tags: ['deals'],
          operationId: 'getUserStatement',
          summary: 'Statement export: milestone ledger for one address',
          description: 'One row per milestone where the address is '
            + 'buyer or assigned seller, with the original amount '
            + 'split into paid-to-seller, refunded-to-buyer and '
            + 'still-locked (the three always add up), plus role '
            + 'totals over exactly the rows the filters keep. '
            + 'format=csv downloads the same rows as a spreadsheet '
            + 'file (GEN and wei columns, ISO dates, '
            + 'formula-injection-safe text cells).',
          parameters: [
            addressPathParam(),
            queryParam('format', string({ enum: ['json', 'csv'] }),
              'json (default) or csv download.'),
            queryParam('role', string({ enum: ['all', 'buyer', 'seller'] }),
              'Only rows in this role; default all.'),
            queryParam('created_from', nonNegative(),
              'Only deals created at or after this unix second.'),
            queryParam('created_to', nonNegative(),
              'Only deals created at or before this unix second.'),
          ],
          responses: {
            200: {
              description: 'The statement (JSON, or CSV when '
                + 'format=csv).',
              content: {
                'application/json': { schema: ref('Statement') },
                'text/csv': { schema: string() },
              },
              headers: freshnessHeaders,
            },
            413: responseRef('PayloadTooLarge'),
            ...errorResponses({ notIndexed: true }),
          },
        },
      },
      '/api/users/{address}/following': {
        get: {
          tags: ['deals'],
          operationId: 'getUserFollowing',
          summary: 'Saved sellers one address follows, newest first',
          description: 'The following list behind follow_seller, '
            + 'replayed from the indexed bookmark activity with '
            + 'the contract get_following semantics. A follow is '
            + 'a public bookmark only: it moves no reputation '
            + 'number and clears no rating floor.',
          parameters: [
            addressPathParam(),
            paramRef('LimitReviews'),
            paramRef('Offset'),
          ],
          responses: {
            200: jsonResponse('A page of followed sellers.',
              ref('Following'), { ...linkHeader, ...freshnessHeaders }),
            ...errorResponses({ notIndexed: true }),
          },
        },
      },
      '/api/users/{address}/saved-searches': {
        get: {
          tags: ['deals'],
          operationId: 'getUserSavedSearches',
          summary: 'Saved board searches one address keeps, '
            + 'newest-updated first',
          description: 'The named board filters behind '
            + 'save_search (interface 18), replayed from the '
            + 'indexed saved-search activity with the contract '
            + 'get_saved_searches semantics (a delete past '
            + 'the rolling change cap still replays, '
            + 'interface 23). Each row is the '
            + 'board filter set (keyword query, category tag, '
            + 'deal state, sort order, wei amount range with '
            + 'zero an open bound) plus api_path, the '
            + 'ready-made discovery path that runs it. A '
            + 'saved search is a public bookmark only: it '
            + 'reserves nothing and moves no funds.',
          parameters: [
            addressPathParam(),
            paramRef('LimitReviews'),
            paramRef('Offset'),
          ],
          responses: {
            200: jsonResponse('A page of saved searches.',
              ref('SavedSearches'), { ...linkHeader, ...freshnessHeaders }),
            ...errorResponses({ notIndexed: true }),
          },
        },
      },
      '/api/users/{address}/reminders': {
        get: {
          tags: ['deals'],
          operationId: 'getUserReminders',
          summary: 'Deadline reminder schedule for one address, '
            + 'soonest first',
          description: 'Every live deadline the address must '
            + 'act on inside the horizon (30 days by default, '
            + 'at most 90): listing expiry, seller '
            + 'confirmation, delivery, review, dispute '
            + 'response, dispute reply and judging, pause '
            + 'expiry, a pending '
            + 'cancel request or settlement offer, and the '
            + 'written-review windows. Each row names the '
            + 'action, the amount at stake, an urgency band '
            + 'and the reminder instants (7 days, 1 day and '
            + '1 hour before). Lapsed but still actionable '
            + 'deadlines stay, flagged overdue and naming '
            + 'claim_timeout, and an overdue delivery, '
            + 'review, seller-confirmation or pause row '
            + 'also stands on the counterparty schedule '
            + 'once lapsed (interface 25), the buyer '
            + 'carries a dispute_reply_due row once the '
            + 'seller has responded and the seller '
            + 'response row switches to the judge '
            + 'deadline after the evidence period '
            + '(interface 26); expired '
            + 'offers and review windows drop out. Derived '
            + 'from indexed deals with the contract '
            + 'get_deadline_reminders semantics. '
            + 'format=ics downloads the whole schedule as '
            + 'an iCalendar file (one event per deadline, '
            + 'an alarm at each lead instant).',
          parameters: [
            addressPathParam(),
            queryParam('format', string({ enum: ['json', 'ics'] }),
              'json (default) or ics calendar download.'),
            queryParam('horizon_seconds', nonNegative(),
              'How far ahead to read; 0 or absent is 30 '
              + 'days, past 90 days clamps.'),
            paramRef('LimitReviews'),
            paramRef('Offset'),
          ],
          responses: {
            200: {
              description: 'The reminder schedule (JSON, or '
                + 'iCalendar when format=ics).',
              content: {
                'application/json': {
                  schema: ref('DeadlineReminders'),
                },
                'text/calendar': { schema: string() },
              },
              headers: { ...linkHeader, ...freshnessHeaders },
            },
            413: responseRef('PayloadTooLarge'),
            ...errorResponses({ notIndexed: true }),
          },
        },
      },
      '/api/users/{address}/batch-actions': {
        get: {
          tags: ['deals'],
          operationId: 'getUserBatchActions',
          summary: 'Deals grouped by the bulk action each is '
            + 'eligible for',
          description: 'The address\'s deals grouped by '
            + 'housekeeping action -- cancel (the buyer\'s '
            + 'unilateral cancel), expire (a lapsed listing, '
            + 'seller-accept or pause deadline) and '
            + 'accept_delivery (a delivered milestone inside '
            + 'its review window, or a disputed one inside '
            + 'its judge window, named at its current '
            + 'delivery version) -- derived from indexed '
            + 'deals with the contract batch_deal_actions '
            + 'semantics (interface 14). Each group carries '
            + 'its items with amounts and ready-made chunks '
            + 'of at most 20 whose items_json is the exact '
            + 'batch_deal_actions argument; acting on a chunk '
            + 'is one wallet call, best-effort per item.',
          parameters: [
            addressPathParam(),
            queryParam('action', string({
              enum: ['cancel', 'expire', 'accept_delivery'],
            }), 'Narrow to one group.'),
          ],
          responses: {
            200: jsonResponse('The bulk-action groups.',
              ref('BatchActions'), freshnessHeaders),
            413: responseRef('PayloadTooLarge'),
            ...errorResponses({ notIndexed: true }),
          },
        },
      },
      '/api/sellers/{address}': {
        get: {
          tags: ['deals'],
          operationId: 'getSellerStats',
          summary: 'Seller reputation',
          description: 'Recomputed from indexed deals with the '
            + 'contract get_seller_stats semantics, including the '
            + 'per-buyer counted-value caps.',
          parameters: [addressPathParam()],
          responses: {
            200: jsonResponse('Seller reputation.', ref('SellerStats'),
              freshnessHeaders),
            ...errorResponses({ notIndexed: true }),
          },
        },
      },
      '/api/sellers/{address}/reviews': {
        get: {
          tags: ['deals'],
          operationId: 'getSellerReviews',
          summary: 'Written buyer reviews of a seller, newest first',
          description: 'One row per reviewed milestone: the '
            + 'buyer\'s review and the seller\'s reply beside '
            + 'the recorded outcome and overall seller percent, '
            + 'derived from indexed deals with the contract '
            + 'get_seller_reviews semantics. Reviews move no '
            + 'reputation number.',
          parameters: [
            addressPathParam(),
            paramRef('LimitReviews'),
            paramRef('Offset'),
          ],
          responses: {
            200: jsonResponse('A page of seller reviews.',
              ref('SellerReviews'), { ...linkHeader, ...freshnessHeaders }),
            413: responseRef('PayloadTooLarge'),
            ...errorResponses({ notIndexed: true }),
          },
        },
      },
      '/api/sellers/{address}/availability': {
        get: {
          tags: ['deals'],
          operationId: 'getSellerAvailability',
          summary: 'Seller availability for new work',
          description: 'The standing unavailable mark behind '
            + 'set_seller_availability (interface 15), replayed '
            + 'from the indexed availability activity with the '
            + 'contract get_seller_availability semantics. '
            + 'While it stands no new commitment can form '
            + 'around the seller -- naming them in a deal, '
            + 'confirming, taking a listing, bidding and '
            + 'awarding a bid all refuse -- while deals '
            + 'already accepted keep their clocks. A lapsed '
            + 'or cleared mark reads as available.',
          parameters: [addressPathParam()],
          responses: {
            200: jsonResponse('The standing availability mark.',
              ref('SellerAvailability'), freshnessHeaders),
            ...errorResponses({ notIndexed: true }),
          },
        },
      },
      '/api/buyers/{address}/spending-limits': {
        get: {
          tags: ['deals'],
          operationId: 'getBuyerSpendingLimits',
          summary: 'Buyer spending limits',
          description: 'The standing per-deal and '
            + 'rolling-24-hour caps behind '
            + 'set_buyer_spending_limits (interface 16), '
            + 'replayed from the indexed cap and creation '
            + 'activity with the contract '
            + 'get_buyer_spending_limits semantics. '
            + 'Lowering a cap lands at once; raising or '
            + 'clearing one pends for 24 hours, and the '
            + 'pending pair rides in the row. The window '
            + 'counts gross funded amounts; a refund does '
            + 'not restore allowance. Zero is no cap on '
            + 'that dimension.',
          parameters: [addressPathParam()],
          responses: {
            200: jsonResponse('The standing spending caps.',
              ref('BuyerSpendingLimits'), freshnessHeaders),
            ...errorResponses({ notIndexed: true }),
          },
        },
      },
      '/api/buyers/{address}': {
        get: {
          tags: ['deals'],
          operationId: 'getBuyerStats',
          summary: 'Buyer conduct counters',
          description: 'Recomputed from the indexed activity log '
            + 'with the contract get_buyer_stats semantics; an '
            + 'unknown address reads all zeros.',
          parameters: [addressPathParam()],
          responses: {
            200: jsonResponse('Buyer conduct counters.', ref('BuyerStats'),
              freshnessHeaders),
            ...errorResponses({ notIndexed: true }),
          },
        },
      },
      '/api/activity': {
        get: {
          tags: ['deals'],
          operationId: 'listActivity',
          summary: 'On-chain activity entries, newest first',
          parameters: [
            queryParam('deal_id', integer({ minimum: -1 }),
              'Only entries for this deal; -1 names the deal-less '
              + 'entries (payment_withdrawn, seller_followed, '
              + 'seller_unfollowed).'),
            queryParam('action', string({ enum: ACTIVITY_ACTIONS }),
              'Exact contract action name; any other value is a 400.'),
            ...paginationParams(),
          ],
          responses: {
            200: jsonResponse('A page of activity entries.',
              pageSchema('activity', ref('ActivityEntry')),
              { ...linkHeader, ...freshnessHeaders }),
            ...errorResponses({ notIndexed: true }),
          },
        },
      },
      '/api/webhooks': {
        get: {
          tags: ['webhooks'],
          operationId: 'listWebhooks',
          summary: 'List subscriptions (no secrets), newest first',
          security: webhookSecurity,
          parameters: [
            queryParam('active', string({ enum: ['true', 'false'] }),
              'Filter by enabled state.'),
            ...paginationParams('LimitWebhooks'),
          ],
          responses: {
            200: jsonResponse('A page of subscriptions.',
              pageSchema('webhooks', ref('Webhook')), linkHeader),
            ...errorResponses({ auth: true }),
          },
        },
        post: {
          tags: ['webhooks'],
          operationId: 'createWebhook',
          summary: 'Register a subscription',
          description: 'The signing secret is returned once, in this '
            + 'response, and never listed again. Receivers must be '
            + 'public https URLs; private, loopback and reserved '
            + 'targets are rejected.',
          security: webhookSecurity,
          parameters: [paramRef('IdempotencyKey')],
          requestBody: {
            required: true,
            content: {
              'application/json': { schema: ref('WebhookCreate') },
            },
          },
          responses: {
            201: jsonResponse('The subscription, with its secret.',
              ref('WebhookCreated'), {
                ...idempotencyHeader,
                ...etagHeader,
                ...locationHeader('The new subscription: /api/webhooks/{id}.'),
              }),
            ...errorResponses({ auth: true, body: true }),
          },
        },
      },
      '/api/webhooks/{id}': {
        get: {
          tags: ['webhooks'],
          operationId: 'getWebhook',
          summary: 'One subscription (no secret)',
          security: webhookSecurity,
          parameters: [webhookIdParam()],
          responses: {
            200: jsonResponse('The subscription.', ref('Webhook')),
            404: responseRef('NotFound'),
            ...errorResponses({ auth: true }),
          },
        },
        patch: {
          tags: ['webhooks'],
          operationId: 'updateWebhook',
          summary: 'Update a subscription',
          description: 'At least one field; address null clears the '
            + 'filter, secret rotates the signing secret. Disabling '
            + '(active false) cancels queued and in-flight '
            + 'deliveries; the subscription and its log survive for '
            + 're-enabling.',
          security: webhookSecurity,
          parameters: [
            webhookIdParam(), paramRef('IdempotencyKey'),
            paramRef('IfMatch'), paramRef('IfNoneMatch'),
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': { schema: ref('WebhookPatch') },
            },
          },
          responses: {
            200: jsonResponse('The updated subscription.', ref('Webhook'),
              { ...idempotencyHeader, ...etagHeader }),
            404: responseRef('NotFound'),
            ...errorResponses({ auth: true, body: true, precondition: true }),
          },
        },
        delete: {
          tags: ['webhooks'],
          operationId: 'deleteWebhook',
          summary: 'Remove a subscription and its delivery log',
          security: webhookSecurity,
          parameters: [
            webhookIdParam(), paramRef('IdempotencyKey'),
            paramRef('IfMatch'), paramRef('IfNoneMatch'),
          ],
          responses: {
            200: jsonResponse('Deletion receipt.', {
              type: 'object',
              required: ['deleted', 'id', 'deliveries_deleted'],
              properties: {
                deleted: boolean(),
                id: string(),
                deliveries_deleted: nonNegative(),
              },
            }, idempotencyHeader),
            404: responseRef('NotFound'),
            ...errorResponses({ auth: true, body: true, precondition: true }),
          },
        },
      },
      '/api/webhooks/{id}/test': {
        post: {
          tags: ['webhooks'],
          operationId: 'testWebhook',
          summary: 'Queue a webhook.test delivery',
          description: 'Answers 202 as soon as the delivery is '
            + 'queued; poll the Location delivery for the outcome. A '
            + 'disabled subscription is a 409 subscription_disabled, '
            + 'and a full pending queue is a 429.',
          security: webhookSecurity,
          parameters: [
            webhookIdParam(), paramRef('IdempotencyKey'),
            paramRef('IfMatch'), paramRef('IfNoneMatch'),
          ],
          requestBody: {
            required: false,
            content: {
              'application/json': { schema: ref('EmptyObject') },
            },
          },
          responses: {
            202: jsonResponse('The queued delivery.', ref('QueuedDelivery'), {
              ...idempotencyHeader,
              ...locationHeader(
                'Poll this delivery: '
                + '/api/webhooks/{id}/deliveries/{delivery_id}.'),
            }),
            404: responseRef('NotFound'),
            ...errorResponses({ auth: true, body: true, precondition: true }),
          },
        },
      },
      '/api/webhooks/{id}/deliveries': {
        get: {
          tags: ['webhooks'],
          operationId: 'listDeliveries',
          summary: 'Delivery log for a subscription, newest first',
          security: webhookSecurity,
          parameters: [
            webhookIdParam(),
            queryParam('status', string({ enum: DELIVERY_STATUSES }),
              'Delivery status filter.'),
            ...paginationParams(),
          ],
          responses: {
            200: jsonResponse('A page of deliveries.',
              pageSchema('deliveries', ref('Delivery')), linkHeader),
            404: responseRef('NotFound'),
            ...errorResponses({ auth: true }),
          },
        },
      },
      '/api/webhooks/{id}/deliveries/{delivery_id}': {
        get: {
          tags: ['webhooks'],
          operationId: 'getDelivery',
          summary: 'One delivery from the log',
          description: 'The resource a 202 Location header names: '
            + 'poll it until the delivery settles instead of '
            + 'scanning the paginated log. A delivery belonging '
            + 'to another subscription reads as not found.',
          security: webhookSecurity,
          parameters: [
            webhookIdParam(),
            pathParam('delivery_id', string(), 'Delivery id from the log.'),
          ],
          responses: {
            200: jsonResponse('The delivery.', ref('Delivery')),
            404: responseRef('NotFound'),
            ...errorResponses({ auth: true }),
          },
        },
      },
      '/api/webhooks/{id}/deliveries/{delivery_id}/redeliver': {
        post: {
          tags: ['webhooks'],
          operationId: 'redeliverDelivery',
          summary: 'Queue a finished delivery again as a new delivery',
          description: '409 while the delivery is still in flight, '
            + '409 subscription_disabled while the subscription is '
            + 'disabled. A delivery dropped at the pending cap '
            + 'keeps its full payload and redelivers like any '
            + 'finished delivery; only a dropped row written '
            + 'before payloads were retained answers 409 '
            + 'delivery_dropped.',
          security: webhookSecurity,
          parameters: [
            webhookIdParam(),
            pathParam('delivery_id', string(), 'Delivery id from the log.'),
            paramRef('IdempotencyKey'),
            paramRef('IfMatch'), paramRef('IfNoneMatch'),
          ],
          requestBody: {
            required: false,
            content: {
              'application/json': { schema: ref('EmptyObject') },
            },
          },
          responses: {
            202: jsonResponse('The queued redelivery.',
              ref('QueuedRedelivery'), {
                ...idempotencyHeader,
                ...locationHeader(
                  'Poll the new delivery: '
                  + '/api/webhooks/{id}/deliveries/{delivery_id}.'),
              }),
            404: responseRef('NotFound'),
            ...errorResponses({ auth: true, body: true, precondition: true }),
          },
        },
      },
      '/api/dev/simulate': {
        post: {
          tags: ['service'],
          operationId: 'simulateMockDeal',
          summary: 'Mock mode only: advance a demo deal and sync',
          description: '404 outside mock mode. Without deal_id the '
            + 'next changeable demo deal advances; 409 no_transition '
            + 'when none can change state right now.',
          security: webhookSecurity,
          parameters: [paramRef('IdempotencyKey')],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  additionalProperties: false,
                  properties: { deal_id: nonNegative() },
                },
              },
            },
          },
          responses: {
            200: jsonResponse('The simulated deal and sync result.', {
              type: 'object',
              required: ['simulated', 'deal', 'sync'],
              properties: {
                simulated: boolean(),
                deal: ref('Deal'),
                sync: { type: 'object', additionalProperties: true },
              },
            }, idempotencyHeader),
            404: responseRef('NotFound'),
            ...errorResponses({ auth: true, body: true }),
          },
        },
      },
    },
    components: {
      securitySchemes: {
        ApiKeyAuth: {
          type: 'apiKey',
          in: 'header',
          name: 'x-api-key',
          description: 'Operator API key. Required for webhook '
            + 'management (and the mock simulate route) when the '
            + 'operator configured WEBHOOK_API_KEY, which any '
            + 'non-loopback bind requires; a missing or wrong key '
            + 'answers 401 with a WWW-Authenticate header. The '
            + 'same key is also accepted as Authorization: Bearer; '
            + 'presenting both spellings with different values is '
            + 'a 401.',
        },
        BearerAuth: {
          type: 'http',
          scheme: 'bearer',
          description: 'The operator API key as a bearer '
            + 'credential, interchangeable with the x-api-key '
            + 'header.',
        },
      },
      parameters: {
        Limit: queryParam('limit',
          integer({ minimum: 1, default: 50 }),
          'Page size; values above 200 are clamped to 200 and the '
          + 'response reports the limit actually used.'),
        LimitWebhooks: queryParam('limit',
          integer({ minimum: 1, default: 100 }),
          'Page size; values above 200 are clamped to 200 and the '
          + 'response reports the limit actually used.'),
        LimitReviews: queryParam('limit',
          integer({ minimum: 1, default: 50 }),
          'Page size; values above 100 are clamped to 100, '
          + 'mirroring the contract get_seller_reviews bound, '
          + 'and the response reports the limit actually used.'),
        Offset: queryParam('offset',
          nonNegative({ maximum: 10000, default: 0 }),
          'Rows to skip; page deeper with cursor where supported.'),
        Cursor: queryParam('cursor', string(),
          'Opaque keyset cursor: pass the previous page\'s '
          + 'next_cursor back unchanged. Bound to its list and '
          + 'filter/sort set; combining it with a non-zero offset '
          + 'is a 400.'),
        IdempotencyKey: {
          name: 'Idempotency-Key',
          in: 'header',
          required: false,
          description: 'Repeats of the same write (an equivalent '
            + 'spelling of it counts) replay the stored response '
            + 'for 24 hours; the same key with a different write is '
            + 'a 409 idempotency_conflict.',
          schema: string(),
        },
        IfMatch: {
          name: 'If-Match',
          in: 'header',
          required: false,
          description: 'ETag from a previous GET (or *): on a '
            + 'subscription write, the write lands only if the '
            + 'subscription still matches that read; on a read, '
            + 'the body is served only while the representation '
            + 'still matches it. Either way a mismatch is 412 '
            + 'precondition_failed carrying the current ETag, '
            + 'evaluated before If-None-Match. Strong comparison; '
            + 'a weak W/ tag never matches, and a malformed '
            + 'header is a 400.',
          schema: string(),
        },
        IfNoneMatch: {
          name: 'If-None-Match',
          in: 'header',
          required: false,
          description: 'ETag from a previous GET (or *): on a '
            + 'read, a match answers a bodyless 304; on a '
            + 'subscription write, the write lands only if the '
            + 'subscription no longer matches that read, else 412 '
            + 'precondition_failed. Weak comparison. A malformed '
            + 'header is a 400.',
          schema: string(),
        },
      },
      responses: {
        BadRequest: jsonResponse(
          'Validation failed; error.param names the field at fault.',
          ref('Error')),
        Unauthorized: jsonResponse(
          'Missing or wrong operator key (x-api-key or '
          + 'Authorization: Bearer).', ref('Error'), {
            'WWW-Authenticate': {
              description: 'ApiKey realm="agent-escrow-backend", '
                + 'header="x-api-key", and a Bearer challenge for '
                + 'the same realm.',
              schema: string(),
            },
          }),
        NotFound: jsonResponse('No such resource or route.', ref('Error')),
        MisdirectedRequest: jsonResponse(
          'Host header names no configured host for this '
          + 'service (code misdirected_request).', ref('Error')),
        NotAcceptable: jsonResponse(
          'Accept refuses every representation this route serves '
          + '(code not_acceptable), Accept-Encoding refuses '
          + 'both identity and gzip on a read, or it refuses '
          + 'the identity coding on a write (mutation '
          + 'responses are identity-coded only).', ref('Error')),
        MethodNotAllowed: jsonResponse(
          'Known path, wrong method.', ref('Error'), {
            Allow: {
              description: 'Methods the path supports.',
              schema: string(),
            },
          }),
        Conflict: jsonResponse(
          'The request conflicts with current state (idempotency '
          + 'conflict, disabled subscription, delivery in flight, '
          + 'subscription limit, …).', ref('Error')),
        PreconditionFailed: jsonResponse(
          'If-Match does not match the current representation '
          + '(read or subscription write), or If-None-Match '
          + 'still matches the current subscription (code '
          + 'precondition_failed); re-read and retry.',
          ref('Error'), {
            ETag: {
              description: 'Current validator of the '
                + 'representation the precondition was judged '
                + 'against, on a refused read.',
              schema: string(),
            },
          }),
        PayloadTooLarge: jsonResponse(
          'Request body over 64 KiB (decoded, when coded); an '
          + 'oversized wire body also closes the connection.',
          ref('Error')),
        UnsupportedMediaType: jsonResponse(
          'Body present but content-type is not application/json, '
          + 'or content-encoding is not identity, gzip, deflate '
          + 'or br.',
          ref('Error')),
        RateLimited: jsonResponse(
          'Rate limit or pending-delivery cap; back off for '
          + 'Retry-After seconds.', ref('Error'), {
            'Retry-After': {
              description: 'Seconds to wait before retrying.',
              schema: string(),
            },
          }),
        NotIndexed: jsonResponse(
          'No snapshot indexed yet (code not_indexed); retry after '
          + 'the interval instead of reading empty chain state.',
          ref('Error'), {
            'Retry-After': {
              description: 'Seconds to wait before retrying.',
              schema: string(),
            },
          }),
        InternalError: jsonResponse('Internal server error.', ref('Error')),
      },
      schemas: {
        Error: {
          type: 'object',
          required: ['error', 'request_id'],
          properties: {
            error: {
              type: 'object',
              required: ['code', 'type', 'param', 'message', 'request_id'],
              properties: {
                code: string({
                  description: 'Fine-grained error code, e.g. '
                    + 'bad_request, not_found, not_indexed, '
                    + 'idempotency_conflict, delivery_dropped, '
                    + 'precondition_failed.',
                }),
                type: string({
                  enum: [
                    'validation_error',
                    'authentication_error',
                    'not_found_error',
                    'method_not_allowed_error',
                    'not_acceptable_error',
                    'conflict_error',
                    'precondition_failed_error',
                    'payload_too_large_error',
                    'unsupported_media_type_error',
                    'rate_limit_error',
                    'invalid_request_error',
                    'api_error',
                  ],
                  description: 'Coarse category derived from the status.',
                }),
                param: nullable(string({
                  description: 'Request field at fault, or null.',
                })),
                message: string(),
                request_id: string(),
              },
            },
            request_id: string(),
          },
        },
        Address: string({
          pattern: '^0x[0-9a-fA-F]{40}$',
          description: 'Ethereum-style address; responses are lowercased.',
        }),
        WeiAmount: string({
          pattern: '^\\d+$',
          maxLength: 78,
          description: 'Wei amount as a decimal string (1 GEN = 10^18 wei).',
        }),
        EmptyObject: {
          type: 'object',
          additionalProperties: false,
          description: 'No fields; send no body or an empty JSON object.',
        },
        ServiceInfo: {
          type: 'object',
          required: [
            'service', 'version', 'contract', 'chain_id', 'source',
            'endpoints',
          ],
          properties: {
            service: string(),
            version: string(),
            contract: ref('Address'),
            chain_id: integer(),
            source: string({ enum: ['chain', 'mock'] }),
            endpoints: { type: 'array', items: string() },
          },
        },
        HealthReport: healthSchema(['ok', 'degraded']),
        ReadinessReport: healthSchema(['ready', 'degraded', 'not_ready']),
        Metrics: {
          type: 'object',
          required: [
            'uptime_seconds', 'requests_total', 'client_errors_total',
            'server_errors_total', 'rate_limited_total',
            'requests_by_method', 'requests_by_status',
            'requests_by_route', 'request_duration_ms', 'domain',
            'series',
          ],
          properties: {
            uptime_seconds: nonNegative(),
            requests_total: nonNegative(),
            client_errors_total: nonNegative(),
            server_errors_total: nonNegative(),
            rate_limited_total: nonNegative(),
            requests_by_method: {
              type: 'object', additionalProperties: nonNegative(),
            },
            requests_by_status: {
              type: 'object', additionalProperties: nonNegative(),
            },
            requests_by_route: {
              type: 'object',
              additionalProperties: nonNegative(),
              description: 'Keyed by route template, never a raw path.',
            },
            request_duration_ms: {
              type: 'object',
              required: ['count', 'sum', 'max'],
              properties: {
                count: nonNegative(),
                sum: { type: 'number' },
                max: { type: 'number' },
              },
            },
            domain: {
              type: 'object',
              description: 'Webhook queue, cumulative delivery '
                + 'outcomes and sync lag. Null fields mean the '
                + 'value does not exist yet (empty queue, never '
                + 'synced) or the store could not answer; the '
                + 'Prometheus form omits those series.',
              required: [
                'webhook_queue_depth', 'webhook_pending',
                'webhook_delivering', 'webhook_queued',
                'webhook_in_flight', 'webhook_delayed',
                'webhook_oldest_pending_age_seconds',
                'deliveries_created_total',
                'deliveries_delivered_total',
                'deliveries_failed_total',
                'deliveries_dropped_total',
                'sync_lag_seconds', 'activity_lag_entries',
                'last_success_at', 'consecutive_poll_failures',
              ],
              properties: {
                webhook_queue_depth: nullable(nonNegative()),
                webhook_pending: nullable(nonNegative()),
                webhook_delivering: nullable(nonNegative()),
                webhook_queued: nullable(nonNegative()),
                webhook_in_flight: nullable(nonNegative()),
                webhook_delayed: nullable(nonNegative()),
                webhook_oldest_pending_age_seconds:
                  nullable(nonNegative()),
                deliveries_created_total: nullable(nonNegative({
                  description: 'Cumulative across restarts; '
                    + 'seeded from the retained log on upgrade.',
                })),
                deliveries_delivered_total: nullable(nonNegative()),
                deliveries_failed_total: nullable(nonNegative({
                  description: 'Failed or cancelled; dropped '
                    + 'deliveries count separately.',
                })),
                deliveries_dropped_total: nullable(nonNegative()),
                sync_lag_seconds: nullable(nonNegative({
                  description: 'Seconds since the last '
                    + 'successful sync.',
                })),
                activity_lag_entries: nullable(nonNegative({
                  description: 'Activity entries the chain head '
                    + 'is ahead of the indexed cursor.',
                })),
                last_success_at: nullable(nonNegative()),
                consecutive_poll_failures: nullable(nonNegative()),
              },
            },
            series: {
              type: 'array',
              items: {
                type: 'object',
                required: ['method', 'route', 'status', 'count'],
                properties: {
                  method: string(),
                  route: string(),
                  status: integer(),
                  count: nonNegative(),
                },
              },
            },
          },
        },
        Stats: {
          type: 'object',
          required: [
            'deal_count', 'settled_count', 'open_count', 'listed_count',
            'cancelled_count', 'pending_seller_accept_count',
            'paused_count', 'total_locked_wei', 'total_released_wei',
            'total_paid_to_sellers_wei', 'total_refunded_to_buyers_wei',
            'total_claimable_wei',
            'min_escrow_amount_wei', 'min_milestone_amount_wei',
            'interface_version', 'contract', 'chain_id', 'source',
            'updated_at',
          ],
          properties: {
            deal_count: nonNegative(),
            settled_count: nonNegative(),
            open_count: nonNegative(),
            listed_count: nonNegative(),
            cancelled_count: nonNegative(),
            pending_seller_accept_count: nonNegative(),
            paused_count: nonNegative(),
            total_locked_wei: ref('WeiAmount'),
            total_released_wei: ref('WeiAmount'),
            total_paid_to_sellers_wei: ref('WeiAmount'),
            total_refunded_to_buyers_wei: ref('WeiAmount'),
            total_claimable_wei: ref('WeiAmount'),
            min_escrow_amount_wei: ref('WeiAmount'),
            min_milestone_amount_wei: ref('WeiAmount'),
            interface_version: nonNegative({
              description: '0 when the deployment does not report it.',
            }),
            contract: ref('Address'),
            chain_id: integer(),
            source: string({ enum: ['chain', 'mock'] }),
            updated_at: nonNegative(),
          },
        },
        Deal: dealSchema(),
        Milestone: milestoneSchema(),
        ActionableEntry: {
          type: 'object',
          required: [
            'deal_id', 'milestone_index', 'action', 'kind', 'deadline',
            'overdue_seconds', 'state', 'milestone_state', 'buyer',
            'seller', 'amount_wei', 'original_amount_wei',
            'partial_released_wei', 'restricted_to_parties',
          ],
          properties: {
            deal_id: nonNegative(),
            milestone_index: nonNegative(),
            action: string({ enum: ['claim_timeout', 'judge_delivery'] }),
            kind: string({ enum: ACTIONABLE_KINDS }),
            deadline: nonNegative(),
            overdue_seconds: nonNegative(),
            state: string({ enum: DEAL_STATES }),
            milestone_state: string(),
            buyer: ref('Address'),
            seller: {
              anyOf: [ref('Address'), { type: 'null' }],
              description: 'Null while no seller is assigned.',
            },
            amount_wei: ref('WeiAmount'),
            original_amount_wei: ref('WeiAmount'),
            partial_released_wei: ref('WeiAmount'),
            restricted_to_parties: boolean(),
          },
        },
        SellerStats: {
          type: 'object',
          required: [
            'seller', 'completed', 'recorded_count', 'successful_count',
            'successful_distinct_buyers', 'successful_scored_amount_wei',
            'disputed', 'total_seller_percent', 'avg_seller_percent',
            'weighted_avg_seller_percent', 'distinct_buyers',
            'scored_amount_wei', 'earned_wei',
            'weighted_scored_amount_wei', 'weighted_earned_wei',
            'accepted_count', 'judged_count', 'settlement_count',
            'fallback_count', 'timeout_count', 'abandoned_count',
            'cancelled_count', 'review_count', 'follower_count',
            'available', 'unavailable_until',
            'availability_note', 'total_deals',
            'active_deals',
          ],
          properties: {
            seller: ref('Address'),
            completed: nonNegative(),
            recorded_count: nonNegative(),
            successful_count: nonNegative(),
            successful_distinct_buyers: nonNegative(),
            successful_scored_amount_wei: ref('WeiAmount'),
            disputed: nonNegative(),
            total_seller_percent: nonNegative(),
            avg_seller_percent: nonNegative(),
            weighted_avg_seller_percent: nonNegative(),
            distinct_buyers: nonNegative(),
            scored_amount_wei: ref('WeiAmount'),
            earned_wei: ref('WeiAmount'),
            weighted_scored_amount_wei: ref('WeiAmount'),
            weighted_earned_wei: ref('WeiAmount'),
            accepted_count: nonNegative(),
            judged_count: nonNegative(),
            settlement_count: nonNegative(),
            fallback_count: nonNegative(),
            timeout_count: nonNegative(),
            abandoned_count: nonNegative(),
            cancelled_count: nonNegative(),
            review_count: nonNegative(),
            follower_count: nonNegative(),
            available: boolean(),
            unavailable_until: nonNegative(),
            availability_note: string(),
            total_deals: nonNegative(),
            active_deals: nonNegative(),
          },
        },
        SellerAvailability: {
          type: 'object',
          required: [
            'seller', 'available', 'unavailable',
            'unavailable_until', 'note', 'set_at',
            'seconds_remaining', 'contract', 'chain_id',
          ],
          properties: {
            seller: ref('Address'),
            available: boolean(),
            unavailable: boolean(),
            unavailable_until: nonNegative(),
            note: string(),
            set_at: nonNegative(),
            seconds_remaining: nonNegative(),
            contract: ref('Address'),
            chain_id: integer(),
          },
        },
        BuyerSpendingLimits: {
          type: 'object',
          required: [
            'buyer', 'limited', 'per_deal_max_wei',
            'window_max_wei', 'window_seconds',
            'window_used_wei', 'window_remaining_wei',
            'pending_per_deal_max_wei',
            'pending_window_max_wei',
            'pending_effective_at', 'set_at',
            'contract', 'chain_id',
          ],
          properties: {
            buyer: ref('Address'),
            limited: boolean(),
            per_deal_max_wei: string(),
            window_max_wei: string(),
            window_seconds: nonNegative(),
            window_used_wei: string(),
            window_remaining_wei: nullable(string()),
            pending_per_deal_max_wei: nullable(string()),
            pending_window_max_wei: nullable(string()),
            pending_effective_at: nonNegative(),
            set_at: nonNegative(),
            contract: ref('Address'),
            chain_id: integer(),
          },
        },
        SellerReview: {
          type: 'object',
          required: [
            'deal_id', 'deal_title', 'milestone_index',
            'milestone_title', 'buyer', 'seller', 'outcome',
            'overall_seller_percent', 'original_amount_wei',
            'closed_at', 'review_text', 'review_at',
            'review_reply_text', 'review_reply_at',
          ],
          properties: {
            deal_id: nonNegative(),
            deal_title: string(),
            milestone_index: nonNegative(),
            milestone_title: string(),
            buyer: ref('Address'),
            seller: ref('Address'),
            outcome: string(),
            overall_seller_percent:
              integer({ minimum: 0, maximum: 100 }),
            original_amount_wei: ref('WeiAmount'),
            closed_at: nonNegative(),
            review_text: string(),
            review_at: nonNegative(),
            review_reply_text: string(),
            review_reply_at: nonNegative(),
          },
        },
        SellerReviews: {
          type: 'object',
          required: [
            'seller', 'total', 'offset', 'limit', 'reviews',
            'contract', 'chain_id',
          ],
          properties: {
            seller: ref('Address'),
            total: nonNegative(),
            offset: nonNegative(),
            limit: nonNegative(),
            reviews: {
              type: 'array',
              items: ref('SellerReview'),
            },
            contract: ref('Address'),
            chain_id: integer(),
          },
        },
        Bid: {
          type: 'object',
          required: [
            'seller', 'amount_wei', 'note', 'status',
            'placed_at', 'updated_at', 'revisions',
          ],
          properties: {
            seller: ref('Address'),
            amount_wei: ref('WeiAmount'),
            note: string(),
            status: string({
              enum: [
                'active', 'withdrawn', 'rejected',
                'accepted', 'not_selected',
                'listing_closed',
              ],
            }),
            placed_at: nonNegative(),
            updated_at: nonNegative(),
            revisions: nonNegative(),
          },
        },
        BidBook: {
          type: 'object',
          required: [
            'deal_id', 'state', 'budget_min_wei',
            'budget_max_wei', 'is_budget_range',
            'budget_excess_refunded_wei', 'total',
            'active_count', 'lowest_active_wei',
            'highest_active_wei', 'offset', 'limit', 'bids',
            'contract', 'chain_id',
          ],
          properties: {
            deal_id: nonNegative(),
            state: string(),
            budget_min_wei: ref('WeiAmount'),
            budget_max_wei: ref('WeiAmount'),
            is_budget_range: boolean(),
            budget_excess_refunded_wei: {
              ...ref('WeiAmount'),
              description: 'Funded range top minus the '
                + 'winning price, refunded to the buyer '
                + 'at bid acceptance (interface 27); '
                + 'amount_wei plus this is what was '
                + 'escrowed. 0 while listed.',
            },
            total: nonNegative(),
            active_count: nonNegative(),
            lowest_active_wei: {
              anyOf: [ref('WeiAmount'), { type: 'null' }],
            },
            highest_active_wei: {
              anyOf: [ref('WeiAmount'), { type: 'null' }],
            },
            offset: nonNegative(),
            limit: nonNegative(),
            bids: { type: 'array', items: ref('Bid') },
            contract: ref('Address'),
            chain_id: integer(),
          },
        },
        DealTags: {
          type: 'object',
          required: [
            'deal_id', 'state', 'tags', 'tag_count',
            'contract', 'chain_id',
          ],
          properties: {
            deal_id: nonNegative(),
            state: string(),
            tags: {
              type: 'array',
              items: string({
                pattern: '^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,22}[a-z0-9]$',
              }),
            },
            tag_count: nonNegative(),
            contract: ref('Address'),
            chain_id: integer(),
          },
        },
        PriceGuidance: {
          type: 'object',
          required: [
            'tag', 'scanned_deals', 'scan_limit',
            'sample_count', 'distinct_buyers',
            'distinct_sellers', 'min_amount_wei',
            'p25_amount_wei', 'median_amount_wei',
            'p75_amount_wei', 'max_amount_wei',
            'enough_data', 'suggested_amount_wei',
            'suggested_min_wei', 'suggested_max_wei',
            'contract', 'chain_id',
          ],
          properties: {
            tag: string({
              pattern: '^$|^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,22}[a-z0-9]$',
            }),
            scanned_deals: nonNegative(),
            scan_limit: nonNegative(),
            sample_count: nonNegative(),
            distinct_buyers: nonNegative(),
            distinct_sellers: nonNegative(),
            min_amount_wei: ref('WeiAmount'),
            p25_amount_wei: ref('WeiAmount'),
            median_amount_wei: ref('WeiAmount'),
            p75_amount_wei: ref('WeiAmount'),
            max_amount_wei: ref('WeiAmount'),
            enough_data: boolean(),
            suggested_amount_wei: ref('WeiAmount'),
            suggested_min_wei: ref('WeiAmount'),
            suggested_max_wei: ref('WeiAmount'),
            contract: ref('Address'),
            chain_id: integer(),
          },
        },
        RecommendedDeal: {
          type: 'object',
          required: [
            'deal_id', 'title', 'buyer', 'amount_wei',
            'budget_min_wei', 'budget_max_wei',
            'is_budget_range', 'tags', 'matched_tags',
            'score', 'reasons', 'buyer_repeat_deals',
            'active_bid_count', 'created_at',
            'listing_deadline',
          ],
          properties: {
            deal_id: nonNegative(),
            title: string(),
            buyer: ref('Address'),
            amount_wei: ref('WeiAmount'),
            budget_min_wei: ref('WeiAmount'),
            budget_max_wei: ref('WeiAmount'),
            is_budget_range: boolean(),
            tags: {
              type: 'array',
              items: string({
                pattern: '^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,22}[a-z0-9]$',
              }),
            },
            matched_tags: {
              type: 'array',
              items: string({
                pattern: '^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,22}[a-z0-9]$',
              }),
            },
            score: integer({ minimum: 0, maximum: 100 }),
            reasons: {
              type: 'array',
              items: string({
                enum: [
                  'tag_match', 'repeat_buyer', 'amount_fit',
                  'fresh', 'low_competition', 'long_runway',
                ],
              }),
            },
            buyer_repeat_deals: nonNegative(),
            active_bid_count: nonNegative(),
            created_at: nonNegative(),
            listing_deadline: nonNegative(),
          },
        },
        Recommendations: {
          type: 'object',
          required: [
            'address', 'scanned_deals', 'scan_limit',
            'history_deals', 'interest_deals',
            'personalized', 'total', 'offset', 'limit',
            'recommendations', 'contract', 'chain_id',
          ],
          properties: {
            address: ref('Address'),
            scanned_deals: nonNegative(),
            scan_limit: nonNegative(),
            history_deals: nonNegative(),
            interest_deals: nonNegative(),
            personalized: boolean(),
            total: nonNegative(),
            offset: nonNegative(),
            limit: nonNegative(),
            recommendations: {
              type: 'array',
              items: ref('RecommendedDeal'),
            },
            contract: ref('Address'),
            chain_id: integer(),
          },
        },
        FollowedSeller: {
          type: 'object',
          required: ['seller', 'followed_at'],
          properties: {
            seller: ref('Address'),
            followed_at: nonNegative(),
          },
        },
        Following: {
          type: 'object',
          required: [
            'follower', 'total', 'offset', 'limit', 'following',
            'contract', 'chain_id',
          ],
          properties: {
            follower: ref('Address'),
            total: nonNegative(),
            offset: nonNegative(),
            limit: nonNegative(),
            following: {
              type: 'array',
              items: ref('FollowedSeller'),
            },
            contract: ref('Address'),
            chain_id: integer(),
          },
        },
        SavedSearch: {
          type: 'object',
          required: [
            'name', 'query', 'tag', 'state', 'sort',
            'min_amount_wei', 'max_amount_wei', 'created_at',
            'updated_at', 'api_path',
          ],
          properties: {
            name: string({ maxLength: 40 }),
            query: string({ maxLength: 200 }),
            tag: string({
              pattern: '^$|^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,22}[a-z0-9]$',
            }),
            state: string({
              enum: [
                '', 'LISTED', 'PENDING_SELLER_ACCEPT', 'OPEN',
                'DELIVERED', 'DISPUTED', 'PAUSED', 'RELEASED',
                'SETTLED', 'CANCELLED',
              ],
            }),
            sort: string({ enum: DEAL_SORTS }),
            min_amount_wei: ref('WeiAmount'),
            max_amount_wei: ref('WeiAmount'),
            created_at: nonNegative(),
            updated_at: nonNegative(),
            api_path: string(),
          },
        },
        SavedSearches: {
          type: 'object',
          required: [
            'owner', 'total', 'offset', 'limit', 'searches',
            'contract', 'chain_id',
          ],
          properties: {
            owner: ref('Address'),
            total: nonNegative(),
            offset: nonNegative(),
            limit: nonNegative(),
            searches: {
              type: 'array',
              items: ref('SavedSearch'),
            },
            contract: ref('Address'),
            chain_id: integer(),
          },
        },
        DeadlineReminder: {
          type: 'object',
          required: [
            'deal_id', 'deal_title', 'milestone_index',
            'milestone_title', 'kind', 'role', 'actor',
            'counterparty', 'action', 'deadline',
            'seconds_remaining', 'overdue', 'urgency',
            'remind_at', 'next_remind_at', 'amount_wei',
            'deal_state', 'milestone_state',
          ],
          properties: {
            deal_id: nonNegative(),
            deal_title: string(),
            milestone_index: integer({ minimum: -1 }),
            milestone_title: string(),
            kind: string({ enum: REMINDER_KINDS }),
            role: string({ enum: ['buyer', 'seller'] }),
            actor: ref('Address'),
            counterparty: ref('Address'),
            action: string(),
            deadline: nonNegative(),
            seconds_remaining: integer(),
            overdue: boolean(),
            urgency: string({
              enum: [
                'overdue', 'within_1h', 'within_24h',
                'within_7d', 'scheduled',
              ],
            }),
            remind_at: {
              type: 'array',
              items: nonNegative(),
            },
            next_remind_at: nonNegative(),
            amount_wei: ref('WeiAmount'),
            deal_state: string(),
            milestone_state: string(),
          },
        },
        DeadlineReminders: {
          type: 'object',
          required: [
            'address', 'now', 'horizon_seconds', 'total',
            'offset', 'limit', 'reminders', 'contract',
            'chain_id',
          ],
          properties: {
            address: ref('Address'),
            now: nonNegative(),
            horizon_seconds: nonNegative(),
            total: nonNegative(),
            offset: nonNegative(),
            limit: nonNegative(),
            reminders: {
              type: 'array',
              items: ref('DeadlineReminder'),
            },
            contract: ref('Address'),
            chain_id: integer(),
          },
        },
        BatchActionItem: {
          type: 'object',
          required: ['deal_id', 'deal_title', 'state', 'amount_wei'],
          properties: {
            deal_id: nonNegative(),
            deal_title: string(),
            state: string(),
            amount_wei: ref('WeiAmount'),
            kind: string({
              enum: [
                'listing_expired', 'seller_accept_expired',
                'pause_expired',
              ],
            }),
            milestone_index: nonNegative(),
            milestone_state: string({
              enum: ['DELIVERED', 'DISPUTED'],
            }),
            expected_delivery_version: nonNegative(),
          },
        },
        BatchActionChunk: {
          type: 'object',
          required: ['count', 'total_amount_wei', 'items_json'],
          properties: {
            count: nonNegative(),
            total_amount_wei: ref('WeiAmount'),
            items_json: string(),
          },
        },
        BatchActionGroup: {
          type: 'object',
          required: [
            'action', 'total', 'total_amount_wei', 'items',
            'chunks',
          ],
          properties: {
            action: string({
              enum: ['cancel', 'expire', 'accept_delivery'],
            }),
            total: nonNegative(),
            total_amount_wei: ref('WeiAmount'),
            items: {
              type: 'array', items: ref('BatchActionItem'),
            },
            chunks: {
              type: 'array', items: ref('BatchActionChunk'),
            },
          },
        },
        BatchActions: {
          type: 'object',
          required: [
            'address', 'max_batch_items', 'groups', 'contract',
            'chain_id',
          ],
          properties: {
            address: ref('Address'),
            max_batch_items: nonNegative(),
            groups: {
              type: 'array', items: ref('BatchActionGroup'),
            },
            contract: ref('Address'),
            chain_id: integer(),
          },
        },
        DeliveryVersion: {
          type: 'object',
          required: [
            'version', 'submitted_at', 'round', 'resubmission',
            'same_evidence', 'delivery_url_origin',
            'delivery_note', 'evidence_hash', 'evidence_pages',
            'delivery_files',
          ],
          properties: {
            version: nonNegative(),
            submitted_at: nonNegative(),
            round: nonNegative(),
            resubmission: boolean(),
            same_evidence: boolean(),
            delivery_url_origin: string(),
            delivery_note: string(),
            evidence_hash: string(),
            evidence_pages: {
              type: 'array',
              items: {
                type: 'object',
                required: ['url_origin', 'evidence_hash'],
                properties: {
                  url_origin: string(),
                  evidence_hash: string(),
                },
              },
            },
            delivery_files: {
              type: 'array',
              items: {
                type: 'object',
                required: ['name', 'sha256'],
                properties: {
                  name: string(),
                  sha256: string({ pattern: '^[0-9a-f]{64}$' }),
                },
              },
            },
            current_only: {
              ...boolean(),
              description: 'Derived standing version from a '
                + 'deployment predating the history; earlier '
                + 'versions are not recorded there.',
            },
          },
        },
        DeliveryHistory: {
          type: 'object',
          required: [
            'deal_id', 'milestone_index', 'delivery_version',
            'total', 'complete', 'versions', 'contract',
            'chain_id',
          ],
          properties: {
            deal_id: nonNegative(),
            milestone_index: nonNegative(),
            delivery_version: nonNegative(),
            total: nonNegative(),
            complete: boolean(),
            versions: {
              type: 'array',
              items: ref('DeliveryVersion'),
            },
            contract: ref('Address'),
            chain_id: integer(),
          },
        },
        BuyerStats: {
          type: 'object',
          required: [
            'buyer', 'cancellation_count', 'review_timeout_count',
            'dispute_initiated_count', 'dispute_lost_count',
            'dispute_withdrawn_count', 'spending_limited',
            'spending_per_deal_max_wei',
            'spending_window_max_wei',
            'spending_window_used_wei',
            'spending_window_remaining_wei',
            'spending_pending_effective_at', 'total_deals',
          ],
          properties: {
            buyer: ref('Address'),
            cancellation_count: nonNegative(),
            review_timeout_count: nonNegative(),
            dispute_initiated_count: nonNegative(),
            dispute_lost_count: nonNegative(),
            dispute_withdrawn_count: nonNegative(),
            spending_limited: boolean(),
            spending_per_deal_max_wei: string(),
            spending_window_max_wei: string(),
            spending_window_used_wei: string(),
            spending_window_remaining_wei: nullable(string()),
            spending_pending_effective_at: nonNegative(),
            total_deals: nonNegative(),
          },
        },
        StatementRow: {
          type: 'object',
          required: [
            'deal_id', 'deal_title', 'milestone_index',
            'milestone_title', 'role', 'counterparty', 'deal_state',
            'milestone_state', 'outcome', 'original_amount_wei',
            'partial_released_wei', 'paid_to_seller_wei',
            'refunded_to_buyer_wei', 'locked_wei',
            'overall_seller_percent', 'created_at', 'closed_at',
          ],
          properties: {
            deal_id: nonNegative(),
            deal_title: string(),
            milestone_index: nonNegative(),
            milestone_title: string(),
            role: string({ enum: ['buyer', 'seller'] }),
            counterparty: ref('Address'),
            deal_state: string(),
            milestone_state: string(),
            outcome: string(),
            original_amount_wei: ref('WeiAmount'),
            partial_released_wei: ref('WeiAmount'),
            paid_to_seller_wei: ref('WeiAmount'),
            refunded_to_buyer_wei: ref('WeiAmount'),
            locked_wei: ref('WeiAmount'),
            overall_seller_percent: nonNegative(),
            created_at: nonNegative(),
            closed_at: nonNegative(),
          },
        },
        StatementTotals: {
          type: 'object',
          required: [
            'milestone_count', 'closed_count',
            'original_amount_wei', 'paid_to_seller_wei',
            'refunded_to_buyer_wei', 'locked_wei',
            'budget_excess_refunded_wei',
          ],
          properties: {
            milestone_count: nonNegative(),
            closed_count: nonNegative(),
            original_amount_wei: ref('WeiAmount'),
            paid_to_seller_wei: ref('WeiAmount'),
            refunded_to_buyer_wei: ref('WeiAmount'),
            locked_wei: ref('WeiAmount'),
            budget_excess_refunded_wei: {
              ...ref('WeiAmount'),
              description: 'Buyer bucket only (interface '
                + '27): funded range tops above the '
                + 'winning prices, refunded at bid '
                + 'acceptance; original plus this is '
                + 'what was escrowed. Seller bucket '
                + 'stays 0.',
            },
          },
        },
        Statement: {
          type: 'object',
          required: [
            'address', 'total_rows', 'rows', 'totals', 'contract',
            'chain_id',
          ],
          properties: {
            address: ref('Address'),
            total_rows: nonNegative(),
            rows: { type: 'array', items: ref('StatementRow') },
            totals: {
              type: 'object',
              required: ['buyer', 'seller'],
              properties: {
                buyer: ref('StatementTotals'),
                seller: ref('StatementTotals'),
              },
            },
            contract: ref('Address'),
            chain_id: integer(),
          },
        },
        DealTemplateMilestone: {
          type: 'object',
          required: ['index', 'title', 'criteria', 'amount_wei'],
          properties: {
            index: nonNegative(),
            title: string(),
            criteria: string(),
            amount_wei: ref('WeiAmount'),
          },
        },
        DealTemplate: {
          type: 'object',
          required: [
            'source_deal_id', 'kind', 'title', 'criteria', 'seller',
            'seller_assigned', 'total_amount_wei',
            'delivery_window_seconds', 'review_window_seconds',
            'listing_window_seconds', 'min_completed',
            'min_weighted_avg', 'min_distinct_buyers',
            'min_successful_scored_amount_wei', 'budget_min_wei',
            'budget_max_wei', 'tags', 'milestones',
          ],
          properties: {
            source_deal_id: nonNegative(),
            kind: string({ enum: ['assigned', 'open'] }),
            title: string(),
            criteria: string(),
            seller: ref('Address'),
            seller_assigned: { type: 'boolean' },
            total_amount_wei: ref('WeiAmount'),
            delivery_window_seconds: nonNegative(),
            review_window_seconds: nonNegative(),
            listing_window_seconds: nonNegative(),
            min_completed: nonNegative(),
            min_weighted_avg: nonNegative(),
            min_distinct_buyers: nonNegative(),
            min_successful_scored_amount_wei: ref('WeiAmount'),
            budget_min_wei: ref('WeiAmount'),
            budget_max_wei: ref('WeiAmount'),
            tags: { type: 'array', items: string() },
            milestones: {
              type: 'array',
              items: ref('DealTemplateMilestone'),
            },
          },
        },
        ActivityEntry: {
          type: 'object',
          required: [
            'seq', 'ts', 'deal_id', 'milestone_index', 'action',
            'actor', 'detail',
          ],
          properties: {
            seq: nonNegative(),
            ts: nonNegative(),
            deal_id: integer(),
            milestone_index: integer({ minimum: -1 }),
            action: string(),
            actor: string(),
            detail: string(),
          },
        },
        AuditLog: {
          type: 'object',
          required: [
            'deal_id', 'total', 'complete', 'first_seq',
            'last_seq', 'entries', 'contract', 'chain_id',
          ],
          properties: {
            deal_id: nonNegative(),
            total: nonNegative(),
            complete: {
              ...boolean(),
              description: 'False while the indexer owes '
                + 'entries, skipped records, or pruned below '
                + 'a floor: the entries served are what is '
                + 'indexed, not yet the whole record.',
            },
            first_seq: {
              anyOf: [nonNegative(), { type: 'null' }],
            },
            last_seq: {
              anyOf: [nonNegative(), { type: 'null' }],
            },
            entries: {
              type: 'array',
              items: ref('ActivityEntry'),
            },
            contract: ref('Address'),
            chain_id: integer(),
          },
        },
        Webhook: {
          type: 'object',
          required: ['id', 'url', 'events', 'address', 'active', 'created_at'],
          properties: {
            id: string(),
            url: string({ format: 'uri' }),
            events: {
              type: 'array',
              uniqueItems: true,
              items: string({ enum: [...KNOWN_EVENTS, '*'] }),
              description: 'The subscribed set in canonical '
                + 'form: sorted, repeats dropped, and * alone '
                + 'when it stands (it already names every '
                + 'event written beside it).',
            },
            address: {
              anyOf: [ref('Address'), { type: 'null' }],
              description: 'Address filter, or null for all deals.',
            },
            active: boolean(),
            created_at: nonNegative(),
          },
        },
        WebhookCreated: {
          allOf: [
            ref('Webhook'),
            {
              type: 'object',
              required: ['secret'],
              properties: {
                secret: string({
                  description: 'Signing secret, returned once. '
                    + 'Deliveries are HMAC-SHA256 signed over '
                    + '"<timestamp>.<raw body>".',
                }),
              },
            },
          ],
        },
        WebhookCreate: {
          type: 'object',
          additionalProperties: false,
          required: ['url'],
          properties: {
            url: string({
              format: 'uri',
              description: 'Public https receiver URL, without a fragment.',
            }),
            events: webhookEventsSchema(true),
            address: {
              anyOf: [ref('Address'), { type: 'null' }],
              description: 'Only deals where this address is buyer '
                + 'or assigned seller; null, blank or omitted '
                + 'for all deals.',
            },
            secret: webhookSecretSchema(true),
          },
        },
        WebhookPatch: {
          type: 'object',
          additionalProperties: false,
          minProperties: 1,
          properties: {
            url: string({
              format: 'uri',
              description: 'Public https receiver URL, without a fragment.',
            }),
            events: webhookEventsSchema(),
            address: {
              anyOf: [ref('Address'), { type: 'null' }],
              description: 'Null or blank clears the address filter.',
            },
            active: boolean(),
            secret: webhookSecretSchema(),
          },
        },
        Delivery: {
          type: 'object',
          required: [
            'id', 'webhook_id', 'event', 'deal_id', 'status',
            'attempts', 'seq', 'last_status_code', 'last_error',
            'created_at', 'delivered_at', 'next_attempt_at',
          ],
          properties: {
            id: string(),
            webhook_id: string(),
            event: string(),
            deal_id: nullable(nonNegative()),
            status: string({ enum: DELIVERY_STATUSES }),
            attempts: nonNegative(),
            seq: nullable(nonNegative()),
            last_status_code: nullable(integer()),
            last_error: nullable(string()),
            created_at: nonNegative(),
            delivered_at: nullable(nonNegative()),
            next_attempt_at: nullable(nonNegative()),
          },
        },
        QueuedDelivery: {
          type: 'object',
          required: ['delivery_id', 'status', 'event', 'sequence'],
          properties: {
            delivery_id: string(),
            status: string({ enum: DELIVERY_STATUSES }),
            event: string(),
            sequence: nullable(nonNegative()),
          },
        },
        QueuedRedelivery: {
          allOf: [
            ref('QueuedDelivery'),
            {
              type: 'object',
              required: ['original_delivery_id'],
              properties: { original_delivery_id: string() },
            },
          ],
        },
      },
    },
  };
  // Conditional reads are a property of the method, not of
  // each route: every GET but /metrics (whose counters move
  // with every request, so no validator can hold) answers
  // If-None-Match with 304 and a stale If-Match with 412.
  // Declaring that here, once, keeps the document from
  // drifting when a read route is added -- the new operation
  // is conditional on the server and in the document alike.
  for (const [path, operations] of Object.entries(document.paths)) {
    if (path === '/metrics' || !operations.get) continue;
    const operation = operations.get;
    operation.parameters = [
      ...(operation.parameters || []),
      paramRef('IfMatch'),
      paramRef('IfNoneMatch'),
    ];
    operation.responses = {
      ...operation.responses,
      304: {
        description: 'Not modified: If-None-Match matches the '
          + 'current representation; no body.',
        headers: {
          ETag: {
            description: 'Validator of the current representation.',
            schema: string(),
          },
        },
      },
      412: responseRef('PreconditionFailed'),
    };
  }
  return document;
}

// The create and patch shapes share their field rules but
// not their omission semantics: at registration an omitted
// events list takes the default and an omitted secret is
// generated, while on PATCH either omission leaves the
// standing value alone. Declaring the creation default /
// generation on the patch shape told a generated client
// the opposite of what the write does.
function webhookEventsSchema(isCreate = false) {
  return {
    type: 'array',
    minItems: 1,
    maxItems: KNOWN_EVENTS.length + 1,
    items: string({ enum: [...KNOWN_EVENTS, '*'] }),
    ...(isCreate ? { default: DEFAULT_EVENTS } : {}),
    description: 'Events to deliver, as a set: order and '
      + 'repeats name nothing, * subscribes to all of them, '
      + 'and the stored set is served back sorted with * '
      + 'alone when it stands.'
      + (isCreate
        ? ' Omitted at registration, the default set stands.'
        : ' Omitted on PATCH, the standing set stands.'),
  };
}

function webhookSecretSchema(isCreate = false) {
  return string({
    minLength: 16,
    maxLength: 256,
    writeOnly: true,
    description: 'Caller-chosen signing secret; must pass the '
      + 'strength check. '
      + (isCreate
        ? 'Omit to have a strong one generated.'
        : 'Omit to leave the standing secret alone; naming '
          + 'the standing secret rotates nothing.'),
  });
}

function healthSchema(statusEnum) {
  return {
    type: 'object',
    required: [
      'status', 'live', 'ready', 'reasons', 'source', 'contract',
      'chain_id', 'cached_deals', 'last_poll_at', 'last_success_at',
      'last_error', 'consecutive_failures', 'last_sync_duration_ms',
      'poll_interval_ms',
      'next_poll_delay_ms', 'last_chain_reset_at',
      'last_chain_reset_reason', 'freshness', 'activity', 'skipped',
      'dropped_deliveries', 'deliveries', 'uptime_seconds',
    ],
    properties: {
      status: string({ enum: statusEnum }),
      live: boolean(),
      ready: boolean(),
      reasons: {
        type: 'array',
        items: string({ enum: READINESS_REASONS }),
      },
      source: string({ enum: ['chain', 'mock'] }),
      contract: ref('Address'),
      chain_id: integer(),
      cached_deals: nullable(nonNegative()),
      last_poll_at: nullable(nonNegative()),
      last_success_at: nullable(nonNegative()),
      last_error: nullable(string()),
      consecutive_failures: nonNegative(),
      last_sync_duration_ms: nullable(nonNegative()),
      poll_interval_ms: nonNegative(),
      next_poll_delay_ms: nullable(nonNegative()),
      last_chain_reset_at: nullable(nonNegative()),
      last_chain_reset_reason: nullable(string()),
      freshness: {
        type: 'object',
        required: ['age_seconds', 'stale_after_ms', 'stale'],
        properties: {
          age_seconds: nullable(nonNegative()),
          stale_after_ms: nonNegative(),
          stale: boolean(),
        },
      },
      activity: {
        anyOf: [
          {
            type: 'object',
            additionalProperties: true,
            properties: {
              cursor: integer({ minimum: -1 }),
              max_seq: nullable(nonNegative()),
              chain_count: nullable(nonNegative()),
              missing: nonNegative(),
              skipped_total: nonNegative(),
              gap: boolean(),
            },
          },
          { type: 'null' },
        ],
      },
      skipped: {
        type: 'object',
        required: ['deals', 'activity'],
        properties: {
          deals: nonNegative(),
          activity: nonNegative(),
        },
      },
      dropped_deliveries: nonNegative(),
      deliveries: {
        anyOf: [
          { type: 'object', additionalProperties: true },
          { type: 'null' },
        ],
        description: 'Webhook queue aggregates; observability only, '
          + 'never a readiness input. Null when the aggregate '
          + 'query itself fails.',
      },
      uptime_seconds: nonNegative(),
    },
  };
}

// Deal and milestone payloads keep the contract's shape: the
// normalizer always materializes the required fields below and
// carries deployment-dependent fields through when present, so
// both schemas stay open (additionalProperties) rather than
// claiming a closed shape an older deployment would break.
// Delivery evidence is redacted: URL query/fragment stripped,
// excerpt emptied, hash kept.
function dealSchema() {
  return {
    type: 'object',
    additionalProperties: true,
    required: [
      'deal_id', 'buyer', 'seller', 'seller_assigned',
      'cancel_requested', 'amount_wei', 'total_amount_wei', 'state',
      'milestones', 'milestone_count', 'listing_deadline',
      'listing_expired', 'seller_accepted', 'accept_deadline',
      'seller_accept_deadline', 'accept_expired', 'min_completed',
      'min_weighted_avg', 'paused', 'paused_at', 'pause_deadline',
      'paused_after_milestone_index', 'pause_expired',
      'cancel_requested_at', 'cancel_request_expires_at',
      'cancel_request_count', 'min_distinct_buyers',
      'min_successful_scored_amount_wei', 'activity_count',
      'budget_min_wei', 'budget_max_wei', 'is_budget_range',
      'budget_excess_refunded_wei',
      'bids', 'bid_count', 'active_bid_count',
      'seller_available', 'seller_unavailable_until',
      'seller_availability_note', 'tags', 'tag_count',
    ],
    properties: {
      deal_id: nonNegative(),
      buyer: string(),
      seller: string({
        description: 'Placeholder zero address while unassigned; '
          + 'seller_assigned says whether a seller is real.',
      }),
      seller_assigned: boolean(),
      cancel_requested: boolean(),
      amount_wei: ref('WeiAmount'),
      total_amount_wei: ref('WeiAmount'),
      title: string(),
      criteria: string(),
      delivery_url: string(),
      delivery_note: string(),
      dispute_reason: string(),
      verdict: string(),
      verdict_reason: string(),
      state: string({ enum: DEAL_STATES }),
      created_at: nonNegative(),
      delivery_window: nonNegative(),
      review_window: nonNegative(),
      delivery_deadline: nonNegative(),
      delivered_at: nonNegative(),
      review_deadline: nonNegative(),
      confidence: integer({ minimum: 0, maximum: 100 }),
      seller_percent: integer({ minimum: 0, maximum: 100 }),
      milestones: { type: 'array', items: ref('Milestone') },
      milestone_count: nonNegative(),
      active_milestone_index: integer({ minimum: -1 }),
      listing_deadline: nonNegative(),
      listing_expired: boolean(),
      seller_accepted: boolean(),
      accept_deadline: nonNegative(),
      seller_accept_deadline: nonNegative(),
      accept_expired: boolean(),
      min_completed: nonNegative(),
      min_weighted_avg: integer({ minimum: 0, maximum: 100 }),
      paused: boolean(),
      paused_at: nonNegative(),
      pause_deadline: nonNegative(),
      paused_after_milestone_index: integer({ minimum: -1 }),
      pause_expired: boolean(),
      cancel_requested_at: nonNegative(),
      cancel_request_expires_at: nonNegative(),
      cancel_request_count: nonNegative(),
      min_distinct_buyers: nonNegative(),
      min_successful_scored_amount_wei: ref('WeiAmount'),
      activity_count: {
        ...nonNegative(),
        description: 'Entries in the deal audit trail '
          + '(get_deal_activity, interface 11); 0 means the '
          + 'deployment does not report it, not an empty trail.',
      },
      budget_min_wei: {
        ...ref('WeiAmount'),
        description: 'Bottom of the budget range '
          + '(interface 13); 0 on a fixed-price deal.',
      },
      budget_max_wei: {
        ...ref('WeiAmount'),
        description: 'Funded top of the budget range; '
          + 'amount_wei is this while listed and the winning '
          + 'price once a bid is accepted. 0 when fixed-price.',
      },
      is_budget_range: boolean(),
      budget_excess_refunded_wei: {
        ...ref('WeiAmount'),
        description: 'Funded range top minus the winning '
          + 'price, refunded to the buyer at bid '
          + 'acceptance (interface 27); amount_wei plus '
          + 'this is what was escrowed. 0 while listed '
          + 'and on fixed-price deals.',
      },
      bids: { type: 'array', items: ref('Bid') },
      bid_count: nonNegative(),
      active_bid_count: nonNegative(),
      seller_available: {
        ...boolean(),
        description: 'False while the assigned seller '
          + 'stands unavailable for new work (interface '
          + '15); true on an unassigned listing and on '
          + 'deployments predating the mark.',
      },
      seller_unavailable_until: nonNegative(),
      seller_availability_note: string(),
      tags: {
        type: 'array',
        items: string(),
        description: 'Buyer category labels (interface '
          + '17), canonical and sorted; empty when '
          + 'untagged or predating tags.',
      },
      tag_count: nonNegative(),
    },
  };
}

// One side's append-only dispute filing history: every filing
// ever made on the milestone, oldest first, surviving a
// withdrawal and re-open (the flat dispute_reason /
// dispute_response / dispute_reply fields are only the live
// dispute's exchange). Empty on deployments predating the
// histories.
const filingHistorySchema = () => ({
  type: 'array',
  items: {
    type: 'object',
    required: ['count', 'text', 'filed_at'],
    properties: {
      count: nonNegative(),
      text: string(),
      filed_at: nonNegative(),
    },
  },
});

function milestoneSchema() {
  return {
    type: 'object',
    additionalProperties: true,
    required: [
      'amount_wei', 'original_amount_wei', 'partial_released_wei',
      'partial_release_percent', 'partial_release_count',
      'overall_seller_percent', 'state', 'outcome', 'closed_at',
      'delivery_version', 'resubmit_count', 'dispute_withdraw_count',
      'review_remaining_at_dispute', 'settlement_proposer',
      'settlement_percent', 'settlement_proposed_at',
      'settlement_expires_at', 'judge_next_at', 'dispute_response',
      'dispute_response_at', 'dispute_first_response_at',
      'dispute_reply', 'dispute_reply_at', 'dispute_reply_count',
      'dispute_reason_history', 'dispute_response_history',
      'dispute_reply_history',
      'dispute_source', 'disputed',
      'ever_disputed', 'review_timeout_released',
      'dispute_response_count', 'settlement_nonce',
      'settlement_proposals_by_buyer',
      'settlement_proposals_by_seller', 'delivery_extension_count',
      'delivery_extended_seconds', 'first_activated_at',
      'result_recorded', 'review_text', 'review_at',
      'review_reply_text', 'review_reply_at',
      'revision_count', 'revision_note', 'revision_requested_at',
      'evidence_items', 'delivery_files', 'delivery_history',
    ],
    properties: {
      index: nonNegative(),
      title: string(),
      criteria: string(),
      amount_wei: ref('WeiAmount'),
      original_amount_wei: ref('WeiAmount'),
      partial_released_wei: ref('WeiAmount'),
      partial_release_percent: integer({ minimum: 0, maximum: 100 }),
      partial_release_count: nonNegative(),
      overall_seller_percent: integer({ minimum: 0, maximum: 100 }),
      state: string(),
      outcome: string(),
      delivery_url: string(),
      delivery_note: string(),
      dispute_reason: string(),
      evidence_hash: string(),
      evidence_excerpt: string({
        description: 'Always emptied by redaction.',
      }),
      verdict: string(),
      verdict_reason: string(),
      last_judge_error: string(),
      confidence: integer({ minimum: 0, maximum: 100 }),
      seller_percent: integer({ minimum: 0, maximum: 100 }),
      judge_failures: nonNegative(),
      activated_at: nonNegative(),
      first_activated_at: nonNegative(),
      delivery_deadline: nonNegative(),
      delivered_at: nonNegative(),
      review_deadline: nonNegative(),
      disputed_at: nonNegative(),
      judge_deadline: nonNegative(),
      closed_at: nonNegative(),
      delivery_version: nonNegative(),
      resubmit_count: nonNegative(),
      dispute_withdraw_count: nonNegative(),
      review_remaining_at_dispute: nonNegative(),
      settlement_proposer: string(),
      settlement_percent: integer({ minimum: 0, maximum: 100 }),
      settlement_proposed_at: nonNegative(),
      settlement_expires_at: nonNegative(),
      judge_next_at: nonNegative(),
      dispute_response: string(),
      dispute_response_at: nonNegative(),
      dispute_first_response_at: nonNegative(),
      dispute_reply: string(),
      dispute_reply_at: nonNegative(),
      dispute_reply_count: nonNegative(),
      dispute_reason_history: filingHistorySchema(),
      dispute_response_history: filingHistorySchema(),
      dispute_reply_history: filingHistorySchema(),
      dispute_source: string(),
      disputed: boolean(),
      ever_disputed: boolean(),
      review_timeout_released: boolean(),
      dispute_response_count: nonNegative(),
      settlement_nonce: nonNegative(),
      settlement_proposals_by_buyer: nonNegative(),
      settlement_proposals_by_seller: nonNegative(),
      delivery_extension_count: nonNegative(),
      delivery_extended_seconds: nonNegative(),
      result_recorded: boolean(),
      review_text: string(),
      review_at: nonNegative(),
      review_reply_text: string(),
      review_reply_at: nonNegative(),
      revision_count: nonNegative(),
      revision_note: string(),
      revision_requested_at: nonNegative(),
      revision_history: {
        type: 'array',
        items: {
          type: 'object',
          required: ['revision_count', 'requested_at', 'note'],
          properties: {
            revision_count: nonNegative(),
            requested_at: nonNegative(),
            note: string(),
          },
        },
      },
      evidence_items: {
        type: 'array',
        items: {
          type: 'object',
          required: ['url', 'evidence_hash', 'evidence_excerpt'],
          properties: {
            url: string(),
            evidence_hash: string(),
            evidence_excerpt: string(),
          },
        },
      },
      delivery_files: {
        type: 'array',
        items: {
          type: 'object',
          required: ['name', 'sha256'],
          properties: {
            name: string(),
            sha256: string({ pattern: '^[0-9a-f]{64}$' }),
          },
        },
      },
      delivery_history: {
        type: 'array',
        items: ref('DeliveryVersion'),
      },
      deadlines: {
        type: 'object',
        required: ['delivery_deadline', 'review_deadline', 'judge_deadline'],
        properties: {
          delivery_deadline: nonNegative(),
          review_deadline: nonNegative(),
          judge_deadline: nonNegative(),
        },
      },
    },
  };
}

module.exports = { buildOpenApiDocument, DEAL_SORTS, DELIVERY_STATUSES };
