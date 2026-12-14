// Shared helpers for the deployment scripts in this directory.
//
// Key handling rules for every script here:
//   - private keys come from environment variables only, never from
//     command-line arguments (they would land in shell history and
//     process listings) and never from files in this repo;
//   - key values are never printed, logged, or written to evidence
//     files -- only the derived public address is shown.

import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SCRIPTS_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const REPO_ROOT = path.dirname(SCRIPTS_DIR);

export const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

// Network presets. `chainExport` is the chain object name exported by
// genlayer-js (under `chains`); chain identity and consensus contract
// addresses must move together, so scripts always select the preset
// instead of relabelling another chain object with a custom RPC.
// Clarke shares chain ID 4221 with Bradbury -- the preset, not the
// chain ID, is what selects the Clarke deployment.
export const NETWORKS = {
  'studio-next': {
    label: 'GenLayer Studio Next (studioDevnet)',
    chainExport: 'studioDevnet',
    chainId: 61997,
    rpcUrl: 'https://studio-dev.genlayer.com/api',
    explorer: 'https://explorer-studio-dev.genlayer.com',
    faucet: 'https://studio-dev.genlayer.com/',
  },
  clarke: {
    label: 'GenLayer Clarke Testnet (testnetClarke)',
    chainExport: 'testnetClarke',
    chainId: 4221,
    rpcUrl: 'https://rpc.clarke.genlayer.com',
    explorer: 'https://scan.testnet-chain.genlayer.com',
    faucet: 'https://testnet-faucet.genlayer.foundation/',
  },
};

const NETWORK_ALIASES = {
  'studio-next': 'studio-next',
  'studio-dev': 'studio-next',
  studiodevnet: 'studio-next',
  'studio_devnet': 'studio-next',
  clarke: 'clarke',
  'testnet-clarke': 'clarke',
  testnetclarke: 'clarke',
};

export function resolveNetwork(name) {
  const key = NETWORK_ALIASES[String(name || 'studio-next').trim().toLowerCase()];
  if (!key) {
    throw new Error(
      `unknown network "${name}"; use studio-next or clarke`,
    );
  }
  return { key, ...NETWORKS[key] };
}

export function checkRpcUrl(value) {
  if (value === undefined || value === null || value === '') return value;
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`--rpc must be a valid URL, got "${value}"`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`--rpc must start with http:// or https://, got "${value}"`);
  }
  return url.toString();
}

// --yes and --dry-run together are contradictory; refuse rather
// than silently picking one (a scripted caller may believe the
// other happened).
export function checkYesDryRun(args) {
  if (args.yes && args['dry-run']) {
    throw new Error('--yes and --dry-run cannot be combined; pick one');
  }
}

export function checkAddress(value, field) {
  const text = String(value || '').trim();
  if (!ADDRESS_RE.test(text)) {
    throw new Error(`${field} must be a 0x address with 40 hex digits`);
  }
  if (text.toLowerCase() === ZERO_ADDRESS) {
    throw new Error(`${field} must not be the zero address`);
  }
  return text;
}

// Validate the shape of a key from the environment without ever
// returning it to a place that might print it. Returns the normalized
// 0x-prefixed value for the SDK call, or null when unset.
export function keyFromEnv(envName, { required = true } = {}) {
  const raw = process.env[envName];
  if (raw === undefined || raw.trim() === '') {
    if (required) {
      throw new Error(
        `${envName} is not set. Export it in your shell first, e.g. ` +
          `read -s ${envName} && export ${envName}  (never pass keys as arguments)`,
      );
    }
    return null;
  }
  const text = raw.trim();
  const hex = text.startsWith('0x') || text.startsWith('0X') ? text.slice(2) : text;
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error(`${envName} is set but is not a 32-byte hex private key`);
  }
  return '0x' + hex.toLowerCase();
}

// Load genlayer-js. Preferred: installed for these scripts
// (`npm install` in scripts/). Fallback: the copy installed for
// backend/, which pins the same version.
export async function loadSdk() {
  try {
    return await import('genlayer-js');
  } catch {
    // fall through to the backend copy
  }
  try {
    const requireFromBackend = createRequire(
      path.join(REPO_ROOT, 'backend', 'package.json'),
    );
    const entry = requireFromBackend.resolve('genlayer-js');
    return await import(entry);
  } catch {
    throw new Error(
      'genlayer-js is not installed. Run `npm install` in scripts/ ' +
        '(or in backend/) and retry.',
    );
  }
}

function accountFactory(sdk) {
  if (typeof sdk.createAccount === 'function') return sdk.createAccount;
  if (typeof sdk.privateKeyToAccount === 'function') return sdk.privateKeyToAccount;
  if (sdk.accounts && typeof sdk.accounts.createAccount === 'function') {
    return sdk.accounts.createAccount;
  }
  throw new Error(
    'unexpected genlayer-js exports: createAccount not found; ' +
      'check the installed version (scripts/package.json pins 2.2.1)',
  );
}

export function accountFromKey(sdk, privateKey) {
  const account = accountFactory(sdk)(privateKey);
  if (!account || !ADDRESS_RE.test(String(account.address || ''))) {
    throw new Error('genlayer-js did not derive an address from the supplied key');
  }
  return account;
}

// Build a client for a network preset. `rpcUrl` overrides only the
// endpoint (e.g. a local mirror); the preset keeps chain identity.
export function makeClient(sdk, network, { account, rpcUrl } = {}) {
  const chains = sdk.chains || {};
  const base = chains[network.chainExport];
  if (typeof sdk.createClient !== 'function' || !base) {
    throw new Error(
      `unexpected genlayer-js exports: createClient/${network.chainExport} not found; ` +
        'check the installed version (scripts/package.json pins 2.2.1)',
    );
  }
  if (Number(base.id) !== network.chainId) {
    throw new Error(
      `${network.chainExport} preset reports chain ID ${base.id}, expected ` +
        `${network.chainId}; refusing to sign against a mismatched preset`,
    );
  }
  const chain = rpcUrl
    ? { ...base, rpcUrls: { default: { http: [rpcUrl] } } }
    : base;
  return sdk.createClient(account ? { chain, account } : { chain });
}

// Fee estimation mirrors frontend/src/app.js: prefer the write-specific
// estimate, fall back to the generic one. On fee-charging chains a
// write or deploy without `fees` is rejected before anything is sent.
export async function feesForWrite(client, base) {
  try {
    const estimate = await client.estimateTransactionFeesForWrite(base);
    return {
      distribution: estimate.distribution,
      messageAllocations: estimate.messageAllocations,
      feeValue: estimate.feeValue,
    };
  } catch (error) {
    // The write-specific estimate can fail because the call itself
    // would revert; falling back to the generic estimate hides
    // that until the write lands. Say so, then fall back.
    console.error(
      `warning: write fee estimate failed (${error.message}); ` +
        'using the generic estimate -- the write itself may still revert',
    );
    const estimate = await client.estimateTransactionFees();
    return { distribution: estimate.distribution, feeValue: estimate.feeValue };
  }
}

export async function feesForDeploy(client) {
  const estimate = await client.estimateTransactionFees();
  return { distribution: estimate.distribution, feeValue: estimate.feeValue };
}

// Send one contract write and wait for finalization. Finalization
// alone does not prove the call succeeded, so callers must assert on
// contract state afterwards; the hash is returned either way.
export async function sendWrite(client, readClient, { account, address, functionName, args = [], value = 0n }) {
  const base = { account, address, functionName, args, value };
  const hash = await client.writeContract({ ...base, fees: await feesForWrite(client, base) });
  const receipt = await readClient.waitForTransactionReceipt({
    hash,
    waitUntil: 'finalized',
    interval: 4000,
    retries: 180,
  });
  return { hash, receipt };
}

// Contract views return JSON strings; some SDK paths hand back parsed
// values. Accept both (same tolerance as backend/src/normalize.js).
export function parseMaybe(raw) {
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

export async function readJson(client, address, functionName, args = []) {
  const raw = await client.readContract({ address, functionName, args });
  return parseMaybe(raw);
}

// Parse a GEN amount given as a decimal string into wei without
// floating point. Accepts at most 18 decimal places.
export function genToWei(text, field = 'amount') {
  const cleaned = String(text).trim();
  if (!/^\d+(\.\d+)?$/.test(cleaned)) {
    throw new Error(`${field} must be a decimal GEN amount, e.g. 0.01`);
  }
  const [whole, fraction = ''] = cleaned.split('.');
  if (fraction.length > 18) {
    throw new Error(`${field} has more than 18 decimal places`);
  }
  const wei = BigInt(whole) * 10n ** 18n + BigInt(fraction.padEnd(18, '0') || '0');
  if (wei <= 0n) throw new Error(`${field} must be greater than zero`);
  return wei;
}

export function weiToGen(wei) {
  const value = BigInt(wei);
  const whole = value / 10n ** 18n;
  const fraction = (value % 10n ** 18n).toString().padStart(18, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : `${whole}`;
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function fail(message) {
  console.error(`error: ${message}`);
  process.exit(1);
}
