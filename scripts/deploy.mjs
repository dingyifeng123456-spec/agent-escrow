#!/usr/bin/env node
// Deploy contracts/delivery_escrow.py to Studio Next or Clarke.
//
// The deployer key is read from the PRIVATE_KEY environment variable
// only. Nothing is sent unless --yes is given; --dry-run validates
// arguments and the contract file without touching the network.
//
// Examples:
//   node scripts/deploy.mjs --dry-run
//   PRIVATE_KEY=... node scripts/deploy.mjs --network studio-next --yes
//   PRIVATE_KEY=... node scripts/deploy.mjs --network clarke --yes

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import {
  ADDRESS_RE,
  REPO_ROOT,
  accountFromKey,
  checkRpcUrl,
  checkYesDryRun,
  fail,
  feesForDeploy,
  keyFromEnv,
  loadSdk,
  makeClient,
  readJson,
  resolveNetwork,
} from './lib/common.mjs';

const USAGE = `Usage: node scripts/deploy.mjs [options]

Options:
  --network <name>   studio-next (default, chain 61997) or clarke (chain 4221)
  --contract <path>  contract source (default contracts/delivery_escrow.py)
  --rpc <url>        override the RPC endpoint, keep the network preset
  --out <path>       evidence JSON to write (default scripts/deployment-<network>.json)
  --dry-run          validate arguments and contract file, send nothing
  --yes              required to actually deploy
  --help             show this text

Environment:
  PRIVATE_KEY        deployer private key (required unless --dry-run).
                     Export it in your shell; never pass it as an argument.
`;

function parse() {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        network: { type: 'string', default: 'studio-next' },
        contract: { type: 'string', default: 'contracts/delivery_escrow.py' },
        rpc: { type: 'string' },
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

function contractAddressFromReceipt(receipt, tx) {
  // On GenLayer the deploy transaction's recipient is the new contract
  // address (see deployment-evidence-v2.json). Check the shapes the
  // SDK has returned across versions, then verify by reading state.
  for (const candidate of [
    receipt && receipt.recipient,
    receipt && receipt.contractAddress,
    receipt && receipt.contract_address,
    tx && tx.recipient,
    tx && tx.contractAddress,
  ]) {
    if (typeof candidate === 'string' && ADDRESS_RE.test(candidate)) return candidate;
  }
  return null;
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
  const contractPath = path.resolve(REPO_ROOT, args.contract);
  const outPath = path.resolve(
    REPO_ROOT,
    args.out || path.join('scripts', `deployment-${network.key}.json`),
  );
  const rpcUrl = args.rpc || network.rpcUrl;

  let code;
  try {
    code = readFileSync(contractPath, 'utf8');
  } catch {
    fail(`cannot read contract source at ${contractPath}`);
  }
  if (!code.includes('class DeliveryEscrow')) {
    fail(`${contractPath} does not look like the DeliveryEscrow contract`);
  }
  const sourceSha256 = createHash('sha256').update(code).digest('hex');

  console.log(`network:  ${network.label}, chain ${network.chainId}`);
  console.log(`rpc:      ${rpcUrl}`);
  console.log(`contract: ${path.relative(REPO_ROOT, contractPath)} (${code.length} chars)`);
  console.log(`sha256:   ${sourceSha256}`);
  console.log('constructor arguments: none');

  if (args['dry-run']) {
    // Shape-check the key if one is exported, but do not require it
    // and never print it.
    const present = keyFromEnv('PRIVATE_KEY', { required: false }) !== null;
    console.log(`PRIVATE_KEY: ${present ? 'set (shape ok)' : 'not set (needed for a real deploy)'}`);
    console.log('dry-run: arguments and contract file are valid; nothing was sent.');
    return;
  }
  if (!args.yes) {
    fail('refusing to deploy without --yes (use --dry-run to validate first)');
  }

  // Make sure the evidence file can be written before spending
  // anything on-chain; discovering an unwritable --out afterwards
  // would lose the record of a deploy that already happened.
  mkdirSync(path.dirname(outPath), { recursive: true });

  const privateKey = keyFromEnv('PRIVATE_KEY');
  const sdk = await loadSdk();
  const account = accountFromKey(sdk, privateKey);
  console.log(`deployer: ${account.address}`);
  console.log(`fund the deployer with test GEN first if needed: ${network.faucet}`);

  const client = makeClient(sdk, network, { account, rpcUrl: args.rpc });
  const readClient = makeClient(sdk, network, { rpcUrl: args.rpc });

  const hash = await client.deployContract({
    account,
    code,
    args: [],
    fees: await feesForDeploy(client),
  });
  console.log(`deploy tx: ${hash}`);
  console.log(`explorer:  ${network.explorer}/tx/${hash}`);
  console.log('waiting for finalization (do not redeploy if this is slow;');
  console.log('track the transaction above instead)...');

  const receipt = await readClient.waitForTransactionReceipt({
    hash,
    waitUntil: 'finalized',
    interval: 4000,
    retries: 180,
  });

  let tx = null;
  try {
    tx = await readClient.getTransaction({ hash });
  } catch {
    // Receipt alone may carry the recipient; state read below decides.
  }
  const contractAddress = contractAddressFromReceipt(receipt, tx);
  if (contractAddress) console.log(`contract: ${contractAddress}`);
  if (!contractAddress) {
    fail(
      `deploy finalized but no contract address found in the receipt; ` +
        `inspect ${hash} in the explorer before doing anything else`,
    );
  }

  // A finalized deploy is not proof of a working contract: read state.
  const stats = await readJson(readClient, contractAddress, 'get_stats');
  if (!stats || Number(stats.deal_count) !== 0) {
    fail(
      `contract at ${contractAddress} did not answer get_stats() as a fresh ` +
        `escrow (got ${JSON.stringify(stats)}); inspect the deploy tx`,
    );
  }

  const evidence = {
    network: network.key,
    network_label: network.label,
    chain_id: network.chainId,
    rpc: rpcUrl,
    explorer: network.explorer,
    contract: contractAddress,
    deploy_tx: hash,
    deployer: account.address,
    contract_source: path.relative(REPO_ROOT, contractPath),
    contract_source_sha256: sourceSha256,
    stats_after_deploy: stats,
    deployed_at: new Date().toISOString(),
  };
  try {
    writeFileSync(outPath, JSON.stringify(evidence, null, 2) + '\n');
  } catch (error) {
    fail(
      `deployed ${contractAddress} (tx ${hash}) but could not write ` +
        `evidence to ${outPath}: ${error.message}`,
    );
  }

  console.log(`evidence: ${path.relative(REPO_ROOT, outPath)}`);
  console.log('');
  console.log('Next steps:');
  console.log(
    `  1. PRIVATE_KEY=... SELLER_PRIVATE_KEY=... node scripts/smoke.mjs ` +
      `--network ${network.key} --contract-address ${contractAddress} --yes`,
  );
  console.log(
    `  2. node scripts/update-address.mjs --address ${contractAddress} ` +
      `--network ${network.key}          # preview`,
  );
  console.log(
    `     node scripts/update-address.mjs --address ${contractAddress} ` +
      `--network ${network.key} --yes    # apply, then review the diff`,
  );
}

main().catch((error) => fail(error && error.message ? error.message : String(error)));
