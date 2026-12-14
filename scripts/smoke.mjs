#!/usr/bin/env node
// Post-deploy smoke test: three small end-to-end paths against a
// freshly deployed DeliveryEscrow.
//
//   accept   buyer creates a deal, seller delivers, buyer accepts
//            and the seller is paid in full.
//   dispute  buyer creates a deal, seller delivers a page that does
//            not meet the criteria, buyer disputes, validators
//            adjudicate from the pinned evidence snapshot and the
//            milestone settles at the verdict share.
//   timeout  buyer creates a deal with the minimum delivery window
//            (1 hour by default), the seller never delivers,
//            claim_timeout refunds the buyer.
//
// Keys come from PRIVATE_KEY (buyer) and SELLER_PRIVATE_KEY (seller)
// environment variables only; buyer and seller must differ. Nothing
// is sent unless --yes is given; --dry-run validates arguments and
// prints the plan without touching the network.
//
// Examples:
//   node scripts/smoke.mjs --dry-run --contract-address 0x...
//   PRIVATE_KEY=... SELLER_PRIVATE_KEY=... node scripts/smoke.mjs \
//     --network studio-next --contract-address 0x... --yes

import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import {
  REPO_ROOT,
  accountFromKey,
  checkAddress,
  checkRpcUrl,
  checkYesDryRun,
  fail,
  genToWei,
  keyFromEnv,
  loadSdk,
  makeClient,
  readJson,
  resolveNetwork,
  sendWrite,
  sleep,
  weiToGen,
} from './lib/common.mjs';

const USAGE = `Usage: node scripts/smoke.mjs --contract-address 0x... [options]

Options:
  --network <name>           studio-next (default, chain 61997) or clarke (chain 4221)
  --contract-address <addr>  deployed escrow (or CONTRACT_ADDRESS env)
  --rpc <url>                override the RPC endpoint, keep the network preset
  --amount-gen <n>           escrow amount per path (default 0.01)
  --delivery-url <url>       public https page the seller delivers
                             (default https://example.com/)
  --paths <list>             comma list of accept,dispute,timeout (default all)
  --timeout-window-seconds <n>
                             delivery window for the timeout path
                             (default 3600, the contract minimum)
  --judge-retries <n>        extra judge_delivery attempts if adjudication
                             fails (default 2)
  --out <path>               evidence JSON to write
                             (default scripts/smoke-<network>.json)
  --dry-run                  validate arguments and print the plan, send nothing
  --yes                      required to actually run the paths
  --help                     show this text

Environment:
  PRIVATE_KEY          buyer private key (required unless --dry-run)
  SELLER_PRIVATE_KEY   seller private key (required unless --dry-run)
  CONTRACT_ADDRESS     fallback for --contract-address
`;

const ALL_PATHS = ['accept', 'dispute', 'timeout'];
const VALID_PERCENTS = [0, 25, 50, 75, 100];

function parse() {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        network: { type: 'string', default: 'studio-next' },
        'contract-address': { type: 'string' },
        rpc: { type: 'string' },
        'amount-gen': { type: 'string', default: '0.01' },
        'delivery-url': { type: 'string', default: 'https://example.com/' },
        paths: { type: 'string', default: ALL_PATHS.join(',') },
        'timeout-window-seconds': { type: 'string', default: '3600' },
        'judge-retries': { type: 'string', default: '2' },
        out: { type: 'string' },
        'dry-run': { type: 'boolean', default: false },
        yes: { type: 'boolean', default: false },
        help: { type: 'boolean', default: false },
      },
    }));
  } catch (error) {
    fail(`${error.message}\n\n${USAGE}`);
  }
  return values;
}

function positiveInt(text, field, { min = 1, max = 3600 } = {}) {
  const value = Number(text);
  if (!Number.isInteger(value) || value < min || value > max) {
    fail(`${field} must be an integer between ${min} and ${max}`);
  }
  return value;
}

class Smoke {
  constructor({ network, rpcUrl, contractAddress, amountWei, deliveryUrl, timeoutWindow, judgeRetries }) {
    this.network = network;
    this.rpcUrl = rpcUrl;
    this.contractAddress = contractAddress;
    this.amountWei = amountWei;
    this.deliveryUrl = deliveryUrl;
    this.timeoutWindow = timeoutWindow;
    this.judgeRetries = judgeRetries;
    this.steps = [];
  }

  async init(buyerKey, sellerKey) {
    const sdk = await loadSdk();
    this.buyer = accountFromKey(sdk, buyerKey);
    this.seller = accountFromKey(sdk, sellerKey);
    if (this.buyer.address.toLowerCase() === this.seller.address.toLowerCase()) {
      throw new Error('buyer and seller must be different accounts');
    }
    this.readClient = makeClient(sdk, this.network, { rpcUrl: this.rpcUrl });
    this.buyerClient = makeClient(sdk, this.network, { account: this.buyer, rpcUrl: this.rpcUrl });
    this.sellerClient = makeClient(sdk, this.network, { account: this.seller, rpcUrl: this.rpcUrl });
  }

  record(pathName, label, hash) {
    this.steps.push({ path: pathName, label, hash });
    console.log(`  ${label}: ${hash}`);
  }

  async write(pathName, label, client, account, functionName, args, value = 0n) {
    const { hash } = await sendWrite(client, this.readClient, {
      account,
      address: this.contractAddress,
      functionName,
      args,
      value,
    });
    this.record(pathName, label, hash);
    return hash;
  }

  async deal(dealId) {
    return readJson(this.readClient, this.contractAddress, 'get_deal', [BigInt(dealId)]);
  }

  async stats() {
    return readJson(this.readClient, this.contractAddress, 'get_stats');
  }

  // Deal ids are sequential from 0, so the count before creation is
  // the id the next deal will get. Confirm it afterwards by buyer.
  async createDeal(pathName, { title, criteria, deliveryWindow }) {
    const before = await this.stats();
    const dealId = Number(before.deal_count);
    await this.write(
      pathName,
      'create_deal',
      this.buyerClient,
      this.buyer,
      'create_deal',
      [this.seller.address, title, criteria, BigInt(deliveryWindow), 86400n],
      this.amountWei,
    );
    const deal = await this.deal(dealId);
    if (!deal || String(deal.buyer).toLowerCase() !== this.buyer.address.toLowerCase()) {
      throw new Error(`${pathName}: deal ${dealId} was not created by the buyer`);
    }
    if (deal.state !== 'PENDING_SELLER_ACCEPT') {
      throw new Error(
        `${pathName}: deal ${dealId} state is ${deal.state}, expected PENDING_SELLER_ACCEPT`,
      );
    }
    await this.write(
      pathName,
      'accept_deal',
      this.sellerClient,
      this.seller,
      'accept_deal',
      [BigInt(dealId)],
    );
    const accepted = await this.deal(dealId);
    if (accepted.state !== 'OPEN') {
      throw new Error(`${pathName}: deal ${dealId} state is ${accepted.state}, expected OPEN`);
    }
    return dealId;
  }

  async deliver(pathName, dealId, note) {
    await this.write(
      pathName,
      'submit_delivery',
      this.sellerClient,
      this.seller,
      'submit_delivery',
      [BigInt(dealId), 0n, this.deliveryUrl, note],
    );
    const deal = await this.deal(dealId);
    const milestone = deal.milestones[0];
    if (deal.state !== 'DELIVERED' || !milestone.evidence_hash) {
      throw new Error(
        `${pathName}: delivery did not pin an evidence snapshot ` +
          `(state ${deal.state}, hash "${milestone.evidence_hash || ''}")`,
      );
    }
    return deal;
  }

  async pathAccept() {
    console.log('path accept: create -> deliver -> accept');
    const dealId = await this.createDeal('accept', {
      title: 'Smoke test: example page',
      criteria:
        'The delivered page is the Example Domain page and shows the ' +
        'heading "Example Domain".',
      deliveryWindow: 3600,
    });
    const delivered = await this.deliver(
      'accept',
      dealId,
      'Delivered page is live at the submitted URL.',
    );
    await this.write(
      'accept',
      'accept_delivery',
      this.buyerClient,
      this.buyer,
      'accept_delivery',
      [BigInt(dealId), 0n, BigInt(delivered.milestones[0].delivery_version)],
    );
    const deal = await this.deal(dealId);
    if (deal.state !== 'RELEASED' || Number(deal.seller_percent) !== 100) {
      throw new Error(
        `accept: deal ${dealId} state ${deal.state}, seller_percent ` +
          `${deal.seller_percent}; expected RELEASED at 100`,
      );
    }
    console.log(`  ok: deal ${dealId} RELEASED, seller paid ${weiToGen(this.amountWei)} GEN`);
    return { deal_id: dealId, state: deal.state, seller_percent: 100 };
  }

  async pathDispute() {
    console.log('path dispute: create -> deliver -> dispute -> judge');
    const dealId = await this.createDeal('dispute', {
      title: 'Smoke test: landing page',
      criteria:
        'The delivered page must show a product headline, a pricing ' +
        'table with three plans, and a working signup form.',
      deliveryWindow: 3600,
    });
    const delivered = await this.deliver(
      'dispute',
      dealId,
      'Landing page is live at the submitted URL.',
    );
    await this.write(
      'dispute',
      'dispute_delivery',
      this.buyerClient,
      this.buyer,
      'dispute_delivery',
      [
        BigInt(dealId),
        0n,
        'The page has no pricing table and no signup form.',
        BigInt(delivered.milestones[0].delivery_version),
      ],
    );
    // Filing the seller response ends the 24-hour evidence period,
    // so adjudication can run immediately after.
    await this.write(
      'dispute',
      'respond_to_dispute',
      this.sellerClient,
      this.seller,
      'respond_to_dispute',
      [BigInt(dealId), 0n, 'The submitted page is the agreed landing page.'],
    );

    // Adjudication can fail without settling (the milestone stays
    // DISPUTED and counts the failure); retry a bounded number of
    // times, then report honestly instead of looping forever.
    // Failures never trigger the fallback early; only the judge
    // deadline (plus its extensions and hard cap) lets
    // claim_timeout settle 50/50 -- a manual follow-up, not a pass.
    let deal = await this.deal(dealId);
    for (let attempt = 0; attempt <= this.judgeRetries && deal.state === 'DISPUTED'; attempt += 1) {
      await this.write(
        'dispute',
        attempt === 0 ? 'judge_delivery' : `judge_delivery (retry ${attempt})`,
        this.buyerClient,
        this.buyer,
        'judge_delivery',
        [BigInt(dealId), 0n],
      );
      deal = await this.deal(dealId);
    }
    if (deal.state !== 'SETTLED' || !VALID_PERCENTS.includes(Number(deal.seller_percent))) {
      const milestone = deal.milestones[0];
      throw new Error(
        `dispute: deal ${dealId} state ${deal.state} after judging ` +
          `(judge_failures ${milestone.judge_failures}, last error ` +
          `"${milestone.last_judge_error || ''}"); adjudication did not settle it`,
      );
    }
    console.log(
      `  ok: deal ${dealId} SETTLED at seller_percent ${deal.seller_percent} ` +
        `(verdict ${deal.verdict})`,
    );
    return {
      deal_id: dealId,
      state: deal.state,
      seller_percent: Number(deal.seller_percent),
      verdict: deal.verdict,
    };
  }

  async pathTimeout() {
    console.log(
      `path timeout: create (${this.timeoutWindow}s window) -> wait -> claim_timeout`,
    );
    const dealId = await this.createDeal('timeout', {
      title: 'Smoke test: never delivered',
      criteria: 'The delivered page shows the agreed work.',
      deliveryWindow: this.timeoutWindow,
    });
    const deal = await this.deal(dealId);
    const deadline = Number(deal.milestones[0].delivery_deadline);
    const waitMs = Math.max(0, (deadline + 3) * 1000 - Date.now());
    console.log(`  waiting ${Math.ceil(waitMs / 1000)}s for the delivery deadline...`);
    await sleep(waitMs);

    // The deadline is judged by transaction time on-chain; if the
    // first claim lands a moment early, wait and retry briefly.
    let lastError;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        await this.write(
          'timeout',
          'claim_timeout',
          this.buyerClient,
          this.buyer,
          'claim_timeout',
          [BigInt(dealId), 0n],
        );
        lastError = null;
        break;
      } catch (error) {
        lastError = error;
        const current = await this.deal(dealId);
        if (current.state === 'CANCELLED') {
          lastError = null;
          break;
        }
        await sleep(10000);
      }
    }
    if (lastError) throw lastError;

    const settled = await this.deal(dealId);
    if (settled.state !== 'CANCELLED') {
      throw new Error(
        `timeout: deal ${dealId} state ${settled.state}, expected CANCELLED after refund`,
      );
    }
    console.log(`  ok: deal ${dealId} CANCELLED, buyer refunded ${weiToGen(this.amountWei)} GEN`);
    return { deal_id: dealId, state: settled.state };
  }
}

async function main() {
  const args = parse();
  if (args.help) {
    console.log(USAGE);
    return;
  }

  checkYesDryRun(args);
  checkRpcUrl(args.rpc);
  const network = resolveNetwork(args.network);
  const contractAddress = checkAddress(
    args['contract-address'] || process.env.CONTRACT_ADDRESS,
    '--contract-address',
  );
  const amountWei = genToWei(args['amount-gen'], '--amount-gen');
  const timeoutWindow = positiveInt(args['timeout-window-seconds'], '--timeout-window-seconds', {
    min: 5,
    max: 3600,
  });
  const judgeRetries = positiveInt(args['judge-retries'], '--judge-retries', { min: 0, max: 5 });

  const paths = [
    ...new Set(args.paths.split(',').map((p) => p.trim().toLowerCase()).filter(Boolean)),
  ];
  for (const p of paths) {
    if (!ALL_PATHS.includes(p)) fail(`unknown path "${p}"; use ${ALL_PATHS.join(',')}`);
  }
  if (paths.length === 0) fail('--paths must name at least one path');

  if (!args['delivery-url'].startsWith('https://')) {
    fail('--delivery-url must be a public https URL (validators fetch it)');
  }

  const outPath = path.resolve(
    REPO_ROOT,
    args.out || path.join('scripts', `smoke-${network.key}.json`),
  );

  console.log(`network:  ${network.label}, chain ${network.chainId}`);
  console.log(`rpc:      ${args.rpc || network.rpcUrl}`);
  console.log(`contract: ${contractAddress}`);
  console.log(`amount:   ${weiToGen(amountWei)} GEN per path`);
  console.log(`paths:    ${paths.join(', ')}`);
  console.log(`delivery: ${args['delivery-url']}`);

  if (args['dry-run']) {
    const buyerSet = keyFromEnv('PRIVATE_KEY', { required: false }) !== null;
    const sellerSet = keyFromEnv('SELLER_PRIVATE_KEY', { required: false }) !== null;
    console.log(`PRIVATE_KEY: ${buyerSet ? 'set (shape ok)' : 'not set (needed for a real run)'}`);
    console.log(
      `SELLER_PRIVATE_KEY: ${sellerSet ? 'set (shape ok)' : 'not set (needed for a real run)'}`,
    );
    for (const p of paths) {
      if (p === 'accept') console.log('  accept:  create_deal -> accept_deal -> submit_delivery -> accept_delivery');
      if (p === 'dispute') {
        console.log('  dispute: create_deal -> accept_deal -> submit_delivery -> dispute_delivery -> respond_to_dispute -> judge_delivery');
      }
      if (p === 'timeout') {
        console.log(`  timeout: create_deal (${timeoutWindow}s) -> accept_deal -> wait -> claim_timeout`);
      }
    }
    console.log('dry-run: arguments are valid; nothing was sent.');
    return;
  }
  if (!args.yes) {
    fail('refusing to run smoke paths without --yes (use --dry-run to validate first)');
  }

  const smoke = new Smoke({
    network,
    rpcUrl: args.rpc,
    contractAddress,
    amountWei,
    deliveryUrl: args['delivery-url'],
    timeoutWindow,
    judgeRetries,
  });
  await smoke.init(keyFromEnv('PRIVATE_KEY'), keyFromEnv('SELLER_PRIVATE_KEY'));
  console.log(`buyer:    ${smoke.buyer.address}`);
  console.log(`seller:   ${smoke.seller.address}`);

  mkdirSync(path.dirname(outPath), { recursive: true });
  const statsBefore = await smoke.stats();
  const results = {};
  const runners = {
    accept: () => smoke.pathAccept(),
    dispute: () => smoke.pathDispute(),
    timeout: () => smoke.pathTimeout(),
  };
  const writeEvidence = (extra) => {
    const evidence = {
      network: network.key,
      chain_id: network.chainId,
      contract: contractAddress,
      buyer: smoke.buyer.address,
      seller: smoke.seller.address,
      amount_gen_per_path: weiToGen(amountWei),
      delivery_url: args['delivery-url'],
      paths: results,
      steps: smoke.steps,
      stats_before: statsBefore,
      ran_at: new Date().toISOString(),
      ...extra,
    };
    writeFileSync(outPath, JSON.stringify(evidence, null, 2) + '\n');
    return evidence;
  };
  try {
    for (const p of paths) {
      results[p] = await runners[p]();
      // Persist progress as paths complete: a later failure must
      // not lose the record (and tx hashes) of paths that already
      // moved funds.
      writeEvidence({ complete: false });
    }
  } catch (error) {
    try {
      writeEvidence({ complete: false, error: error.message });
      console.error(`partial evidence: ${path.relative(REPO_ROOT, outPath)}`);
    } catch {
      // The original error matters more than the evidence write.
    }
    throw error;
  }

  const statsAfter = await smoke.stats();
  const sellerStats = await readJson(
    smoke.readClient,
    contractAddress,
    'get_seller_stats',
    [smoke.seller.address],
  );
  console.log(`stats before: ${JSON.stringify(statsBefore)}`);
  console.log(`stats after:  ${JSON.stringify(statsAfter)}`);
  console.log(`seller stats: ${JSON.stringify(sellerStats)}`);

  writeEvidence({
    complete: true,
    stats_after: statsAfter,
    seller_stats: sellerStats,
  });
  console.log(`smoke passed (${paths.join(', ')}); evidence: ${path.relative(REPO_ROOT, outPath)}`);
}

main().catch((error) => fail(error && error.message ? error.message : String(error)));
