#!/usr/bin/env node
// Point the repo at a newly deployed escrow contract.
//
// Default targets (the places a user or the backend actually reads):
//   frontend/src/config.js   CONTRACT constant (frontend/index.html
//                            is then rebuilt with frontend/build.py
//                            and copied to the root index.html)
//   backend/.env.example     CONTRACT_ADDRESS (plus RPC/chain when
//                            --network is given)
//   README.md                every occurrence of the old address
//   sdk/src/index.js         DEFAULT_CONTRACT_ADDRESS fallback
//   sdk/README.md, docs/api.md, docs/user-guide.md
//   DEPLOYMENT.md            the "- Contract:" line only; the old
//                            address moves to the superseded list and
//                            the evidence sections must be rewritten
//                            from the new smoke run by hand
//
// --all also updates the secondary mentions: backend/src/config.js
// (fallback default), backend/README.md, frontend/README.md,
// docs/contract-api.md and docs/deployment.md. Historical records
// (deployment-evidence*.json, CHANGELOG.md) are never rewritten; the
// final scan lists any file still carrying the old address so nothing
// stale slips through unnoticed.
//
// Without --yes this only previews the changes. Review `git diff`
// after applying, before committing.

import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { REPO_ROOT, checkAddress, checkYesDryRun, fail, resolveNetwork } from './lib/common.mjs';

const USAGE = `Usage: node scripts/update-address.mjs --address 0x... [options]

Options:
  --address <addr>   new contract address (required)
  --from <addr>      old address to replace (default: read from
                     frontend/src/config.js)
  --network <name>   also sync RPC/chain constants for studio-next
                     or clarke in frontend config and backend
                     .env.example
  --all              also update backend/src/config.js,
                     backend/README.md, frontend/README.md,
                     docs/contract-api.md, docs/deployment.md
  --no-build         do not rebuild frontend/index.html (or refresh
                     the root index.html copy) afterwards
  --dry-run          preview only (this is the default without --yes)
  --yes              actually write the files
  --help             show this text
`;

function parse() {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        address: { type: 'string' },
        from: { type: 'string' },
        network: { type: 'string' },
        all: { type: 'boolean', default: false },
        'no-build': { type: 'boolean', default: false },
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

function readRepoFile(relative) {
  const file = path.join(REPO_ROOT, relative);
  if (!existsSync(file)) return null;
  return readFileSync(file, 'utf8');
}

// Address mentions may be checksummed in one file and lowercase in
// another; match case-insensitively so none are silently missed.
function countOccurrences(text, needle) {
  return text.toLowerCase().split(needle.toLowerCase()).length - 1;
}

function replaceAddress(text, oldAddress, newAddress) {
  return text.replace(new RegExp(oldAddress, 'gi'), newAddress);
}

// Each target returns { relative, before, after, notes[] } or null
// when the file is missing. `after === before` means no change.
function planTargets({ oldAddress, newAddress, network, all }) {
  const plans = [];
  const replaceAll = (relative) => {
    const before = readRepoFile(relative);
    if (before === null) {
      plans.push({ relative, missing: true, before: '', after: '', notes: [] });
      return;
    }
    plans.push({
      relative,
      before,
      after: replaceAddress(before, oldAddress, newAddress),
      notes: [],
    });
  };

  // frontend/src/config.js -- the source frontend/index.html is
  // built from; never edit index.html by hand.
  {
    const relative = 'frontend/src/config.js';
    const before = readRepoFile(relative);
    if (before === null) {
      plans.push({ relative, missing: true, before: '', after: '', notes: [] });
    } else {
      let after = before.replace(
        /const CONTRACT = "0x[0-9a-fA-F]{40}";/,
        `const CONTRACT = "${newAddress}";`,
      );
      const notes = [];
      if (network) {
        after = after
          .replace(/const EXPLORER = "[^"]*";/, `const EXPLORER = "${network.explorer}";`)
          .replace(/const FAUCET = "[^"]*";/, `const FAUCET = "${network.faucet}";`)
          .replace(/const RPC_URL = "[^"]*";/, `const RPC_URL = "${network.rpcUrl}";`)
          .replace(/const CHAIN_ID = \d+;/, `const CHAIN_ID = ${network.chainId};`)
          .replace(
            /const CHAIN_HEX = "0x[0-9a-fA-F]+";.*/,
            `const CHAIN_HEX = "0x${network.chainId.toString(16)}"; // ${network.chainId}`,
          );
        notes.push(
          'chain constants synced; page copy (network name, chain ID in ' +
            'text) still needs a manual pass in frontend/src/',
        );
      }
      plans.push({ relative, before, after, notes });
    }
  }

  // backend/.env.example
  {
    const relative = 'backend/.env.example';
    const before = readRepoFile(relative);
    if (before === null) {
      plans.push({ relative, missing: true, before: '', after: '', notes: [] });
    } else {
      let after = before.replace(
        /^CONTRACT_ADDRESS=.*$/m,
        `CONTRACT_ADDRESS=${newAddress}`,
      );
      if (network) {
        after = after
          .replace(/^RPC_URL=.*$/m, `RPC_URL=${network.rpcUrl}`)
          .replace(/^CHAIN_ID=.*$/m, `CHAIN_ID=${network.chainId}`);
      }
      plans.push({ relative, before, after, notes: [] });
    }
  }

  replaceAll('README.md');
  replaceAll('sdk/src/index.js');
  replaceAll('sdk/README.md');
  replaceAll('docs/api.md');
  replaceAll('docs/user-guide.md');

  // DEPLOYMENT.md is an evidence record: swap the current-contract
  // line, keep the old address as superseded, and flag the rest.
  {
    const relative = 'DEPLOYMENT.md';
    const before = readRepoFile(relative);
    if (before === null) {
      plans.push({ relative, missing: true, before: '', after: '', notes: [] });
    } else {
      let after = before.replace(
        /^- Contract: `0x[0-9a-fA-F]{40}`$/m,
        `- Contract: \`${newAddress}\``,
      );
      const notes = [
        'evidence sections below still describe the previous deployment; ' +
          'rewrite them from the new smoke evidence before announcing',
      ];
      if (
        after !== before &&
        before.includes('Previous deployments (superseded):') &&
        !before.includes(`\`${oldAddress}\`,\n`) &&
        countOccurrences(before, oldAddress) === 1
      ) {
        after = after.replace(
          'Previous deployments (superseded):\n',
          `Previous deployments (superseded):\n  \`${oldAddress}\`,\n`,
        );
        notes.push('old address added to the superseded list');
      }
      plans.push({ relative, before, after, notes });
    }
  }

  if (all) {
    replaceAll('backend/src/config.js');
    replaceAll('backend/README.md');
    replaceAll('frontend/README.md');
    replaceAll('docs/contract-api.md');
    replaceAll('docs/deployment.md');
  }

  return plans;
}

const SCAN_SKIP_DIRS = new Set(['.git', 'node_modules', '__pycache__']);
const SCAN_SKIP_FILES = new Set(['CHANGELOG.md']);
const SCAN_EXTENSIONS = new Set(['.md', '.js', '.mjs', '.html', '.py', '.yml', '.yaml', '.json', '.txt', '']);

// List files still carrying the old address after the planned edits,
// so stale mentions (CI checks, issue templates, docs) are a conscious
// decision rather than an accident. Evidence JSON is historical and
// reported separately from actionable mentions.
function scanRemaining(oldAddress, plannedAfter) {
  const actionable = [];
  const historical = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      const full = path.join(dir, entry);
      const relative = path.relative(REPO_ROOT, full);
      const stat = statSync(full);
      if (stat.isDirectory()) {
        if (!SCAN_SKIP_DIRS.has(entry)) walk(full);
        continue;
      }
      if (relative === '.wallet' || entry.endsWith('.wallet')) continue;
      if (!SCAN_EXTENSIONS.has(path.extname(entry)) && !entry.startsWith('.env')) continue;
      const text = plannedAfter.has(relative)
        ? plannedAfter.get(relative)
        : readFileSync(full, 'utf8');
      const count = countOccurrences(text, oldAddress);
      if (count === 0) continue;
      if (/^deployment-evidence.*\.json$/.test(entry) || SCAN_SKIP_FILES.has(entry)) {
        historical.push(`${relative} (${count})`);
      } else {
        actionable.push(`${relative} (${count})`);
      }
    }
  };
  walk(REPO_ROOT);
  return { actionable, historical };
}

function main() {
  const args = parse();
  if (args.help) {
    console.log(USAGE);
    return;
  }
  checkYesDryRun(args);
  if (!args.address) fail(`--address is required\n\n${USAGE}`);
  const newAddress = checkAddress(args.address, '--address');
  const network = args.network ? resolveNetwork(args.network) : null;

  let oldAddress = args.from;
  if (!oldAddress) {
    const config = readRepoFile('frontend/src/config.js') || '';
    const match = config.match(/const CONTRACT = "(0x[0-9a-fA-F]{40})";/);
    if (!match) {
      fail('could not read the current address from frontend/src/config.js; pass --from');
    }
    oldAddress = match[1];
  }
  oldAddress = checkAddress(oldAddress, '--from');
  if (oldAddress.toLowerCase() === newAddress.toLowerCase()) {
    fail('new address is the same as the current address; nothing to sync');
  }

  const apply = args.yes && !args['dry-run'];
  console.log(`old contract: ${oldAddress}`);
  console.log(`new contract: ${newAddress}`);
  if (network) console.log(`network:      ${network.label}, chain ${network.chainId}`);
  console.log(apply ? 'mode: apply (--yes)' : 'mode: preview only (add --yes to write)');
  console.log('');

  const plans = planTargets({ oldAddress, newAddress, network, all: args.all });
  // Preflight the frontend rebuild before writing anything, so a
  // missing python3 does not leave half the files updated.
  const frontendWillChange = plans.some(
    (plan) => plan.relative === 'frontend/src/config.js' && plan.after !== plan.before,
  );
  if (apply && frontendWillChange && !args['no-build']) {
    const probe = spawnSync('python3', ['--version'], { encoding: 'utf8' });
    if (probe.status !== 0) {
      fail(
        'python3 not available to rebuild frontend/index.html; ' +
          'install it or re-run with --no-build (nothing was written)',
      );
    }
  }
  const plannedAfter = new Map();
  let changed = 0;
  for (const plan of plans) {
    if (plan.missing) {
      console.log(`${plan.relative}: missing, skipped`);
      continue;
    }
    plannedAfter.set(plan.relative, plan.after);
    if (plan.after === plan.before) {
      console.log(`${plan.relative}: no change (old address not found in target form)`);
      continue;
    }
    changed += 1;
    const replaced = countOccurrences(plan.before, oldAddress) -
      countOccurrences(plan.after, oldAddress);
    console.log(
      `${plan.relative}: ${apply ? 'updated' : 'would update'}` +
        (replaced > 0 ? ` (${replaced} address occurrence${replaced === 1 ? '' : 's'})` : ' (in place)'),
    );
    for (const note of plan.notes) console.log(`  note: ${note}`);
    if (apply) writeFileSync(path.join(REPO_ROOT, plan.relative), plan.after);
  }

  if (changed === 0) {
    fail('no target file contained the old address; check --from');
  }

  // frontend/index.html is built from frontend/src/; rebuild it the
  // supported way instead of patching the bundle by hand.
  const frontendChanged = plans.some(
    (p) => p.relative === 'frontend/src/config.js' && p.after !== p.before,
  );
  if (frontendChanged && !args['no-build']) {
    if (apply) {
      const build = spawnSync('python3', ['build.py'], {
        cwd: path.join(REPO_ROOT, 'frontend'),
        encoding: 'utf8',
      });
      if (build.status !== 0) {
        fail(
          `frontend/build.py failed; index.html still points at the old ` +
            `contract.\n${build.stdout || ''}${build.stderr || ''}`,
        );
      }
      copyFileSync(
        path.join(REPO_ROOT, 'frontend', 'index.html'),
        path.join(REPO_ROOT, 'index.html'),
      );
      console.log('frontend/index.html: rebuilt from frontend/src/');
      console.log('index.html: refreshed root copy');
      // Both pages now carry the new address; do not let the scan
      // below report them from their pre-rebuild contents.
      plannedAfter.set('frontend/index.html', '');
      plannedAfter.set('index.html', '');
    } else {
      console.log('frontend/index.html: would rebuild via frontend/build.py');
      console.log('index.html: would refresh root copy');
      plannedAfter.set('frontend/index.html', '');
      plannedAfter.set('index.html', '');
    }
  } else if (frontendChanged) {
    console.log('frontend/index.html: NOT rebuilt (--no-build); run make build yourself');
  }

  const { actionable, historical } = scanRemaining(oldAddress, plannedAfter);
  console.log('');
  if (actionable.length > 0) {
    console.log('still carrying the old address (review; --all covers the docs/backend ones):');
    for (const line of actionable) console.log(`  ${line}`);
  } else {
    console.log('no other files carry the old address.');
  }
  if (historical.length > 0) {
    console.log('historical records left untouched on purpose:');
    for (const line of historical) console.log(`  ${line}`);
  }
  if (!apply) {
    console.log('');
    console.log('preview only: re-run with --yes to write these changes.');
  } else {
    console.log('');
    console.log('done. Review `git diff`, rewrite the DEPLOYMENT.md evidence');
    console.log('sections from the smoke run, and restart the backend with the');
    console.log('new CONTRACT_ADDRESS.');
  }
}

try {
  main();
} catch (error) {
  fail(error && error.message ? error.message : String(error));
}
