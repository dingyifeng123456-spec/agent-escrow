// agent-escrow CLI: JSON in, JSON out, safe by default.
//
//   - read commands need no key;
//   - write commands print the exact plan and send nothing unless
//     --yes is given; --dry-run prints the plan explicitly;
//   - the private key comes from AGENT_ESCROW_PRIVATE_KEY (or
//     PRIVATE_KEY) in the environment, never from an argument.

import {
  closeSync, openSync, readFileSync, readSync, writeFileSync,
} from 'node:fs';

import {
  AgentEscrowClient,
  AgentEscrowError,
  createAgentEscrowClient,
  checkAddress,
  LIMITS,
  sanitizeErrorMessage,
  buildDealTemplate,
  statementToCsv,
  auditLogToCsv,
  remindersToIcs,
  normalizePriceGuidanceTag,
  suggestName,
  templateCreateInput,
  weiToGen,
} from './index.js';

// Single source of truth: the version --version prints is the
// package version, never a second copy that can drift.
export const VERSION = (() => {
  try {
    return JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    ).version || 'unknown';
  } catch {
    return 'unknown';
  }
})();

export const HELP = `agent-escrow — Agent Escrow contract client

Usage:
  agent-escrow <command> [options]
  agent-escrow <command> --help    options for one command
  agent-escrow help <command>      same, spelled out
  agent-escrow --version           print the version (also -v)

Read commands (no key needed):
  stats
  deal --deal-id N
  template --deal-id N [--mode assigned|open] [--seller 0x...]
         (reusable terms of a deal, plus the create input a
         repeat deal / re-posted listing prefills from)
  delivery-history --deal-id N [--milestone-index N]
         (every landed delivery version of one milestone,
         oldest first; origins and hashes only)
  audit-log --deal-id N [--format json|csv] [--out PATH]
         (every activity entry naming the deal, oldest
         first: the complete audit trail export)
  bids --deal-id N [--offset N] [--limit 1-100]
         (bid book of a budget-range listing: every bid
         with its status, standing count and price bounds)
  deals [--offset N] [--limit 1-100]
  open [--offset N] [--limit 1-100]
  user-deals --address 0x... [--offset N] [--limit 1-100]
  seller --address 0x...
  reviews --address 0x... [--offset N] [--limit 1-100]
         (written buyer reviews of a seller, newest first,
         with the recorded outcome beside each)
  following --address 0x... [--offset N] [--limit 1-100]
         (saved sellers the address follows, newest first)
  availability --address 0x...
         (whether the seller is open to new work, and the
         return date and note while they are away)
  spending-limits --address 0x...
         (the buyer's per-deal and rolling-24-hour spending
         caps, window usage, and any pending raise)
  tags --deal-id N
         (the buyer's category tags on the deal: up to five
         canonical labels a board filters by)
  saved-searches --address 0x... [--offset N] [--limit 1-100]
         (named board searches the address keeps,
         newest-updated first, each with the api_path that
         runs it)
  price-guidance [--tag TAG]
         (typical rate for a category tag, or the whole
         board: successfully-completed-deal sample
         statistics, with a suggested amount once the
         sample is large enough)
  recommended --address 0x... [--offset N] [--limit 1-100]
         (live listings ranked for the seller address,
         scored out of 100 with reasons: tag history,
         repeat buyers, typical amount, freshness,
         competition and runway)
  reminders --address 0x... [--format json|ics]
         [--horizon-seconds N] [--offset N] [--limit 1-100]
         [--out PATH]
         (deadline reminder schedule, soonest first, with
         7-day / 1-day / 1-hour reminder instants; ics is a
         calendar file with an alarm at each lead)
  batch-actions --address 0x... [--action cancel|expire|accept_delivery]
         (deals grouped by the bulk action each is eligible
         for, chunked ready for the batch write below)
  buyer --address 0x...
  claimable --address 0x...
  statement --address 0x... [--format json|csv] [--role all|buyer|seller]
         [--created-from TS] [--created-to TS] [--out PATH]
  activity [--offset N] [--limit 1-100]

Write commands (print a plan; add --yes to send):
  create --seller 0x... --title T --criteria C --amount-gen 0.1
         (or --amount-wei N) [--delivery-window 7d] [--review-window 3d]
  create-milestones --seller 0x... --title T --criteria C
         --milestones '[{"title":"Draft","criteria":"...","amountGen":"0.05"}]'
         [--amount-gen 0.1 | --amount-wei N]
         (optional total the milestones must add up to)
  create-open --title T --criteria C --milestones '[...]'
         [--listing-window 30d] [--min-completed N]
         [--min-weighted-avg N] [--min-distinct-buyers N]
         [--min-successful-wei N]
  create-open --title T --criteria C --amount-gen 0.2
         (single payment: no --milestones, one milestone under
         the deal title and criteria)
         [--budget-min-gen 0.1 | --budget-min-wei N]
         (budget range: --amount-gen funds the top, sellers
         bid inside the range, you accept one bid)
  accept-open|accept|reject|continue|terminate|cancel|
  request-cancel|withdraw-cancel|approve-cancel|abandon|
  expire-listing|expire-seller-accept|expire-pause --deal-id N
  extend --deal-id N [--milestone-index N] --extension 3d
  extend-review --deal-id N [--milestone-index N] --extension 1d
  deliver --deal-id N [--milestone-index N] --url https://... [--note T]
         [--extra-url https://...]... [--file name:sha256]...
         (extra evidence pages / file commitments; either flag
         switches the call to submit_delivery_with_evidence)
  accept-delivery --deal-id N [--milestone-index N] --delivery-version N
  release-partial --deal-id N [--milestone-index N]
         --seller-percent 1-99 --delivery-version N
  revise --deal-id N [--milestone-index N] --note T --delivery-version N
  dispute --deal-id N [--milestone-index N] --reason T --delivery-version N
  respond --deal-id N [--milestone-index N] --response T
  reply-dispute --deal-id N [--milestone-index N] --reply T
  leave-review --deal-id N [--milestone-index N] --text T
  reply-review --deal-id N [--milestone-index N] --reply T
  withdraw-dispute|revoke-settlement|judge|claim-timeout
         --deal-id N [--milestone-index N]
  propose-settlement --deal-id N [--milestone-index N] --seller-percent N
  accept-settlement --deal-id N [--milestone-index N]
         --expected-percent N --expected-nonce N
  withdraw-payments --payee 0x...
  follow|unfollow --seller 0x...
         (save / unsave a seller for repeat hiring; a public
         bookmark that moves no reputation number)
  set-availability (--for 7d | --until 2027-01-20T00:00:00Z)
         [--note T]
         (mark yourself unavailable for new work until the
         return date; deals already accepted keep running)
  clear-availability
         (reopen for new work before the return date)
  set-spending-limits [--per-deal-gen N | --per-deal-wei N]
         [--window-gen N | --window-wei N]
         (cap your own funded spending; an absent dimension
         is uncapped, lowering lands at once, raising pends
         24 hours)
  clear-spending-limits
         (remove both caps; the removal pends 24 hours)
  set-tags --deal-id N --tags web-design,logo
         (classify your live deal with up to five category
         tags; --tags '' clears them)
  save-search --name T [--query T] [--tag web-design]
         [--state LISTED] [--sort newest|oldest|amount_desc|
         amount_asc|ending_soon] [--min-gen N | --min-wei N]
         [--max-gen N | --max-wei N]
         (save or revise a named board search; at least one
         criterion, saving under a standing name revises it)
  delete-search --name T
         (remove one of your saved searches by name)
  bid --deal-id N --amount-gen 0.15 [--note T]
         (place or revise your bid inside a budget range;
         the note is a public pitch)
  withdraw-bid --deal-id N
  accept-bid --deal-id N --seller 0x...
         --expected-amount-gen X --expected-bid-revision N
         (buyer picks that seller's standing bid at the
         exact price/revision read; the unspent remainder
         of the range refunds)
  reject-bid --deal-id N --seller 0x...
         --expected-amount-gen X --expected-bid-revision N
         (buyer declines that seller's standing bid at the
         exact price/revision read, freeing its slot; the
         seller may bid again while the listing is live)
  batch --action cancel|expire --deal-ids 1,2,3
  batch --action accept_delivery --items '[{"dealId":1,"milestoneIndex":0,"expectedDeliveryVersion":1}]'
         (one housekeeping action over up to 20 deals in
         one transaction, best-effort per deal: ineligible
         deals report a reason, the rest still settle)

Global options:
  --contract 0x...     contract address (env AGENT_ESCROW_CONTRACT;
                       defaults to the Studio Next deployment on
                       studio-next, required on clarke, which has
                       no known deployment)
  --network NAME       studio-next (default) or clarke
                       (env AGENT_ESCROW_NETWORK)
  --rpc URL            RPC endpoint override (env AGENT_ESCROW_RPC_URL)
  --dry-run            write commands: print the plan, send nothing
  --yes                write commands: actually sign and send
  --no-wait            write commands: do not wait for finalization
                       after sending (an error on read commands)
  --timeout-ms N       whole-call deadline in milliseconds for
                       reads and sent writes
                       (env AGENT_ESCROW_TIMEOUT_MS)
  --read-retries N     retries after a transient read failure,
                       0-10, default 2 (read commands only;
                       env AGENT_ESCROW_READ_RETRIES; writes
                       are never retried automatically)
  --all                paged read commands (deals, open,
                       user-deals, activity): fetch every page
                       instead of one --limit-sized page
  --compact            print JSON on one line instead of
                       indented (for piping / log lines)
  --help, -h           this text, or one command's options when
                       given after a command
  --version, -v        print the version and exit

Options accept --flag value and --flag=value spellings.

Environment:
  AGENT_ESCROW_CONTRACT, AGENT_ESCROW_NETWORK,
  AGENT_ESCROW_RPC_URL defaults for --contract / --network / --rpc
  AGENT_ESCROW_TIMEOUT_MS, AGENT_ESCROW_READ_RETRIES
                       defaults for --timeout-ms / --read-retries
  AGENT_ESCROW_PRIVATE_KEY (or PRIVATE_KEY)
                       signer key for --yes writes; never pass keys
                       as arguments

Output is JSON on stdout; errors are JSON on stderr. The
exceptions are "statement --format csv",
"audit-log --format csv" and "reminders --format ics"
without --out, which print the file itself so it can be
piped to a file.
--compact makes both single-line. Exit 2 is a
usage error (unknown command or option, a missing or malformed
value); exit 1 is an execution failure (the command was well
formed but could not be carried out).
A sent write prints "broadcast: <hash>" to stderr as soon as the
hash exists, before the finalization wait.
A sent write reports succeeded/executionResult from the verified
execution result, not from finalization alone; a broadcast
transaction whose outcome is failed or unconfirmed exits 1 with
its hash in the error JSON -- track it, do not resend blindly.
`;

const READ_COMMANDS = new Set([
  'stats', 'deal', 'deals', 'open', 'user-deals', 'seller', 'buyer',
  'claimable', 'statement', 'template', 'reviews', 'activity',
  'delivery-history', 'following', 'audit-log', 'reminders',
  'bids', 'batch-actions', 'availability', 'spending-limits',
  'tags', 'saved-searches', 'price-guidance', 'recommended',
]);

const SIMPLE_WRITES = {
  'accept-open': 'acceptOpenDeal',
  accept: 'acceptDeal',
  reject: 'rejectDeal',
  continue: 'continueDeal',
  terminate: 'terminateDeal',
  cancel: 'cancelDeal',
  'request-cancel': 'requestCancel',
  'withdraw-cancel': 'withdrawCancelRequest',
  'approve-cancel': 'approveCancel',
  abandon: 'sellerAbandon',
  'expire-listing': 'expireListing',
  'expire-seller-accept': 'expireSellerAccept',
  'expire-pause': 'expirePause',
  'withdraw-bid': 'withdrawBid',
};

const MILESTONE_WRITES = {
  'withdraw-dispute': 'withdrawDispute',
  'revoke-settlement': 'revokeSettlement',
  judge: 'judgeDelivery',
  'claim-timeout': 'claimTimeout',
};

const BOOLEAN_FLAGS = new Set([
  'yes', 'dry-run', 'no-wait', 'help', 'version', 'all', 'compact',
]);
// Flags that collect a list instead of refusing a second use.
const REPEATABLE_FLAGS = new Set(['extra-url', 'file']);

// Caller-supplied command/option/token text echoed into a
// usage error, bounded like the SDK's echoName: identifying
// the typo never needs republishing a 100k-character token
// into the error JSON a caller logs.
function echoName(value) {
  const text = String(value).replace(/[\u0000-\u001f\u007f]+/g, ' ');
  if (text.length <= 64) return text;
  // Never split a surrogate pair: a lone half in the error
  // JSON is an unpaired escape downstream parsers choke on.
  let cut = 61;
  const code = text.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  return `${text.slice(0, cut)}...`;
}

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  // Null-prototype: flag names are caller-controlled, so
  // --constructor / --toString / --__proto__ must be ordinary
  // (unknown) options, not inherited Object.prototype members
  // that look "already given" or swallow the assignment.
  const options = Object.create(null);
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    // The two short flags: -h / -v after a command mean the
    // same as --help / --version.
    if (token === '-h' || token === '-v') {
      const name = token === '-h' ? 'help' : 'version';
      if (options[name] !== undefined) {
        throw new AgentEscrowError(`--${echoName(name)} was given twice`, 'bad_args');
      }
      options[name] = true;
      continue;
    }
    if (!token.startsWith('--')) {
      throw new AgentEscrowError(`unexpected argument "${echoName(token)}"`, 'bad_args');
    }
    // --flag=value and --flag value are the same option. The
    // equals form is also how a value that itself starts with
    // -- (a title, a note) is passed, and --flag= is an
    // explicit empty value, judged by the option's own rules.
    const equals = token.indexOf('=', 2);
    const name = equals === -1 ? token.slice(2) : token.slice(2, equals);
    const inlineValue = equals === -1 ? undefined : token.slice(equals + 1);
    if (!name) {
      throw new AgentEscrowError(`unexpected argument "${echoName(token)}"`, 'bad_args');
    }
    if (BOOLEAN_FLAGS.has(name)) {
      if (options[name] !== undefined) {
        throw new AgentEscrowError(`--${echoName(name)} was given twice`, 'bad_args');
      }
      if (inlineValue === undefined || inlineValue === 'true') {
        options[name] = true;
      } else if (inlineValue === 'false') {
        options[name] = false;
      } else {
        throw new AgentEscrowError(
          `--${echoName(name)} is a boolean flag; use --${echoName(name)}, --${echoName(name)}=true or --${echoName(name)}=false`,
          'bad_args',
        );
      }
      continue;
    }
    let value = inlineValue;
    if (value === undefined) {
      value = rest[i + 1];
      if (value === undefined || value.startsWith('--')) {
        // A mistyped flag at the end of the line (or before
        // another flag) is an unknown option first: naming
        // it "needs a value" sends the caller to append a
        // value to a flag that does not exist, and only then
        // learn the real problem (gh reports the unknown
        // flag, with the suggestion). checkOptions is the
        // same judgement run() applies after parsing; a
        // known flag still reports its missing value.
        checkOptions(command, { [name]: '' });
        throw new AgentEscrowError(`--${echoName(name)} needs a value`, 'bad_args');
      }
      i += 1;
    }
    if (REPEATABLE_FLAGS.has(name)) {
      if (options[name] === undefined) options[name] = [];
      options[name].push(value);
    } else {
      if (options[name] !== undefined) {
        throw new AgentEscrowError(`--${echoName(name)} was given twice`, 'bad_args');
      }
      options[name] = value;
    }
  }
  return { command, options };
}

// --timeout-ms: strict decimal digits, the same range the SDK
// accepts for timeoutMs. Validated even where it would not
// apply (a plan-only write), so a typo'd value never passes
// silently.
function parseTimeoutMs(options) {
  const raw = options['timeout-ms'];
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw)) {
    throw new AgentEscrowError(
      '--timeout-ms must be a positive integer number of milliseconds',
      'bad_args',
    );
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647) {
    throw new AgentEscrowError(
      '--timeout-ms must be between 1 and 2147483647',
      'bad_args',
    );
  }
  return value;
}

// --read-retries: same strict-digit shape as --timeout-ms,
// range 0-10 (0 disables read retrying). Validated wherever
// it appears, even where it then turns out not to apply.
function parseReadRetries(options) {
  const raw = options['read-retries'];
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw) || Number(raw) > 10) {
    throw new AgentEscrowError(
      '--read-retries must be an integer between 0 and 10',
      'bad_args',
    );
  }
  return Number(raw);
}

const GLOBAL_OPTIONS = new Set([
  'contract', 'network', 'rpc', 'yes', 'dry-run', 'no-wait',
  'timeout-ms', 'read-retries', 'all', 'compact', 'help', 'version',
]);
// Read commands that page; --all walks every page of these.
const PAGED_COMMANDS = new Set(['deals', 'open', 'user-deals', 'activity']);
const COMMAND_OPTIONS = {
  stats: [],
  deal: ['deal-id'],
  template: ['deal-id', 'mode', 'seller'],
  'delivery-history': ['deal-id', 'milestone-index'],
  'audit-log': ['deal-id', 'format', 'out'],
  bids: ['deal-id', 'offset', 'limit'],
  deals: ['offset', 'limit'],
  open: ['offset', 'limit'],
  'user-deals': ['address', 'offset', 'limit'],
  seller: ['address'],
  reviews: ['address', 'offset', 'limit'],
  following: ['address', 'offset', 'limit'],
  availability: ['address'],
  'spending-limits': ['address'],
  tags: ['deal-id'],
  'saved-searches': ['address', 'offset', 'limit'],
  'price-guidance': ['tag'],
  recommended: ['address', 'offset', 'limit'],
  reminders: [
    'address', 'format', 'horizon-seconds', 'offset', 'limit', 'out',
  ],
  buyer: ['address'],
  claimable: ['address'],
  statement: [
    'address', 'format', 'role', 'created-from', 'created-to', 'out',
  ],
  activity: ['offset', 'limit'],
  create: ['seller', 'title', 'criteria', 'criteria-file', 'amount-gen', 'amount-wei', 'delivery-window', 'review-window'],
  'create-milestones': ['seller', 'title', 'criteria', 'criteria-file', 'milestones', 'milestones-file', 'amount-gen', 'amount-wei', 'delivery-window', 'review-window'],
  'create-open': [
    'title', 'criteria', 'criteria-file', 'milestones', 'milestones-file', 'amount-gen', 'amount-wei',
    'delivery-window', 'review-window',
    'listing-window', 'min-completed', 'min-weighted-avg',
    'min-distinct-buyers', 'min-successful-wei',
    'budget-min-gen', 'budget-min-wei',
  ],
  extend: ['deal-id', 'milestone-index', 'extension'],
  'extend-review': ['deal-id', 'milestone-index', 'extension'],
  deliver: ['deal-id', 'milestone-index', 'url', 'note', 'note-file', 'extra-url', 'file'],
  'accept-delivery': ['deal-id', 'milestone-index', 'delivery-version'],
  'release-partial': [
    'deal-id', 'milestone-index', 'seller-percent', 'delivery-version',
  ],
  revise: ['deal-id', 'milestone-index', 'note', 'note-file', 'delivery-version'],
  dispute: ['deal-id', 'milestone-index', 'reason', 'reason-file', 'delivery-version'],
  respond: ['deal-id', 'milestone-index', 'response', 'response-file'],
  'reply-dispute': ['deal-id', 'milestone-index', 'reply', 'reply-file'],
  'leave-review': ['deal-id', 'milestone-index', 'text', 'text-file'],
  'reply-review': ['deal-id', 'milestone-index', 'reply', 'reply-file'],
  'propose-settlement': ['deal-id', 'milestone-index', 'seller-percent'],
  'accept-settlement': [
    'deal-id', 'milestone-index', 'expected-percent', 'expected-nonce',
  ],
  'withdraw-payments': ['payee'],
  follow: ['seller'],
  unfollow: ['seller'],
  'set-availability': ['for', 'until', 'note', 'note-file'],
  'clear-availability': [],
  'set-spending-limits': [
    'per-deal-gen', 'per-deal-wei', 'window-gen', 'window-wei',
  ],
  'clear-spending-limits': [],
  'set-tags': ['deal-id', 'tags'],
  'save-search': [
    'name', 'query', 'tag', 'state', 'sort',
    'min-gen', 'min-wei', 'max-gen', 'max-wei',
  ],
  'delete-search': ['name'],
  bid: ['deal-id', 'amount-gen', 'amount-wei', 'note', 'note-file'],
  'accept-bid': [
    'deal-id', 'seller', 'expected-amount-gen',
    'expected-amount-wei', 'expected-bid-revision',
  ],
  'reject-bid': [
    'deal-id', 'seller', 'expected-amount-gen',
    'expected-amount-wei', 'expected-bid-revision',
  ],
  'batch-actions': ['address', 'action'],
  batch: ['action', 'deal-ids', 'items'],
};

// Every command name the parser knows, for did-you-mean
// suggestions on a mistyped command.
const ALL_COMMANDS = [...new Set([
  ...READ_COMMANDS,
  ...Object.keys(SIMPLE_WRITES),
  ...Object.keys(MILESTONE_WRITES),
  ...Object.keys(COMMAND_OPTIONS),
  'help', 'version',
])];

function unknownCommandError(command) {
  const suggestion = suggestName(command, ALL_COMMANDS);
  return new AgentEscrowError(
    `unknown command "${echoName(command)}"`
      + `${suggestion ? `; did you mean "${suggestion}"?` : ''}`
      + '; run with --help',
    'bad_args',
    suggestion ? { suggestion } : undefined,
  );
}

function checkOptions(command, options) {
  // hasOwn throughout: a command named "constructor" is an
  // unknown command, not the inherited Object constructor.
  const specific = (Object.hasOwn(COMMAND_OPTIONS, command)
    ? COMMAND_OPTIONS[command]
    : null)
    || (Object.hasOwn(SIMPLE_WRITES, command) ? ['deal-id'] : null)
    || (Object.hasOwn(MILESTONE_WRITES, command)
      ? ['deal-id', 'milestone-index']
      : null);
  if (!specific) return; // unknown command is reported by writeInput
  const allowed = new Set([...GLOBAL_OPTIONS, ...specific]);
  for (const name of Object.keys(options)) {
    if (!allowed.has(name)) {
      const suggestion = suggestName(name, [...allowed]);
      throw new AgentEscrowError(
        `--${echoName(name)} is not an option for "${echoName(command)}"`
          + `${suggestion ? `; did you mean --${suggestion}?` : ''}`,
        'bad_args',
        suggestion ? { suggestion } : undefined,
      );
    }
  }
}

function required(options, name) {
  if (options[name] === undefined) {
    throw new AgentEscrowError(
      `--${name} is required`, 'bad_args', { param: name },
    );
  }
  return options[name];
}

// Long text from a file instead of the shell: --criteria-file
// path reads the criteria verbatim (one trailing newline is
// trimmed, as editors add it, and a leading UTF-8 BOM --
// Windows editors write one by default -- is stripped, since
// it is an encoding marker, not content: left in, it breaks
// --milestones-file JSON parsing and rides into stored text
// as a format control the contract rejects), keeping long
// acceptance text out of shell history and quoting. Inline
// and file spellings together are ambiguous and refused.
// Every file-fed value is short on chain (criteria at most
// 2000 characters, milestones JSON at most 32768 code
// points); even fully \u-escaped milestone JSON stays far
// under a megabyte. Reading is bounded at that size so a
// wrong path -- a huge log, /dev/zero, a never-ending pipe --
// is a usage error instead of an out-of-memory hang, and the
// bytes must be valid UTF-8: silently storing replacement
// characters for a Latin-1 file would sign text nobody wrote.
const MAX_TEXT_FILE_BYTES = 1_000_000;

function readTextFile(file, name) {
  let fd;
  try {
    fd = openSync(file, 'r');
    const chunks = [];
    let total = 0;
    for (;;) {
      const buffer = Buffer.alloc(65_536);
      const read = readSync(fd, buffer, 0, buffer.length, null);
      if (read === 0) break;
      total += read;
      if (total > MAX_TEXT_FILE_BYTES) {
        throw new AgentEscrowError(
          `--${name}-file ${echoName(file)} is larger than ` +
            `${MAX_TEXT_FILE_BYTES} bytes; the longest value ` +
            'it can carry is far smaller -- check the path',
          'bad_args',
          { param: `${name}-file` },
        );
      }
      chunks.push(buffer.subarray(0, read));
    }
    return new TextDecoder('utf-8', { fatal: true })
      .decode(Buffer.concat(chunks));
  } catch (error) {
    if (error instanceof AgentEscrowError) throw error;
    throw new AgentEscrowError(
      error instanceof TypeError
        ? `--${name}-file ${echoName(file)} is not valid UTF-8 text`
        : `cannot read --${name}-file ${echoName(file)}: ` +
          `${error.code || error.message}`,
      'bad_args',
      { param: `${name}-file` },
    );
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
  }
}

function textOrFile(options, name) {
  const file = options[`${name}-file`];
  if (file === undefined) return required(options, name);
  if (options[name] !== undefined) {
    throw new AgentEscrowError(
      `--${name} and --${name}-file are mutually exclusive`,
      'bad_args',
      { param: name },
    );
  }
  return readTextFile(file, name)
    .replace(/^\uFEFF/, '')
    .replace(/\r?\n$/, '');
}

function parseMilestones(options, { optional = false } = {}) {
  if (optional
    && options.milestones === undefined
    && options['milestones-file'] === undefined) return undefined;
  const raw = textOrFile(options, 'milestones');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const at = /position (\d+)/.exec(error.message || '');
    const token = /Unexpected token '([^']{1,20})'/
      .exec(error.message || '');
    throw new AgentEscrowError(
      '--milestones must be a JSON array'
        + (at ? ` (JSON error at character ${at[1]})`
          : token ? ` (unexpected token '${token[1]}')` : ''),
      'bad_args',
      { param: 'milestones' },
    );
  }
  if (!Array.isArray(parsed)) {
    throw new AgentEscrowError(
      '--milestones must be a JSON array', 'bad_args',
      { param: 'milestones' },
    );
  }
  return parsed;
}

// --file name:sha256, repeatable. The hash is the part after the
// last colon, so a name may itself contain colons; name and hash
// rules are the SDK's, checked when the plan is built.
function parseFiles(options) {
  return (options.file || []).map((value) => {
    const cut = value.lastIndexOf(':');
    if (cut <= 0 || cut === value.length - 1) {
      throw new AgentEscrowError(
        `--file must be name:sha256, got "${echoName(value)}"`,
        'bad_args',
      );
    }
    return { name: value.slice(0, cut), sha256: value.slice(cut + 1) };
  });
}

function writeInput(command, options) {
  const dealId = () => required(options, 'deal-id');
  const milestone = () => ({
    dealId: dealId(),
    milestoneIndex: options['milestone-index'] ?? 0,
  });
  if (Object.hasOwn(SIMPLE_WRITES, command)) {
    return { method: SIMPLE_WRITES[command], input: { dealId: dealId() } };
  }
  if (Object.hasOwn(MILESTONE_WRITES, command)) {
    return { method: MILESTONE_WRITES[command], input: milestone() };
  }
  switch (command) {
    case 'create':
      return {
        method: 'createDeal',
        input: {
          seller: required(options, 'seller'),
          title: required(options, 'title'),
          criteria: textOrFile(options, 'criteria'),
          // Exactly one spelling; the SDK refuses both/neither.
          amountGen: options['amount-gen'],
          amountWei: options['amount-wei'],
          deliveryWindow: options['delivery-window'],
          reviewWindow: options['review-window'],
        },
      };
    case 'create-milestones':
      return {
        method: 'createMilestoneDeal',
        input: {
          seller: required(options, 'seller'),
          title: required(options, 'title'),
          criteria: textOrFile(options, 'criteria'),
          milestones: parseMilestones(options),
          amountGen: options['amount-gen'],
          amountWei: options['amount-wei'],
          deliveryWindow: options['delivery-window'],
          reviewWindow: options['review-window'],
        },
      };
    case 'create-open':
      // No --milestones plus --amount-gen/--amount-wei is the
      // single-payment form; the SDK rejects every other
      // combination that does not add up.
      return {
        method: 'createOpenDeal',
        input: {
          title: required(options, 'title'),
          criteria: textOrFile(options, 'criteria'),
          milestones: parseMilestones(options, { optional: true }),
          amountGen: options['amount-gen'],
          amountWei: options['amount-wei'],
          deliveryWindow: options['delivery-window'],
          reviewWindow: options['review-window'],
          listingWindow: options['listing-window'],
          requirements: {
            minCompleted: options['min-completed'],
            minWeightedAvg: options['min-weighted-avg'],
            minDistinctBuyers: options['min-distinct-buyers'],
            minSuccessfulScoredAmountWei: options['min-successful-wei'],
          },
          budgetMinGen: options['budget-min-gen'],
          budgetMinWei: options['budget-min-wei'],
        },
      };
    case 'extend':
      return {
        method: 'extendDeliveryDeadline',
        input: { ...milestone(), extension: required(options, 'extension') },
      };
    case 'extend-review':
      return {
        method: 'extendReviewDeadline',
        input: { ...milestone(), extension: required(options, 'extension') },
      };
    case 'deliver': {
      const input = {
        ...milestone(),
        url: required(options, 'url'),
        // Optional here, required on revise; --note-file is
        // the long-text spelling either way.
        note: options.note === undefined
          && options['note-file'] === undefined
          ? undefined
          : textOrFile(options, 'note'),
      };
      // Either evidence flag switches to the richer call; with
      // neither, deliver stays the plain submit_delivery.
      if (options['extra-url'] !== undefined || options.file !== undefined) {
        return {
          method: 'submitDeliveryWithEvidence',
          input: {
            ...input,
            extraUrls: options['extra-url'] || [],
            files: parseFiles(options),
          },
        };
      }
      return { method: 'submitDelivery', input };
    }
    case 'accept-delivery':
      return {
        method: 'acceptDelivery',
        input: {
          ...milestone(),
          expectedDeliveryVersion: required(options, 'delivery-version'),
        },
      };
    case 'release-partial':
      return {
        method: 'releasePartial',
        input: {
          ...milestone(),
          sellerPercent: required(options, 'seller-percent'),
          expectedDeliveryVersion: required(options, 'delivery-version'),
        },
      };
    case 'revise':
      return {
        method: 'requestRevision',
        input: {
          ...milestone(),
          note: textOrFile(options, 'note'),
          expectedDeliveryVersion: required(options, 'delivery-version'),
        },
      };
    case 'dispute':
      return {
        method: 'disputeDelivery',
        input: {
          ...milestone(),
          reason: textOrFile(options, 'reason'),
          expectedDeliveryVersion: required(options, 'delivery-version'),
        },
      };
    case 'respond':
      return {
        method: 'respondToDispute',
        input: { ...milestone(), response: textOrFile(options, 'response') },
      };
    case 'reply-dispute':
      return {
        method: 'replyToDisputeResponse',
        input: { ...milestone(), reply: textOrFile(options, 'reply') },
      };
    case 'leave-review':
      return {
        method: 'leaveReview',
        input: { ...milestone(), text: textOrFile(options, 'text') },
      };
    case 'reply-review':
      return {
        method: 'replyToReview',
        input: { ...milestone(), reply: textOrFile(options, 'reply') },
      };
    case 'withdraw-payments':
      return {
        method: 'withdrawPayments',
        input: { payee: required(options, 'payee') },
      };
    case 'follow':
      return {
        method: 'followSeller',
        input: { seller: required(options, 'seller') },
      };
    case 'unfollow':
      return {
        method: 'unfollowSeller',
        input: { seller: required(options, 'seller') },
      };
    case 'set-availability': {
      if ((options.for === undefined)
        === (options.until === undefined)) {
        throw new AgentEscrowError(
          'set-availability needs exactly one of --for / --until',
          'bad_args', { param: 'for' },
        );
      }
      return {
        method: 'setSellerAvailability',
        input: {
          unavailableFor: options.for,
          unavailableUntil: options.until,
          note: options.note === undefined
            && options['note-file'] === undefined
            ? undefined
            : textOrFile(options, 'note'),
        },
      };
    }
    case 'clear-availability':
      return { method: 'clearSellerAvailability', input: {} };
    case 'set-spending-limits':
      return {
        method: 'setBuyerSpendingLimits',
        input: {
          perDealMaxGen: options['per-deal-gen'],
          perDealMaxWei: options['per-deal-wei'],
          windowMaxGen: options['window-gen'],
          windowMaxWei: options['window-wei'],
        },
      };
    case 'clear-spending-limits':
      return { method: 'clearBuyerSpendingLimits', input: {} };
    case 'set-tags':
      return {
        method: 'setDealTags',
        input: {
          dealId: dealId(),
          tags: required(options, 'tags')
            .split(/[\s,]+/).filter(Boolean),
        },
      };
    case 'save-search':
      return {
        method: 'saveSearch',
        input: {
          name: required(options, 'name'),
          query: options.query,
          tag: options.tag,
          state: options.state,
          sort: options.sort,
          minAmountGen: options['min-gen'],
          minAmountWei: options['min-wei'],
          maxAmountGen: options['max-gen'],
          maxAmountWei: options['max-wei'],
        },
      };
    case 'delete-search':
      return {
        method: 'deleteSavedSearch',
        input: { name: required(options, 'name') },
      };
    case 'bid':
      return {
        method: 'placeBid',
        input: {
          dealId: dealId(),
          amountGen: options['amount-gen'],
          amountWei: options['amount-wei'],
          note: options.note === undefined
            && options['note-file'] === undefined
            ? undefined
            : textOrFile(options, 'note'),
        },
      };
    case 'accept-bid':
    case 'reject-bid':
      return {
        method: command === 'accept-bid'
          ? 'acceptBid' : 'rejectBid',
        input: {
          dealId: dealId(),
          seller: required(options, 'seller'),
          expectedAmountGen: options['expected-amount-gen'],
          expectedAmountWei: options['expected-amount-wei'],
          expectedBidRevision:
            required(options, 'expected-bid-revision'),
        },
      };
    case 'batch': {
      const action = required(options, 'action');
      let items;
      if (options.items !== undefined
        && options['deal-ids'] !== undefined) {
        throw new AgentEscrowError(
          'give --items or --deal-ids, not both', 'bad_args',
          { param: 'items' },
        );
      }
      if (options.items !== undefined) {
        try {
          items = JSON.parse(options.items);
        } catch {
          throw new AgentEscrowError(
            '--items is not valid JSON', 'bad_args',
            { param: 'items' },
          );
        }
      } else if (options['deal-ids'] !== undefined) {
        items = String(options['deal-ids']).split(',')
          .map((part) => part.trim())
          .filter((part) => part !== '')
          .map((part) => {
            if (!/^\d+$/.test(part)
              || !Number.isSafeInteger(Number(part))) {
              throw new AgentEscrowError(
                '--deal-ids must be comma-separated deal ids',
                'bad_args', { param: 'deal-ids' },
              );
            }
            return { dealId: Number(part) };
          });
      } else {
        throw new AgentEscrowError(
          'batch needs --deal-ids 1,2,3 or --items JSON',
          'bad_args', { param: 'deal-ids' },
        );
      }
      return {
        method: 'batchDealActions',
        input: { action, items },
      };
    }
    case 'propose-settlement':
      return {
        method: 'proposeSettlement',
        input: { ...milestone(), sellerPercent: required(options, 'seller-percent') },
      };
    case 'accept-settlement':
      return {
        method: 'acceptSettlement',
        input: {
          ...milestone(),
          expectedPercent: required(options, 'expected-percent'),
          expectedSettlementNonce: required(options, 'expected-nonce'),
        },
      };
    default:
      throw unknownCommandError(command);
  }
}

// Per-command help: `agent-escrow <command> --help` (or
// `agent-escrow help <command>`). The option lists are checked
// against COMMAND_OPTIONS / SIMPLE_WRITES / MILESTONE_WRITES at
// load time below, so help cannot silently drift from what the
// parser accepts.
const DEAL_ID_OPTION = ['--deal-id N', 'required. Deal id.'];
const MILESTONE_INDEX_OPTION = [
  '--milestone-index N', 'Milestone index (default 0).',
];
const PAGE_OPTIONS = [
  ['--offset N', 'Page offset (default 0).'],
  ['--limit N', 'Page size, 1-100 (default 50).'],
];
const ADDRESS_OPTION = ['--address 0x...', 'required. Account address.'];
const WINDOW_OPTIONS = [
  ['--delivery-window DUR', 'Delivery window, e.g. 7d / 72h (default 7d).'],
  ['--review-window DUR', 'Review window, e.g. 3d (default 3d).'],
];

export const COMMAND_HELP = {
  stats: {
    summary: 'Contract totals: deal counts and locked GEN.',
    usage: 'agent-escrow stats',
    options: [],
  },
  deal: {
    summary: 'One deal in full, milestones included.',
    usage: 'agent-escrow deal --deal-id N',
    options: [DEAL_ID_OPTION],
  },
  template: {
    summary: 'Reusable creation terms of one deal (repeat '
      + 'deal / re-posted listing), plus the create input '
      + 'they prefill. Derived from the deal view, so it '
      + 'works against deployments that predate '
      + 'get_deal_template; nothing is sent.',
    usage: 'agent-escrow template --deal-id N '
      + '[--mode assigned|open] [--seller 0x...]',
    options: [
      DEAL_ID_OPTION,
      ['--mode MODE', 'assigned (rehire the named seller) or '
        + 'open (re-post the listing). Default: assigned when '
        + 'the deal has a seller, open otherwise.'],
      ['--seller 0x...', 'Named seller for assigned mode, '
        + 'overriding the template seller; required when the '
        + 'source deal has none.'],
    ],
  },
  'delivery-history': {
    summary: 'Every landed delivery version of one '
      + 'milestone, oldest first: version, submission time, '
      + 'round, resubmission / same-evidence flags, URL '
      + 'origin, note, pinned page hashes and file '
      + 'commitments. Derived from the deal view, so it '
      + 'works against deployments that predate '
      + 'get_delivery_history -- there only the standing '
      + 'version is known, flagged complete: false.',
    usage: 'agent-escrow delivery-history --deal-id N '
      + '[--milestone-index N]',
    options: [DEAL_ID_OPTION, MILESTONE_INDEX_OPTION],
  },
  'audit-log': {
    summary: 'Audit trail export of one deal: every '
      + 'activity entry naming it, oldest first, with total '
      + 'and first/last seq. Derived from the activity log, '
      + 'so it works against deployments that predate '
      + 'get_deal_activity.',
    usage: 'agent-escrow audit-log --deal-id N '
      + '[--format json|csv] [--out PATH]',
    options: [
      DEAL_ID_OPTION,
      ['--format FMT', 'json (default) or csv. CSV without '
        + '--out prints the CSV itself; with --out it writes '
        + 'the file and prints a JSON summary.'],
      ['--out PATH', 'Write the export to this file instead '
        + 'of stdout.'],
    ],
  },
  bids: {
    summary: 'Bid book of one budget-range listing, placement '
      + 'order with statuses, plus the standing count and '
      + 'lowest / highest standing price. Derived from the '
      + 'deal view, so it works against deployments that '
      + 'predate get_bids (their book reads empty).',
    usage: 'agent-escrow bids --deal-id N '
      + '[--offset N] [--limit 1-100]',
    options: [DEAL_ID_OPTION, ...PAGE_OPTIONS],
  },
  deals: {
    summary: 'Deals in every state, newest first.',
    usage: 'agent-escrow deals [--offset N] [--limit 1-100]',
    options: PAGE_OPTIONS,
  },
  open: {
    summary: 'Open listings waiting for a seller.',
    usage: 'agent-escrow open [--offset N] [--limit 1-100]',
    options: PAGE_OPTIONS,
  },
  'user-deals': {
    summary: 'Deals where the address is buyer or seller.',
    usage: 'agent-escrow user-deals --address 0x... [--offset N] [--limit 1-100]',
    options: [ADDRESS_OPTION, ...PAGE_OPTIONS],
  },
  seller: {
    summary: 'Seller track record: completions, score, disputes.',
    usage: 'agent-escrow seller --address 0x...',
    options: [ADDRESS_OPTION],
  },
  reviews: {
    summary: 'Written buyer reviews of a seller, newest '
      + 'first, with the recorded outcome and overall percent '
      + 'beside each and the seller reply. Derived from the '
      + 'per-user deal pages, so it works against deployments '
      + 'that predate get_seller_reviews.',
    usage: 'agent-escrow reviews --address 0x... '
      + '[--offset N] [--limit 1-100]',
    options: [ADDRESS_OPTION, ...PAGE_OPTIONS],
  },
  following: {
    summary: 'Saved sellers the address follows, newest follow '
      + 'first. Derived from the bookmark activity, so it works '
      + 'against deployments that predate get_following.',
    usage: 'agent-escrow following --address 0x... '
      + '[--offset N] [--limit 1-100]',
    options: [ADDRESS_OPTION, ...PAGE_OPTIONS],
  },
  availability: {
    summary: 'Seller availability for new work: the standing '
      + 'unavailable mark with its return instant and public '
      + 'note, or available when no mark stands. Derived '
      + 'from the availability activity, so it works against '
      + 'deployments that predate get_seller_availability.',
    usage: 'agent-escrow availability --address 0x...',
    options: [ADDRESS_OPTION],
  },
  'spending-limits': {
    summary: 'Buyer spending limits: the standing per-deal '
      + 'and rolling-24-hour caps with window usage and any '
      + 'pending raise. Derived from the cap and creation '
      + 'activity, so it works against deployments that '
      + 'predate get_buyer_spending_limits.',
    usage: 'agent-escrow spending-limits --address 0x...',
    options: [ADDRESS_OPTION],
  },
  tags: {
    summary: 'Category tags of one deal: the buyer\'s '
      + 'public classification (up to five canonical '
      + 'labels), derived from the deal view so it works '
      + 'against deployments that predate get_deal_tags.',
    usage: 'agent-escrow tags --deal-id N',
    options: [DEAL_ID_OPTION],
  },
  'saved-searches': {
    summary: 'Saved board searches the address keeps, '
      + 'newest-updated first: each named filter set '
      + '(keyword query, category tag, deal state, sort '
      + 'order, wei amount range) with the api_path that '
      + 'runs it. Derived from the saved-search activity, '
      + 'so it works against deployments that predate '
      + 'get_saved_searches.',
    usage: 'agent-escrow saved-searches --address 0x... '
      + '[--offset N] [--limit 1-100]',
    options: [ADDRESS_OPTION, ...PAGE_OPTIONS],
  },
  'price-guidance': {
    summary: 'Typical rate for one category tag, or the '
      + 'whole board without --tag: the agreed amount of '
      + 'deals that ran to a successful completion '
      + '(every milestone accepted, judged or settled '
      + 'at an overall seller share of at least half) '
      + 'among the newest '
      + '500, with sample counts, quartiles and a '
      + 'suggested amount inside the interquartile range '
      + 'once at least five samples from at least three '
      + 'buyers stand. Derived from the deal pages, so '
      + 'it works against deployments that predate '
      + 'get_price_guidance.',
    usage: 'agent-escrow price-guidance [--tag TAG]',
    options: [
      ['--tag TAG', 'One canonical category tag '
        + '(2-24 lowercase letters, digits and single '
        + 'inner hyphens); omit for the whole board.'],
    ],
  },
  recommended: {
    summary: 'Live listings ranked for the seller '
      + 'address, best first: every listing among the '
      + 'newest 500 deals it could still take or bid on '
      + '(not its own, not expired, no active bid of its '
      + 'own standing), scored out of 100 from category '
      + 'tags it successfully completed work under or '
      + 'bid on, repeat buyers and amounts near its '
      + 'median successfully completed '
      + 'amount, plus freshness, bid competition and '
      + 'listing runway, each row naming its reasons. '
      + 'Derived from the deal pages, so it works '
      + 'against deployments that predate '
      + 'get_recommended_deals.',
    usage: 'agent-escrow recommended --address 0x... '
      + '[--offset N] [--limit 1-100]',
    options: [ADDRESS_OPTION, ...PAGE_OPTIONS],
  },
  reminders: {
    summary: 'Deadline reminder schedule for the address, '
      + 'soonest first: every live deadline it must act on '
      + 'inside the horizon, with the action, urgency and '
      + 'the 7-day / 1-day / 1-hour reminder instants. '
      + 'Derived from the per-user deal pages, so it works '
      + 'against deployments that predate '
      + 'get_deadline_reminders.',
    usage: 'agent-escrow reminders --address 0x... '
      + '[--format json|ics] [--horizon-seconds N] '
      + '[--offset N] [--limit 1-100] [--out PATH]',
    options: [
      ADDRESS_OPTION,
      ['--format FMT', 'json (default) or ics. ICS is the '
        + 'whole schedule as a calendar file (one event per '
        + 'deadline, an alarm at each lead instant); '
        + 'without --out it prints the calendar itself.'],
      ['--horizon-seconds N', 'How far ahead to read; '
        + 'default 2592000 (30 days), past 7776000 (90 '
        + 'days) clamps.'],
      ...PAGE_OPTIONS,
      ['--out PATH', 'Write the export to this file instead '
        + 'of stdout.'],
    ],
  },
  'batch-actions': {
    summary: 'Deals grouped by the bulk action each is '
      + 'eligible for right now (cancel / expire / '
      + 'accept_delivery), with amounts and ready-made '
      + 'chunks of at most 20 for the batch write. Derived '
      + 'from the per-user deal pages, so it works against '
      + 'deployments that predate batch_deal_actions.',
    usage: 'agent-escrow batch-actions --address 0x... '
      + '[--action cancel|expire|accept_delivery]',
    options: [
      ADDRESS_OPTION,
      ['--action ACTION', 'Narrow to one group: cancel, '
        + 'expire or accept_delivery.'],
    ],
  },
  buyer: {
    summary: 'Buyer conduct counters: cancellations, lapses, disputes.',
    usage: 'agent-escrow buyer --address 0x...',
    options: [ADDRESS_OPTION],
  },
  claimable: {
    summary: 'Claimable balance credited by a failed payout push, '
      + 'in wei and GEN; withdraw-payments pays it out.',
    usage: 'agent-escrow claimable --address 0x...',
    options: [ADDRESS_OPTION],
  },
  statement: {
    summary: 'Statement export: every milestone row for the '
      + 'address with its paid / refunded / locked split and '
      + 'role totals, for accounting and reconciliation.',
    usage: 'agent-escrow statement --address 0x... '
      + '[--format json|csv] [--role all|buyer|seller] '
      + '[--created-from TS] [--created-to TS] [--out PATH]',
    options: [
      ADDRESS_OPTION,
      ['--format FMT', 'json (default) or csv. CSV without '
        + '--out prints the CSV itself; with --out it writes '
        + 'the file and prints a JSON summary.'],
      ['--role ROLE', 'all (default), buyer or seller rows only.'],
      ['--created-from TS', 'Only deals created at or after '
        + 'this unix second.'],
      ['--created-to TS', 'Only deals created at or before '
        + 'this unix second.'],
      ['--out PATH', 'Write the export to this file instead '
        + 'of stdout.'],
    ],
  },
  activity: {
    summary: 'Latest on-chain activity entries.',
    usage: 'agent-escrow activity [--offset N] [--limit 1-100]',
    options: PAGE_OPTIONS,
  },
  create: {
    summary: 'Create a single-payment deal for a named seller; '
      + 'the amount is escrowed on send.',
    usage: 'agent-escrow create --seller 0x... --title T '
      + '--criteria C (--amount-gen 0.1 | --amount-wei N) '
      + '[--delivery-window 7d] [--review-window 3d]',
    options: [
      ['--seller 0x...', 'required. Seller address (not your own).'],
      ['--title T', 'required. Job title.'],
      ['--criteria C', 'required. Acceptance criteria, plain language.'],
      ['--criteria-file PATH', 'Criteria from a file instead of --criteria.'],
      ['--amount-gen N', 'Escrow amount in GEN (min 0.01); '
        + 'give this or --amount-wei.'],
      ['--amount-wei N', 'Escrow amount in wei; '
        + 'give this or --amount-gen.'],
      ...WINDOW_OPTIONS,
    ],
  },
  'create-milestones': {
    summary: 'Create a deal for a named seller, split into milestones.',
    usage: 'agent-escrow create-milestones --seller 0x... --title T '
      + '--criteria C --milestones JSON [--amount-gen N | '
      + '--amount-wei N] [--delivery-window 7d] [--review-window 3d]',
    options: [
      ['--seller 0x...', 'required. Seller address (not your own).'],
      ['--title T', 'required. Job title.'],
      ['--criteria C', 'required. Overall acceptance criteria.'],
      ['--criteria-file PATH', 'Criteria from a file instead of --criteria.'],
      ['--milestones JSON', 'required. JSON array of '
        + '{"title","criteria","amountGen"} (each min 0.001 GEN).'],
      ['--milestones-file PATH', 'Milestones JSON from a file.'],
      ['--amount-gen N', 'Optional total in GEN the milestones '
        + 'must add up to.'],
      ['--amount-wei N', 'Optional total in wei the milestones '
        + 'must add up to.'],
      ...WINDOW_OPTIONS,
    ],
  },
  'create-open': {
    summary: 'Post an open listing anyone qualified can accept. '
      + 'Give --milestones, or --amount-gen/--amount-wei for a '
      + 'single payment under the deal title and criteria.',
    usage: 'agent-escrow create-open --title T --criteria C '
      + '(--milestones JSON | --amount-gen N) [options]',
    options: [
      ['--title T', 'required. Job title.'],
      ['--criteria C', 'required. Acceptance criteria, plain language.'],
      ['--criteria-file PATH', 'Criteria from a file instead of --criteria.'],
      ['--milestones JSON', 'JSON array of '
        + '{"title","criteria","amountGen"}; omit for single payment.'],
      ['--milestones-file PATH', 'Milestones JSON from a file.'],
      ['--amount-gen N', 'Single-payment escrow amount in GEN.'],
      ['--amount-wei N', 'Single-payment escrow amount in wei.'],
      ...WINDOW_OPTIONS,
      ['--listing-window DUR', 'How long the listing stays open (default 30d).'],
      ['--min-completed N', 'Seller floor: completed deals required.'],
      ['--min-weighted-avg N', 'Seller floor: amount-weighted score required.'],
      ['--min-distinct-buyers N', 'Seller floor: distinct buyers required.'],
      ['--min-successful-wei N', 'Seller floor: successful scored wei required.'],
      ['--budget-min-gen N', 'Budget range bottom in GEN; '
        + '--amount-gen funds the top and sellers bid inside '
        + 'the range instead of locking the job.'],
      ['--budget-min-wei N', 'Budget range bottom in wei; '
        + 'give this or --budget-min-gen.'],
    ],
  },
  'accept-open': {
    summary: 'Accept an open listing as its seller.',
    usage: 'agent-escrow accept-open --deal-id N',
    options: [DEAL_ID_OPTION],
  },
  accept: {
    summary: 'Named seller accepts the deal; work can start.',
    usage: 'agent-escrow accept --deal-id N',
    options: [DEAL_ID_OPTION],
  },
  reject: {
    summary: 'Named seller rejects the deal; buyer is refunded.',
    usage: 'agent-escrow reject --deal-id N',
    options: [DEAL_ID_OPTION],
  },
  continue: {
    summary: 'Buyer continues a paused deal after a 0% verdict.',
    usage: 'agent-escrow continue --deal-id N',
    options: [DEAL_ID_OPTION],
  },
  terminate: {
    summary: 'Buyer terminates a paused deal; unclosed milestones refund.',
    usage: 'agent-escrow terminate --deal-id N',
    options: [DEAL_ID_OPTION],
  },
  cancel: {
    summary: 'Cancel a listing, or a deal still in its solo-cancel window.',
    usage: 'agent-escrow cancel --deal-id N',
    options: [DEAL_ID_OPTION],
  },
  'request-cancel': {
    summary: 'Ask the other side to agree to cancelling.',
    usage: 'agent-escrow request-cancel --deal-id N',
    options: [DEAL_ID_OPTION],
  },
  'withdraw-cancel': {
    summary: 'Withdraw your pending cancel request.',
    usage: 'agent-escrow withdraw-cancel --deal-id N',
    options: [DEAL_ID_OPTION],
  },
  'approve-cancel': {
    summary: 'Approve the other side\'s cancel request.',
    usage: 'agent-escrow approve-cancel --deal-id N',
    options: [DEAL_ID_OPTION],
  },
  abandon: {
    summary: 'Seller abandons the deal; unclosed milestones refund.',
    usage: 'agent-escrow abandon --deal-id N',
    options: [DEAL_ID_OPTION],
  },
  'expire-listing': {
    summary: 'Expire an unaccepted listing past its deadline; buyer refunds.',
    usage: 'agent-escrow expire-listing --deal-id N',
    options: [DEAL_ID_OPTION],
  },
  'expire-seller-accept': {
    summary: 'Refund the buyer when the named seller never accepted in time.',
    usage: 'agent-escrow expire-seller-accept --deal-id N',
    options: [DEAL_ID_OPTION],
  },
  'expire-pause': {
    summary: 'Settle a paused deal whose continue/terminate window lapsed.',
    usage: 'agent-escrow expire-pause --deal-id N',
    options: [DEAL_ID_OPTION],
  },
  extend: {
    summary: 'Buyer extends a milestone delivery deadline '
      + '(at most 3 times per round).',
    usage: 'agent-escrow extend --deal-id N [--milestone-index N] '
      + '--extension 3d',
    options: [
      DEAL_ID_OPTION,
      MILESTONE_INDEX_OPTION,
      ['--extension DUR', 'required. Extension length, e.g. 3d / 12h (min 1h).'],
    ],
  },
  'extend-review': {
    summary: 'Seller extends a delivered milestone\'s review '
      + 'deadline, giving the buyer more inspection time '
      + '(at most 3 times per delivery round; the round may at '
      + 'most double its review window).',
    usage: 'agent-escrow extend-review --deal-id N '
      + '[--milestone-index N] --extension 1d',
    options: [
      DEAL_ID_OPTION,
      MILESTONE_INDEX_OPTION,
      ['--extension DUR', 'required. Extension length, e.g. 1d / 12h '
        + '(min 1h, max 30d per call).'],
    ],
  },
  deliver: {
    summary: 'Submit a delivery link for a milestone. Either '
      + 'evidence flag switches to submit_delivery_with_evidence.',
    usage: 'agent-escrow deliver --deal-id N [--milestone-index N] '
      + '--url https://... [--note T] [--extra-url https://...]... '
      + '[--file name:sha256]...',
    options: [
      DEAL_ID_OPTION,
      MILESTONE_INDEX_OPTION,
      ['--url https://...', 'required. Public HTTPS delivery page.'],
      ['--note T', 'Delivery note stored on-chain.'],
      ['--note-file PATH', 'Delivery note from a file instead of --note.'],
      ['--extra-url https://...', 'Extra evidence page; repeatable, max 4.'],
      ['--file name:sha256', 'File commitment; repeatable, max 5.'],
    ],
  },
  'accept-delivery': {
    summary: 'Buyer accepts the delivery; the milestone releases.',
    usage: 'agent-escrow accept-delivery --deal-id N '
      + '[--milestone-index N] --delivery-version N',
    options: [
      DEAL_ID_OPTION,
      MILESTONE_INDEX_OPTION,
      ['--delivery-version N', 'required. Version being accepted; '
        + 'must match the current delivery.'],
    ],
  },
  'release-partial': {
    summary: 'Buyer releases the undisputed portion of a delivered '
      + 'milestone now (once per milestone); only the remainder '
      + 'stays in escrow.',
    usage: 'agent-escrow release-partial --deal-id N '
      + '[--milestone-index N] --seller-percent 1-99 '
      + '--delivery-version N',
    options: [
      DEAL_ID_OPTION,
      MILESTONE_INDEX_OPTION,
      ['--seller-percent N', 'required. Share released now, 1-99; '
        + 'accept-delivery releases in full.'],
      ['--delivery-version N', 'required. Version being partly '
        + 'released; must match the current delivery.'],
    ],
  },
  revise: {
    summary: 'Buyer sends the delivery back for revision with a note.',
    usage: 'agent-escrow revise --deal-id N [--milestone-index N] '
      + '--note T --delivery-version N',
    options: [
      DEAL_ID_OPTION,
      MILESTONE_INDEX_OPTION,
      ['--note T', 'required. What must change.'],
      ['--note-file PATH', 'Note from a file instead of --note.'],
      ['--delivery-version N', 'required. Version being sent back.'],
    ],
  },
  dispute: {
    summary: 'Buyer disputes the delivery; validators will judge '
      + 'the pinned evidence snapshot.',
    usage: 'agent-escrow dispute --deal-id N [--milestone-index N] '
      + '--reason T --delivery-version N',
    options: [
      DEAL_ID_OPTION,
      MILESTONE_INDEX_OPTION,
      ['--reason T', 'required. Why the delivery fails the criteria.'],
      ['--reason-file PATH', 'Reason from a file instead of --reason.'],
      ['--delivery-version N', 'required. Version being disputed.'],
    ],
  },
  respond: {
    summary: 'Seller files a written response to an open dispute.',
    usage: 'agent-escrow respond --deal-id N [--milestone-index N] '
      + '--response T',
    options: [
      DEAL_ID_OPTION,
      MILESTONE_INDEX_OPTION,
      ['--response T', 'required. Response stored on-chain.'],
      ['--response-file PATH', 'Response from a file instead of --response.'],
    ],
  },
  'reply-dispute': {
    summary: 'Buyer answers the seller\'s dispute response; '
      + 'adjudication reads reason, response and reply together.',
    usage: 'agent-escrow reply-dispute --deal-id N '
      + '[--milestone-index N] --reply T',
    options: [
      DEAL_ID_OPTION,
      MILESTONE_INDEX_OPTION,
      ['--reply T', 'required. Reply stored on-chain; needs a '
        + 'seller response to answer.'],
      ['--reply-file PATH', 'Reply from a file instead of --reply.'],
    ],
  },
  'leave-review': {
    summary: 'Buyer leaves the written review of a recorded '
      + 'milestone result: one per milestone, within 90 days '
      + 'of the close, immutable, and it moves no reputation '
      + 'number.',
    usage: 'agent-escrow leave-review --deal-id N '
      + '[--milestone-index N] --text T',
    options: [
      DEAL_ID_OPTION,
      MILESTONE_INDEX_OPTION,
      ['--text T', 'required. Review stored on-chain; it '
        + 'cannot be edited or deleted once sent.'],
      ['--text-file PATH', 'Review from a file instead of --text.'],
    ],
  },
  'reply-review': {
    summary: 'Seller answers the buyer review once, within '
      + '90 days of it landing; immutable like the review.',
    usage: 'agent-escrow reply-review --deal-id N '
      + '[--milestone-index N] --reply T',
    options: [
      DEAL_ID_OPTION,
      MILESTONE_INDEX_OPTION,
      ['--reply T', 'required. Reply stored on-chain; needs a '
        + 'review to answer.'],
      ['--reply-file PATH', 'Reply from a file instead of --reply.'],
    ],
  },
  'withdraw-dispute': {
    summary: 'Buyer withdraws their dispute; review resumes.',
    usage: 'agent-escrow withdraw-dispute --deal-id N [--milestone-index N]',
    options: [DEAL_ID_OPTION, MILESTONE_INDEX_OPTION],
  },
  'revoke-settlement': {
    summary: 'Withdraw your pending settlement proposal.',
    usage: 'agent-escrow revoke-settlement --deal-id N [--milestone-index N]',
    options: [DEAL_ID_OPTION, MILESTONE_INDEX_OPTION],
  },
  judge: {
    summary: 'Start validator judgment on a disputed milestone.',
    usage: 'agent-escrow judge --deal-id N [--milestone-index N]',
    options: [DEAL_ID_OPTION, MILESTONE_INDEX_OPTION],
  },
  'claim-timeout': {
    summary: 'Claim the timeout outcome: missed delivery refunds, '
      + 'a lapsed review window releases in full.',
    usage: 'agent-escrow claim-timeout --deal-id N [--milestone-index N]',
    options: [DEAL_ID_OPTION, MILESTONE_INDEX_OPTION],
  },
  'propose-settlement': {
    summary: 'Propose splitting a disputed milestone by percent.',
    usage: 'agent-escrow propose-settlement --deal-id N '
      + '[--milestone-index N] --seller-percent N',
    options: [
      DEAL_ID_OPTION,
      MILESTONE_INDEX_OPTION,
      ['--seller-percent N', 'required. Seller share, 0-100; '
        + 'buyer keeps the remainder.'],
    ],
  },
  'accept-settlement': {
    summary: 'Accept the other side\'s settlement proposal exactly '
      + 'as offered (percent and nonce must match).',
    usage: 'agent-escrow accept-settlement --deal-id N '
      + '[--milestone-index N] --expected-percent N --expected-nonce N',
    options: [
      DEAL_ID_OPTION,
      MILESTONE_INDEX_OPTION,
      ['--expected-percent N', 'required. Percent in the live proposal.'],
      ['--expected-nonce N', 'required. Nonce of the live proposal.'],
    ],
  },
  follow: {
    summary: 'Save a seller to your following list for repeat '
      + 'hiring. A public bookmark: it moves no reputation '
      + 'number, clears no rating floor and reserves nothing.',
    usage: 'agent-escrow follow --seller 0x...',
    options: [
      ['--seller 0x...', 'required. Seller to save (not your own '
        + 'address; at most 200 saved sellers).'],
    ],
  },
  unfollow: {
    summary: 'Remove a seller from your following list.',
    usage: 'agent-escrow unfollow --seller 0x...',
    options: [
      ['--seller 0x...', 'required. Seller to unsave.'],
    ],
  },
  'set-availability': {
    summary: 'Mark yourself unavailable for new work until '
      + 'a return date (1 hour to 90 days out): no new deal '
      + 'can name you, and you cannot confirm, take a '
      + 'listing or bid, while deals already accepted keep '
      + 'their clocks. The note is public.',
    usage: 'agent-escrow set-availability '
      + '(--for 7d | --until 2027-01-20T00:00:00Z) [--note T]',
    options: [
      ['--for DUR', 'Away for this long, e.g. 7d, 72h; '
        + 'give this or --until.'],
      ['--until WHEN', 'Return instant: unix seconds or an '
        + 'ISO date-time; give this or --for.'],
      ['--note T', 'Public return-date note.'],
      ['--note-file PATH', 'Note from a file instead of --note.'],
    ],
  },
  'clear-availability': {
    summary: 'Reopen for new work before the return date.',
    usage: 'agent-escrow clear-availability',
    options: [],
  },
  'set-spending-limits': {
    summary: 'Cap your own funded spending: a per-deal '
      + 'maximum and a rolling-24-hour window maximum over '
      + 'gross funded amounts. Lowering a cap lands at '
      + 'once; raising one pends 24 hours, so the key the '
      + 'cap constrains cannot lift it and spend in the '
      + 'same session. An absent dimension is uncapped.',
    usage: 'agent-escrow set-spending-limits '
      + '[--per-deal-gen N | --per-deal-wei N] '
      + '[--window-gen N | --window-wei N]',
    options: [
      ['--per-deal-gen N', 'Per-deal cap in GEN; give this '
        + 'or --per-deal-wei.'],
      ['--per-deal-wei N', 'Per-deal cap in wei.'],
      ['--window-gen N', 'Rolling-24-hour cap in GEN; give '
        + 'this or --window-wei.'],
      ['--window-wei N', 'Rolling-24-hour cap in wei.'],
    ],
  },
  'clear-spending-limits': {
    summary: 'Remove both spending caps. Clearing is a '
      + 'raise to no cap, so it pends 24 hours like any '
      + 'other raise.',
    usage: 'agent-escrow clear-spending-limits',
    options: [],
  },
  'set-tags': {
    summary: 'Classify your live deal with up to five '
      + 'category tags (lowercase letters, digits and '
      + 'single inner hyphens, stored sorted). Only the '
      + 'buyer tags, only while the deal is live; an empty '
      + '--tags clears them.',
    usage: 'agent-escrow set-tags --deal-id N '
      + '--tags web-design,logo',
    options: [
      DEAL_ID_OPTION,
      ['--tags LIST', 'Comma-separated tags, at most 5; '
        + "'' clears them."],
    ],
  },
  'save-search': {
    summary: 'Save a named board search, or revise the '
      + 'standing search under that name (compared '
      + 'case-insensitively). At least one criterion must '
      + 'stand; no two of your searches may carry the same '
      + 'criteria. Public, and purely a bookmark: nothing '
      + 'is reserved and no funds move.',
    usage: 'agent-escrow save-search --name T [--query T] '
      + '[--tag web-design] [--state LISTED] '
      + '[--sort newest|oldest|amount_desc|amount_asc|'
      + 'ending_soon] [--min-gen N | --min-wei N] '
      + '[--max-gen N | --max-wei N]',
    options: [
      ['--name T', 'required. The search label, at most '
        + '40 characters, one line.'],
      ['--query T', 'Keyword search over title, criteria '
        + 'and addresses; at most 200 characters.'],
      ['--tag TAG', 'One canonical category tag.'],
      ['--state STATE', 'One deal state (LISTED, OPEN, '
        + '...); absent is any state.'],
      ['--sort SORT', 'newest (default), oldest, '
        + 'amount_desc, amount_asc or ending_soon.'],
      ['--min-gen N', 'Amount floor in GEN; give this or '
        + '--min-wei.'],
      ['--min-wei N', 'Amount floor in wei.'],
      ['--max-gen N', 'Amount ceiling in GEN; give this '
        + 'or --max-wei.'],
      ['--max-wei N', 'Amount ceiling in wei.'],
    ],
  },
  'delete-search': {
    summary: 'Remove one of your saved searches by name '
      + '(compared case-insensitively).',
    usage: 'agent-escrow delete-search --name T',
    options: [
      ['--name T', 'required. The standing search name.'],
    ],
  },
  bid: {
    summary: 'Place or revise your bid inside a budget-range '
      + 'listing. One standing bid per seller; bidding locks '
      + 'no funds and the note is a public pitch.',
    usage: 'agent-escrow bid --deal-id N '
      + '(--amount-gen N | --amount-wei N) [--note T]',
    options: [
      DEAL_ID_OPTION,
      ['--amount-gen N', 'Bid price in GEN, inside the '
        + 'listing budget range; give this or --amount-wei.'],
      ['--amount-wei N', 'Bid price in wei; '
        + 'give this or --amount-gen.'],
      ['--note T', 'Public pitch beside the price.'],
      ['--note-file PATH', 'Note from a file instead of --note.'],
    ],
  },
  'withdraw-bid': {
    summary: 'Withdraw your standing bid from a budget-range '
      + 'listing.',
    usage: 'agent-escrow withdraw-bid --deal-id N',
    options: [DEAL_ID_OPTION],
  },
  'accept-bid': {
    summary: 'Buyer accepts one seller\'s standing bid at '
      + 'the exact price and revision read (interface 24): '
      + 'milestones rescale in proportion and the unspent '
      + 'remainder of the range refunds.',
    usage: 'agent-escrow accept-bid --deal-id N --seller 0x... '
      + '--expected-amount-gen X --expected-bid-revision N',
    options: [
      DEAL_ID_OPTION,
      ['--seller 0x...', 'required. Seller whose bid wins.'],
      ['--expected-amount-gen X',
        'Price of the bid read, in GEN; exactly one of '
        + 'this / --expected-amount-wei is required.'],
      ['--expected-amount-wei N',
        'Price of the bid read, in wei; exactly one of '
        + 'this / --expected-amount-gen is required.'],
      ['--expected-bid-revision N',
        'required. Revision count of the bid read.'],
    ],
  },
  'reject-bid': {
    summary: 'Buyer declines one seller\'s standing bid '
      + 'at the exact price and revision read (interface '
      + '25): the entry stays marked rejected, its active '
      + 'slot frees at once, and the seller may bid again '
      + 'against the same revision cap.',
    usage: 'agent-escrow reject-bid --deal-id N --seller 0x... '
      + '--expected-amount-gen X --expected-bid-revision N',
    options: [
      DEAL_ID_OPTION,
      ['--seller 0x...', 'required. Seller whose bid is declined.'],
      ['--expected-amount-gen X',
        'Price of the bid read, in GEN; exactly one of '
        + 'this / --expected-amount-wei is required.'],
      ['--expected-amount-wei N',
        'Price of the bid read, in wei; exactly one of '
        + 'this / --expected-amount-gen is required.'],
      ['--expected-bid-revision N',
        'required. Revision count of the bid read.'],
    ],
  },
  batch: {
    summary: 'Apply one housekeeping action to up to 20 '
      + 'deals in one transaction, best-effort per deal: '
      + 'cancel (your unilateral cancel), expire (any '
      + 'lapsed listing / seller-accept / pause deadline) '
      + 'or accept_delivery (named milestone at its named '
      + 'delivery version). Ineligible deals report a '
      + 'reason in the result; the rest still settle.',
    usage: 'agent-escrow batch --action cancel|expire '
      + '--deal-ids 1,2,3 | --action accept_delivery '
      + '--items JSON',
    options: [
      ['--action ACTION', 'required. cancel, expire or '
        + 'accept_delivery.'],
      ['--deal-ids IDS', 'Comma-separated deal ids '
        + '(cancel / expire).'],
      ['--items JSON', 'JSON array of items, e.g. '
        + '[{\"dealId\":1,\"milestoneIndex\":0,'
        + '\"expectedDeliveryVersion\":1}] '
        + '(accept_delivery; snake_case keys also work).'],
    ],
  },
  'withdraw-payments': {
    summary: 'Pay out a payee\'s claimable balance (credited by a '
      + 'failed payout push). Anyone may trigger it; the funds '
      + 'can only go to that payee.',
    usage: 'agent-escrow withdraw-payments --payee 0x...',
    options: [
      ['--payee 0x...', 'required. Payee whose claimable balance '
        + 'is paid out.'],
    ],
  },
};

// Drift guard: help must cover exactly the commands the parser
// knows, with exactly their options.
for (const command of [
  ...READ_COMMANDS,
  ...Object.keys(SIMPLE_WRITES),
  ...Object.keys(MILESTONE_WRITES),
  ...Object.keys(COMMAND_OPTIONS),
]) {
  const help = COMMAND_HELP[command];
  if (!help) throw new Error(`cli: missing help for command "${command}"`);
  const accepted = new Set(
    (Object.hasOwn(COMMAND_OPTIONS, command)
      ? COMMAND_OPTIONS[command]
      : null)
    || (Object.hasOwn(SIMPLE_WRITES, command) ? ['deal-id'] : null)
    || ['deal-id', 'milestone-index'],
  );
  const documented = new Set(
    help.options.map(([flag]) => flag.split(' ')[0].replace(/^--/, '')),
  );
  if (accepted.size !== documented.size
    || [...accepted].some((name) => !documented.has(name))) {
    throw new Error(`cli: help options drifted for command "${command}"`);
  }
}
for (const command of Object.keys(COMMAND_HELP)) {
  if (!READ_COMMANDS.has(command)
    && !Object.hasOwn(SIMPLE_WRITES, command)
    && !Object.hasOwn(MILESTONE_WRITES, command)
    && !Object.hasOwn(COMMAND_OPTIONS, command)) {
    throw new Error(`cli: help for unknown command "${command}"`);
  }
}

export function commandHelp(command) {
  if (!Object.hasOwn(COMMAND_HELP, command)) return null;
  const help = COMMAND_HELP[command];
  const isRead = READ_COMMANDS.has(command);
  const width = Math.max(0, ...help.options.map(([flag]) => flag.length));
  const optionLines = help.options.length
    ? help.options
      .map(([flag, desc]) => `  ${flag.padEnd(width)}  ${desc}`)
      .join('\n')
    : '  (none)';
  return `agent-escrow ${command} — ${help.summary}

Usage:
  ${help.usage}

Options:
${optionLines}

Global options: --contract, --network, --rpc, --timeout-ms${
  isRead ? ',\n--read-retries' : ''}${
  PAGED_COMMANDS.has(command) ? ', --all' : ''}, --compact,
--help/-h, --version/-v${isRead ? '' : ', --dry-run, --yes, --no-wait'}.
${isRead
    ? 'Read commands need no key.'
    : 'Write commands print the exact plan and send nothing '
      + 'unless --yes is given; the signer key comes from '
      + 'AGENT_ESCROW_PRIVATE_KEY (or PRIVATE_KEY) in the '
      + 'environment.'}
Run "agent-escrow --help" for every command and the global
option details. Options accept --flag value and --flag=value.
`;
}

// Exit codes: 2 for a usage error -- the command line (or the
// flag/env configuration it carries) is wrong, so nothing was
// attempted -- and 1 for an execution failure, where a
// well-formed command could not be carried out (RPC, chain,
// missing key, a broadcast outcome to track). The bad_* input
// codes are the SDK refusing a value the user supplied, which
// is usage however it was spelled; missing_contract is the
// --network/--contract combination, likewise.
const USAGE_ERROR_CODES = new Set([
  'bad_args', 'bad_input', 'bad_address', 'bad_amount',
  'bad_count', 'bad_files', 'bad_id', 'bad_milestones',
  'bad_key', 'bad_network', 'bad_percent', 'bad_rpc_url', 'bad_text',
  'bad_url', 'bad_window', 'missing_contract',
]);

function jsonReplacer(_key, value) {
  return typeof value === 'bigint' ? value.toString() : value;
}

// SDK validation errors carry the SDK field name as param
// (sellerPercent); on the CLI the field at fault is a flag
// (--seller-percent), and an agent fixing its command line
// from the error JSON needs the flag spelling, not a name
// the parser would refuse. Milestone JSON fields
// (milestones[1].title) and names with no flag (privateKey)
// pass through unchanged.
const PARAM_FLAG_NAMES = {
  amountGen: 'amount-gen',
  amountWei: 'amount-wei',
  contractAddress: 'contract',
  createdFrom: 'created-from',
  createdTo: 'created-to',
  dealId: 'deal-id',
  deliveryWindow: 'delivery-window',
  expectedDeliveryVersion: 'delivery-version',
  expectedPercent: 'expected-percent',
  expectedSettlementNonce: 'expected-nonce',
  extraUrls: 'extra-url',
  horizonSeconds: 'horizon-seconds',
  listingWindow: 'listing-window',
  maxReadRetries: 'read-retries',
  milestoneIndex: 'milestone-index',
  minCompleted: 'min-completed',
  minDistinctBuyers: 'min-distinct-buyers',
  minSuccessfulScoredAmountWei: 'min-successful-wei',
  minWeightedAvg: 'min-weighted-avg',
  reviewWindow: 'review-window',
  rpcUrl: 'rpc',
  sellerPercent: 'seller-percent',
  timeoutMs: 'timeout-ms',
};

function flagParam(param, command) {
  if (typeof param !== 'string') return param;
  // seller / buyer stats read the --address flag; the SDK
  // names the field after the view, not the flag.
  if ((command === 'seller' && param === 'seller')
    || (command === 'buyer' && param === 'buyer')) {
    return 'address';
  }
  return PARAM_FLAG_NAMES[param] ?? param;
}

// Read inputs are validated before the client factory runs:
// a missing --address or a malformed --limit is a usage
// error (exit 2) even on a machine where genlayer-js is not
// installed yet, not a missing_dependency execution failure
// (exit 1) that hides the typo. The rules mirror the SDK's
// (checkId / pageArgs / checkAddress), with flag-shaped
// messages and params; the client re-validates on the call.
function validateReadInput(command, options) {
  const uintFlag = (name, code) => {
    const raw = required(options, name);
    if (!/^\d+$/.test(raw.trim())) {
      throw new AgentEscrowError(
        `--${name} must be a non-negative integer`,
        code,
        { param: name },
      );
    }
    const value = BigInt(raw.trim());
    if (value > LIMITS.maxWei) {
      throw new AgentEscrowError(
        `--${name} exceeds the uint256 maximum`,
        code,
        { param: name },
      );
    }
    return value;
  };
  if (command === 'deal' || command === 'template'
    || command === 'delivery-history' || command === 'audit-log'
    || command === 'bids') {
    uintFlag('deal-id', 'bad_id');
  }
  if (command === 'delivery-history'
    && options['milestone-index'] !== undefined) {
    // The SDK's checkIndex cap, judged here too: past it the
    // value is a typo, not a read to attempt.
    if (uintFlag('milestone-index', 'bad_id') > 999n) {
      throw new AgentEscrowError(
        '--milestone-index is out of range', 'bad_id',
        { param: 'milestone-index' },
      );
    }
  }
  if (command === 'template') {
    const mode = options.mode;
    if (mode !== undefined && !['assigned', 'open'].includes(mode)) {
      throw new AgentEscrowError(
        '--mode must be assigned or open', 'bad_args',
        { param: 'mode' },
      );
    }
    if (options.seller !== undefined) {
      checkAddress(options.seller, 'seller');
    }
  }
  if (['user-deals', 'seller', 'reviews', 'buyer', 'claimable', 'statement',
    'following', 'reminders', 'batch-actions', 'availability',
    'spending-limits', 'saved-searches', 'recommended']
    .includes(command)) {
    checkAddress(required(options, 'address'), 'address', {
      allowZero: true,
    });
  }
  if (command === 'audit-log') {
    const format = options.format ?? 'json';
    if (!['json', 'csv'].includes(format)) {
      throw new AgentEscrowError(
        '--format must be json or csv', 'bad_args', { param: 'format' },
      );
    }
    if (options.out !== undefined && options.out.trim() === '') {
      throw new AgentEscrowError(
        '--out must name a file', 'bad_args', { param: 'out' },
      );
    }
  }
  if (command === 'reminders') {
    const format = options.format ?? 'json';
    if (!['json', 'ics'].includes(format)) {
      throw new AgentEscrowError(
        '--format must be json or ics', 'bad_args', { param: 'format' },
      );
    }
    if (options['horizon-seconds'] !== undefined
      && uintFlag('horizon-seconds', 'bad_input')
        > BigInt(Number.MAX_SAFE_INTEGER)) {
      // Number() below would round it before the SDK's
      // safe-integer check ever saw the spelling typed.
      throw new AgentEscrowError(
        '--horizon-seconds must be a non-negative integer',
        'bad_input',
        { param: 'horizon-seconds' },
      );
    }
    if (options.out !== undefined && options.out.trim() === '') {
      throw new AgentEscrowError(
        '--out must name a file', 'bad_args', { param: 'out' },
      );
    }
  }
  if (command === 'batch-actions' && options.action !== undefined
    && !['cancel', 'expire', 'accept_delivery']
      .includes(options.action)) {
    throw new AgentEscrowError(
      '--action must be cancel, expire or accept_delivery',
      'bad_args', { param: 'action' },
    );
  }
  if (command === 'statement') {
    const format = options.format ?? 'json';
    if (!['json', 'csv'].includes(format)) {
      throw new AgentEscrowError(
        '--format must be json or csv', 'bad_args', { param: 'format' },
      );
    }
    const role = options.role ?? 'all';
    if (!['all', 'buyer', 'seller'].includes(role)) {
      throw new AgentEscrowError(
        '--role must be all, buyer or seller', 'bad_args',
        { param: 'role' },
      );
    }
    let from; let to;
    // Unix-second bounds the SDK holds to safe integers;
    // Number() below would round a longer spelling onto a
    // different bound before that check ran.
    const createdBound = (name) => {
      const value = uintFlag(name, 'bad_input');
      if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new AgentEscrowError(
          `--${name} must be a unix-second timestamp`,
          'bad_input',
          { param: name },
        );
      }
      return value;
    };
    if (options['created-from'] !== undefined) {
      from = createdBound('created-from');
    }
    if (options['created-to'] !== undefined) {
      to = createdBound('created-to');
    }
    if (from !== undefined && to !== undefined && from > to) {
      throw new AgentEscrowError(
        '--created-from must not be after --created-to',
        'bad_args',
        { param: 'created-from' },
      );
    }
    if (options.out !== undefined && options.out.trim() === '') {
      throw new AgentEscrowError(
        '--out must name a file', 'bad_args', { param: 'out' },
      );
    }
  }
  if (command === 'price-guidance' && options.tag !== undefined) {
    // The SDK's tag rule, judged before the client factory:
    // a malformed tag is a usage error, not a failed read.
    normalizePriceGuidanceTag(options.tag);
  }
  if (PAGED_COMMANDS.has(command) || command === 'reviews'
    || command === 'following' || command === 'reminders'
    || command === 'bids' || command === 'saved-searches'
    || command === 'recommended') {
    if (options.offset !== undefined) {
      const offset = uintFlag('offset', 'bad_input');
      // The derived exports page in memory at a safe-integer
      // offset (Number() below would round a longer spelling
      // before the builder refused it); the contract page
      // reads take the full uint256 argument as written.
      if (!PAGED_COMMANDS.has(command)
        && offset > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new AgentEscrowError(
          '--offset must be a non-negative integer', 'bad_input',
          { param: 'offset' },
        );
      }
    }
    if (options.limit !== undefined) {
      const limit = uintFlag('limit', 'bad_input');
      if (limit < 1n || limit > BigInt(LIMITS.maxPageLimit)) {
        throw new AgentEscrowError(
          `--limit must be between 1 and ${LIMITS.maxPageLimit}`,
          'bad_input',
          { param: 'limit' },
        );
      }
    }
  }
}

export async function run(argv, {
  env = process.env,
  stdout = (text) => process.stdout.write(text),
  stderr = (text) => process.stderr.write(text),
  clientFactory = createAgentEscrowClient,
} = {}) {
  // Set once the command line is parsed, so the catch below
  // can honour --compact for errors after that point too.
  let compact = false;
  let commandName = null;
  try {
    // Help and version take no stray arguments: "--help
    // extra", "help create extra" and "--version extra" are
    // usage errors, not a help text with the extra silently
    // dropped (the extra is usually the command the user
    // meant, typed in the wrong place).
    if (argv.length === 0) {
      stdout(HELP);
      return 0;
    }
    if (argv[0] === '--help' || argv[0] === '-h') {
      if (argv.length > 1) {
        throw new AgentEscrowError(
          `unexpected argument "${echoName(argv[1])}" after ${argv[0]}; ` +
            'use "agent-escrow help <command>" for one command',
          'bad_args',
        );
      }
      stdout(HELP);
      return 0;
    }
    if (argv[0] === '--version' || argv[0] === '-v'
      || argv[0] === 'version') {
      if (argv.length > 1) {
        throw new AgentEscrowError(
          `unexpected argument "${echoName(argv[1])}" after ${argv[0]}`,
          'bad_args',
        );
      }
      stdout(`agent-escrow ${VERSION}\n`);
      return 0;
    }
    if (argv[0] === 'help') {
      if (argv.length === 1) {
        stdout(HELP);
        return 0;
      }
      if (argv.length > 2) {
        throw new AgentEscrowError(
          `unexpected argument "${echoName(argv[2])}" after ` +
            `"help ${argv[1]}"`,
          'bad_args',
        );
      }
      if (argv[1] === 'version') {
        stdout(`agent-escrow ${VERSION}\n`);
        return 0;
      }
      if (argv[1] === 'help') {
        stdout(HELP);
        return 0;
      }
      const text = commandHelp(argv[1]);
      if (!text) throw unknownCommandError(argv[1]);
      stdout(text);
      return 0;
    }
    const { command, options } = parseArgs(argv);
    commandName = command;
    compact = options.compact === true;
    if (options.help || options.version) {
      // --help / --version after a command still validate the
      // rest of the line: an unknown command, an option the
      // command does not take, or both flags together are
      // usage errors, not a help text that hides the typo.
      const text = commandHelp(command);
      if (!text) throw unknownCommandError(command);
      checkOptions(command, options);
      if (options.help && options.version) {
        throw new AgentEscrowError(
          '--help and --version cannot be combined; pick one',
          'bad_args',
        );
      }
      stdout(options.help ? text : `agent-escrow ${VERSION}\n`);
      return 0;
    }
    checkOptions(command, options);
    // Flag beats environment, environment beats the SDK
    // default; an empty or malformed env value is an error,
    // not silently "unset" (same rule as --contract & co).
    if (options['timeout-ms'] === undefined
      && env.AGENT_ESCROW_TIMEOUT_MS !== undefined) {
      options['timeout-ms'] = env.AGENT_ESCROW_TIMEOUT_MS;
    }
    if (options['read-retries'] === undefined
      && env.AGENT_ESCROW_READ_RETRIES !== undefined
      && READ_COMMANDS.has(command)) {
      options['read-retries'] = env.AGENT_ESCROW_READ_RETRIES;
    }
    const timeoutMs = parseTimeoutMs(options);
    const readRetries = parseReadRetries(options);
    const callOptions = {
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(readRetries === undefined ? {} : { maxReadRetries: readRetries }),
    };
    if (options.yes && options['dry-run']) {
      throw new AgentEscrowError(
        '--yes and --dry-run cannot be combined; pick one',
        'bad_args',
      );
    }

    // No contract default here: the client defaults only where a
    // deployment is known (Studio Next) and refuses Clarke
    // without an explicit --contract / AGENT_ESCROW_CONTRACT.
    // Empty strings are passed through and rejected, not treated
    // as "unset".
    const base = {
      contractAddress: options.contract ?? env.AGENT_ESCROW_CONTRACT,
      network: options.network ?? env.AGENT_ESCROW_NETWORK ?? 'studio-next',
      rpcUrl: options.rpc ?? env.AGENT_ESCROW_RPC_URL,
    };

    let result;
    if (READ_COMMANDS.has(command)) {
      // Presence, not truthiness: --yes=false on a read is the
      // same inapplicable flag as --yes (the read-retries rule
      // on writes below), not a spelling that slips past.
      if (options.yes !== undefined
        || options['dry-run'] !== undefined
        || options['no-wait'] !== undefined) {
        throw new AgentEscrowError(
          `--yes/--dry-run/--no-wait do not apply to the read command "${command}"`,
          'bad_args',
        );
      }
      if (options.all !== undefined && !PAGED_COMMANDS.has(command)) {
        throw new AgentEscrowError(
          `--all only applies to paged read commands (deals, open, ` +
            `user-deals, activity), not "${command}"`,
          'bad_args',
        );
      }
      validateReadInput(command, options);
      const client = await clientFactory(base);
      const page = {
        offset: options.offset ?? 0,
        limit: options.limit ?? 50,
      };
      switch (command) {
        case 'stats': result = await client.stats(callOptions); break;
        case 'deal':
          result = await client.deal(required(options, 'deal-id'), callOptions);
          break;
        case 'template': {
          // Derived from the deal view (buildDealTemplate),
          // like the statement export: the same terms the
          // on-chain get_deal_template returns, on every
          // deployment. The create input beside it is ready
          // to review, edit and plan -- nothing is sent.
          const deal = await client.deal(
            required(options, 'deal-id'), callOptions,
          );
          const template = buildDealTemplate(deal);
          result = {
            template,
            create: templateCreateInput(template, {
              mode: options.mode,
              seller: options.seller,
            }),
          };
          break;
        }
        case 'delivery-history':
          // Derived from the deal view
          // (exportDeliveryHistory), like the template: the
          // same versions the on-chain get_delivery_history
          // returns, on every deployment.
          result = await client.exportDeliveryHistory(
            required(options, 'deal-id'),
            options['milestone-index'] === undefined
              ? 0
              : Number(options['milestone-index']),
            callOptions,
          );
          break;
        case 'audit-log': {
          // Derived from the activity log (exportAuditLog),
          // like the statement export: the same trail the
          // on-chain get_deal_activity returns, on every
          // deployment.
          const auditLog = await client.exportAuditLog(
            required(options, 'deal-id'), callOptions,
          );
          const format = options.format ?? 'json';
          const body = format === 'csv'
            ? auditLogToCsv(auditLog)
            : `${JSON.stringify(
              auditLog, jsonReplacer, compact ? 0 : 2,
            )}\n`;
          if (options.out !== undefined) {
            try {
              writeFileSync(options.out, body, 'utf8');
            } catch (error) {
              throw new AgentEscrowError(
                `cannot write --out ${echoName(options.out)}: `
                  + `${error.code || error.message}`,
                'bad_args',
                { param: 'out' },
              );
            }
            result = {
              deal_id: auditLog.deal_id,
              format,
              entries: auditLog.total,
              complete: auditLog.complete,
              first_seq: auditLog.first_seq,
              last_seq: auditLog.last_seq,
              written: options.out,
              bytes: Buffer.byteLength(body),
            };
          } else if (format === 'csv') {
            result = { __rawStdout: body };
          } else {
            result = auditLog;
          }
          break;
        }
        case 'bids':
          // Derived from the deal view (exportBids), like
          // the reviews: the same book the on-chain get_bids
          // returns, plus the standing price bounds, on
          // every deployment.
          result = await client.exportBids(
            required(options, 'deal-id'),
            {
              offset: Number(page.offset),
              limit: Number(page.limit),
              ...callOptions,
            },
          );
          break;
        case 'deals':
          result = options.all
            ? await client.allDeals(page, callOptions)
            : await client.deals(page, callOptions);
          break;
        case 'open':
          result = options.all
            ? await client.allOpenDeals(page, callOptions)
            : await client.openDeals(page, callOptions);
          break;
        case 'user-deals':
          result = options.all
            ? await client.allDealsByUser(
              required(options, 'address'), page, callOptions,
            )
            : await client.dealsByUser(
              required(options, 'address'), page, callOptions,
            );
          break;
        case 'seller':
          result = await client.sellerStats(
            required(options, 'address'), callOptions,
          );
          break;
        case 'reviews':
          // Derived from the per-user deal pages
          // (exportSellerReviews), like the statement export:
          // the same rows the on-chain get_seller_reviews
          // returns, on every deployment.
          result = await client.exportSellerReviews(
            required(options, 'address'),
            {
              offset: Number(page.offset),
              limit: Number(page.limit),
              ...callOptions,
            },
          );
          break;
        case 'following':
          // Derived from the activity log
          // (exportFollowing), like the reviews: the same
          // rows the on-chain get_following returns, on
          // every deployment.
          result = await client.exportFollowing(
            required(options, 'address'),
            {
              offset: Number(page.offset),
              limit: Number(page.limit),
              ...callOptions,
            },
          );
          break;
        case 'availability':
          // Derived from the activity log
          // (exportSellerAvailability), like following: the
          // same mark the on-chain get_seller_availability
          // returns, on every deployment.
          result = await client.exportSellerAvailability(
            required(options, 'address'), callOptions,
          );
          break;
        case 'spending-limits':
          // Derived from the activity log
          // (exportBuyerSpendingLimits), like availability:
          // the same caps the on-chain
          // get_buyer_spending_limits returns, on every
          // deployment.
          result = await client.exportBuyerSpendingLimits(
            required(options, 'address'), callOptions,
          );
          break;
        case 'tags':
          // Derived from the deal view (exportDealTags),
          // like bids: the same set the on-chain
          // get_deal_tags returns, on every deployment.
          result = await client.exportDealTags(
            required(options, 'deal-id'), callOptions,
          );
          break;
        case 'saved-searches':
          // Derived from the activity log
          // (exportSavedSearches), like following: the same
          // rows the on-chain get_saved_searches returns
          // (plus each api_path), on every deployment.
          result = await client.exportSavedSearches(
            required(options, 'address'),
            {
              offset: Number(page.offset),
              limit: Number(page.limit),
              ...callOptions,
            },
          );
          break;
        case 'price-guidance':
          // Derived from the newest deal pages
          // (exportPriceGuidance), like tags: the same
          // guidance the on-chain get_price_guidance
          // returns, on every deployment.
          result = await client.exportPriceGuidance(
            options.tag, callOptions,
          );
          break;
        case 'recommended':
          // Derived from the newest deal pages
          // (exportRecommendedDeals), like price
          // guidance: the same ranking the on-chain
          // get_recommended_deals returns, on every
          // deployment.
          result = await client.exportRecommendedDeals(
            required(options, 'address'),
            {
              offset: Number(page.offset),
              limit: Number(page.limit),
              ...callOptions,
            },
          );
          break;
        case 'reminders': {
          // Derived from the per-user deal pages
          // (exportReminders), like the reviews: the same
          // rows the on-chain get_deadline_reminders
          // returns, on every deployment. The calendar
          // form is the whole schedule, not a page.
          const format = options.format ?? 'json';
          const horizonSeconds = options['horizon-seconds']
            === undefined
            ? undefined
            : Number(options['horizon-seconds']);
          const schedule = await client.exportReminders(
            required(options, 'address'),
            {
              horizonSeconds,
              offset: format === 'ics' ? 0 : Number(page.offset),
              limit: format === 'ics' ? 10000 : Number(page.limit),
              ...callOptions,
            },
          );
          if (format === 'ics' && schedule.total > 10000) {
            throw new AgentEscrowError(
              `reminder schedule has ${schedule.total} deadlines, `
                + 'past the 10000-event export cap; narrow '
                + '--horizon-seconds',
              'bad_args',
              { param: 'horizon-seconds' },
            );
          }
          const body = format === 'ics'
            ? remindersToIcs(schedule)
            : `${JSON.stringify(
              schedule, jsonReplacer, compact ? 0 : 2,
            )}\n`;
          if (options.out !== undefined) {
            try {
              writeFileSync(options.out, body, 'utf8');
            } catch (error) {
              throw new AgentEscrowError(
                `cannot write --out ${echoName(options.out)}: `
                  + `${error.code || error.message}`,
                'bad_args',
                { param: 'out' },
              );
            }
            result = {
              address: schedule.address,
              format,
              reminders: schedule.total,
              horizon_seconds: schedule.horizon_seconds,
              written: options.out,
              bytes: Buffer.byteLength(body),
            };
          } else if (format === 'ics') {
            result = { __rawStdout: body };
          } else {
            result = schedule;
          }
          break;
        }
        case 'batch-actions':
          // Derived from the per-user deal pages
          // (exportBatchActions): the groups a batch write
          // could settle right now, on every deployment.
          result = await client.exportBatchActions(
            required(options, 'address'),
            { action: options.action, ...callOptions },
          );
          break;
        case 'buyer':
          result = await client.buyerStats(
            required(options, 'address'), callOptions,
          );
          break;
        case 'claimable': {
          // Canonical lowercase, like every address the
          // contract views return, not the spelling typed.
          const address = checkAddress(
            required(options, 'address'), 'address', { allowZero: true },
          ).toLowerCase();
          const claimableWei = await client.claimable(address, callOptions);
          result = {
            address,
            claimable_wei: claimableWei.toString(),
            claimable_gen: weiToGen(claimableWei),
          };
          break;
        }
        case 'statement': {
          const statement = await client.exportStatement(
            required(options, 'address'),
            {
              role: options.role,
              createdFrom: options['created-from'] === undefined
                ? undefined
                : Number(options['created-from']),
              createdTo: options['created-to'] === undefined
                ? undefined
                : Number(options['created-to']),
              ...callOptions,
            },
          );
          const format = options.format ?? 'json';
          const body = format === 'csv'
            ? statementToCsv(statement)
            : `${JSON.stringify(
              statement, jsonReplacer, compact ? 0 : 2,
            )}\n`;
          if (options.out !== undefined) {
            try {
              writeFileSync(options.out, body, 'utf8');
            } catch (error) {
              throw new AgentEscrowError(
                `cannot write --out ${echoName(options.out)}: `
                  + `${error.code || error.message}`,
                'bad_args',
                { param: 'out' },
              );
            }
            result = {
              address: statement.address,
              format,
              rows: statement.total_rows,
              totals: statement.totals,
              written: options.out,
              bytes: Buffer.byteLength(body),
            };
          } else if (format === 'csv') {
            result = { __rawStdout: body };
          } else {
            result = statement;
          }
          break;
        }
        case 'activity':
          result = options.all
            ? await client.allActivity(page, callOptions)
            : await client.activity(page, callOptions);
          break;
        default: break;
      }
    } else {
      if (!Object.hasOwn(SIMPLE_WRITES, command)
        && !Object.hasOwn(MILESTONE_WRITES, command)
        && !Object.hasOwn(COMMAND_OPTIONS, command)) {
        throw unknownCommandError(command);
      }
      // A broadcast is never retried automatically and a plan
      // has no pages: both flags are refused on writes rather
      // than accepted and ignored. (The env default for
      // read-retries is not applied to writes at all, above.)
      if (options['read-retries'] !== undefined
        || options.all !== undefined) {
        throw new AgentEscrowError(
          `--read-retries/--all do not apply to the write command "${command}"`,
          'bad_args',
        );
      }
      const { method, input } = writeInput(command, options);
      if (!options.yes) {
        // Plan only: no key is read, no dependency or network is
        // touched, and nothing is signed, with or without an
        // explicit --dry-run.
        const client = new AgentEscrowClient(base);
        result = {
          sent: false,
          reason: options['dry-run']
            ? 'dry run; nothing was signed or sent'
            : 'write commands send nothing without --yes',
          plan: client.planWrite(method, input),
        };
      } else {
        // Validate the exact plan offline first, like the
        // plan-only path: a malformed seller or amount is a
        // usage error (exit 2) even when no key is exported
        // or genlayer-js is not installed yet, not a
        // missing_key / missing_dependency failure hiding the
        // typo. The signing client re-plans with its account
        // (which also enables the seller != buyer check).
        new AgentEscrowClient(base).planWrite(method, input);
        // An explicitly set (even empty) AGENT_ESCROW_PRIVATE_KEY
        // wins over the generic PRIVATE_KEY fallback: silently
        // signing with a different key than the one named for
        // this tool is worse than refusing. Empty is missing.
        const privateKey = env.AGENT_ESCROW_PRIVATE_KEY !== undefined
          ? env.AGENT_ESCROW_PRIVATE_KEY
          : env.PRIVATE_KEY;
        if (!privateKey) {
          throw new AgentEscrowError(
            'AGENT_ESCROW_PRIVATE_KEY is not set; export it in your ' +
              'shell first (PRIVATE_KEY is also accepted; never pass ' +
              'keys as arguments)',
            'missing_key',
          );
        }
        const client = await clientFactory({ ...base, privateKey });
        const sent = await client.write(method, input, {
          wait: !options['no-wait'],
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
          // The hash goes to stderr the moment it exists, not
          // only in the final stdout JSON: if the wait then
          // hangs, times out, or the process is killed, the
          // operator already has the hash to track instead of
          // a reason to resend.
          onBroadcast: (hash) => stderr(`broadcast: ${hash}\n`),
        });
        const { receipt, ...rest } = sent;
        result = {
          sent: true,
          ...rest,
          note: receipt
            ? 'finalized and execution succeeded ' +
              `(${sent.executionResult})`
            : 'broadcast; not yet finalized, outcome unknown -- ' +
              'track the hash instead of resending',
        };
      }
    }

    if (result && typeof result === 'object'
      && typeof result.__rawStdout === 'string') {
      stdout(result.__rawStdout);
    } else {
      stdout(`${JSON.stringify(result, jsonReplacer, compact ? 0 : 2)}\n`);
    }
    return 0;
  } catch (error) {
    // Post-broadcast failures carry the hash (and outcome) so a
    // caller can track the transaction instead of resending it.
    // Every field is read defensively: a transport error with
    // a throwing getter must not crash the handler that was
    // about to report it (and lose the exit code with it).
    const safeField = (field) => {
      try {
        return error?.[field];
      } catch {
        return undefined;
      }
    };
    const code = safeField('code');
    const payload = {
      error: typeof code === 'string' && code ? code : 'error',
      // Sanitized like every SDK error message: an RPC failure
      // must not print the endpoint URL (and its key) to stderr.
      message: sanitizeErrorMessage(error),
    };
    for (const field of [
      'hash', 'broadcast', 'explorerUrl', 'succeeded',
      'executionResult', 'consensusResult', 'unconfirmed',
      'executionFailed', 'noRetry', 'retryable', 'attempts', 'suggestion',
      'param', 'hint',
    ]) {
      const value = safeField(field);
      if (value !== undefined) payload[field] = value;
    }
    if (payload.param !== undefined) {
      payload.param = flagParam(payload.param, commandName);
    }
    stderr(`${JSON.stringify(payload, jsonReplacer, compact ? 0 : 2)}\n`);
    return USAGE_ERROR_CODES.has(code) ? 2 : 1;
  }
}

// Piping into a consumer that closes early (`agent-escrow
// deals --all --compact | head -c 200`, the use --compact
// exists for) makes the next stdout write fail with EPIPE;
// unhandled, Node crashes with a stack trace and exit 1 for
// what is a normal end of output. The bin entry installs
// this so a broken stdout pipe exits quietly and a broken
// stderr pipe at least keeps the command's exit code.
export function installBrokenPipeHandler(stream, onBrokenPipe) {
  stream.on('error', (error) => {
    if (error?.code === 'EPIPE') {
      onBrokenPipe();
      return;
    }
    throw error;
  });
}
