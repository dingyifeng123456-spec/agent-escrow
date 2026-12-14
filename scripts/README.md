# Deployment scripts

Tooling for deploying `contracts/delivery_escrow.py`, smoke-testing
the result, and pointing the frontend, backend and docs at the new
contract address.

| Script | Purpose |
| --- | --- |
| `deploy.mjs` | Deploy the contract to Studio Next or Clarke |
| `smoke.mjs` | Three small end-to-end paths: accept, dispute, timeout |
| `update-address.mjs` | Sync the new address into frontend config, backend `.env.example`, README and DEPLOYMENT |
| `lib/common.mjs` | Shared network presets, key handling, fee estimation |

Every script is safe to run without `--yes`: deploy and smoke refuse
to send anything, update-address only previews. Each also accepts
`--dry-run` to validate arguments (and the contract file, for
deploy) without touching the network, and `--help` for full options.

## Why redeploy instead of upgrading

The contract has no owner, no admin functions and no upgrade path:
once deployed, its code cannot change. Fixes from a contract audit
therefore cannot be patched into the live instance (the current
Studio Next deployment recorded in `../DEPLOYMENT.md`) — the
only way to ship them is to deploy the corrected source as a new
contract and move the frontend, backend and docs to the new address.

A redeploy is a brand-new, empty escrow:

- existing deals stay on the old contract and settle there through
  their normal accept / dispute / deadline paths;
- provider stats and activity history start from zero on the new
  contract;
- the old address is kept in `DEPLOYMENT.md` as superseded, never
  silently reused.

Do not announce the new address until the smoke paths pass against
it and the address sync below has been reviewed in `git diff`.
Stale addresses in docs or config are how users send funds to the
wrong contract.

## Prerequisites

- Node.js 20+ (the backend already requires 22.5+).
- Dependencies, pinned to the same genlayer-js as the frontend
  bundle and the backend:

  ```bash
  cd scripts && npm install
  ```

  If `backend/node_modules` already has genlayer-js installed, the
  scripts fall back to that copy and this step can be skipped.
- Local verification first — never deploy code that has not passed
  the offline suite:

  ```bash
  python3 tests/test_delivery_escrow.py
  genvm-lint check contracts/delivery_escrow.py   # if installed
  ```
- Funded test accounts on the target network (see below).

## Keys

Private keys are read from environment variables only — never from
arguments (shell history, process listings), never from files in
this repo, and never printed or written to evidence files. Only the
derived public addresses are shown.

```bash
read -s PRIVATE_KEY && export PRIVATE_KEY            # deployer / buyer
read -s SELLER_PRIVATE_KEY && export SELLER_PRIVATE_KEY
```

Use throwaway test accounts. The employer and provider must be different
accounts; the contract rejects a deal where they are the same.
Unset the variables when you are done (`unset PRIVATE_KEY
SELLER_PRIVATE_KEY`).

## Networks

| `--network` | Preset | Chain ID | RPC | Explorer |
| --- | --- | --- | --- | --- |
| `studio-next` (default) | `studioDevnet` | 61997 | `https://studio-dev.genlayer.com/api` | <https://explorer-studio-dev.genlayer.com> |
| `clarke` | `testnetClarke` | 4221 | `https://rpc.clarke.genlayer.com` | <https://scan.testnet-chain.genlayer.com> |

Notes:

- Studio Next GEN is simulated; fund accounts with the Studio
  faucet / `sim_fundAccount`. State there is not guaranteed to
  persist.
- Clarke is the public testnet; fund accounts from
  <https://testnet-faucet.genlayer.foundation/>. Clarke shares
  chain ID 4221 with Bradbury, so the scripts always select the
  explicit `testnetClarke` preset rather than trusting the chain
  ID. Check the official networks page before a Clarke run — the
  published GenLayer RPC endpoint for Clarke may lag the chain RPC,
  and reads (`gen_call`) need a Clarke node endpoint.
- `--rpc <url>` overrides only the endpoint (for example a local
  mirror); the preset keeps the chain identity and consensus
  contract addresses. Never relabel a different chain object with a
  custom RPC.

## Full redeploy flow

### 1. Dry-run everything

```bash
node scripts/deploy.mjs --dry-run --network studio-next
node scripts/smoke.mjs --dry-run --contract-address 0x0000000000000000000000000000000000000001
node scripts/update-address.mjs --address 0x0000000000000000000000000000000000000001
```

Dry-runs validate arguments and report whether the key variables
are set (shape only). They send nothing and write nothing.

### 2. Deploy

```bash
PRIVATE_KEY=... node scripts/deploy.mjs --network studio-next --yes
```

(Prefer the `read -s` export above over inline assignment, which
lands in shell history.)

The script prints the source SHA-256, deployer address, deploy
transaction and explorer link, waits for finalization, takes the
contract address from the deploy receipt, and verifies the fresh
contract answers `get_stats()` with zero deals before declaring
success. Evidence (network, address, tx, source hash — no keys) is
written to `scripts/deployment-<network>.json`.

If finalization is slow, track the printed transaction in the
explorer. Do not redeploy blindly: a second deploy creates a second
contract and splits the record.

### 3. Smoke-test the new contract

```bash
PRIVATE_KEY=... SELLER_PRIVATE_KEY=... node scripts/smoke.mjs \
  --network studio-next --contract-address <new address> --yes
```

Three paths at 0.01 GEN each by default (`--amount-gen` to change),
each asserted against on-chain state, not just transaction status:

1. **accept** — create, provider delivers `https://example.com/`
   (evidence snapshot must pin), employer accepts; deal must end
   `RELEASED` at seller_percent 100.
2. **dispute** — create with criteria the delivered page cannot
   meet (pricing table, signup form), deliver, dispute, then
   `judge_delivery`; deal must end `SETTLED` at a verdict share of
   0/25/50/75/100. If adjudication fails without settling, the
   script retries a bounded number of times (`--judge-retries`) and
   then fails with the recorded judge error. Three failures or the
   judge deadline make `claim_timeout` settle 50/50 — that is a
   manual follow-up, not a smoke pass.
3. **timeout** — create with a 1-hour delivery window
   (`--timeout-window-seconds`, default 3600, the contract
   minimum), provider never delivers, wait for the deadline,
   `claim_timeout`; deal must end `CANCELLED` with
   the employer refunded.

Run a subset with `--paths accept,timeout` when iterating. Evidence
(tx hashes, final stats, provider stats) goes to
`scripts/smoke-<network>.json`.

Budget: escrowed amounts come back through the paths themselves
(provider on accept, split on dispute, refund on timeout), but every
write also pays protocol fees, so keep both accounts funded above
the escrow total.

### 4. Sync the address

Preview first, then apply:

```bash
node scripts/update-address.mjs --address <new address> --network studio-next
node scripts/update-address.mjs --address <new address> --network studio-next --yes
```

Default targets:

- `frontend/src/config.js` — `CONTRACT` constant (plus explorer,
  faucet, RPC and chain constants when `--network` is given), then
  `frontend/index.html` is rebuilt with `frontend/build.py` and
  copied to the root `index.html` (the two copies must stay
  identical; `make check` enforces it). Never edit either
  `index.html` by hand; `--no-build` skips the rebuild if you
  want to run `make build` yourself.
- `backend/.env.example` — `CONTRACT_ADDRESS` (plus `RPC_URL` /
  `CHAIN_ID` with `--network`). Restart the backend with the new
  value in its real `.env`; wipe its cache so it re-syncs from the
  new contract.
- `README.md` — every occurrence of the old address.
- `DEPLOYMENT.md` — the `- Contract:` line only, with the old
  address moved to the superseded list. The evidence sections still
  describe the previous deployment afterwards: rewrite them from
  `scripts/deployment-<network>.json` and
  `scripts/smoke-<network>.json` before announcing.

Add `--all` to also update the secondary mentions:
`backend/src/config.js` (fallback default), `backend/README.md`,
`frontend/README.md`, `docs/contract-api.md` and
`docs/deployment.md`. Either way the script finishes with a scan
listing every file still carrying the old address (CI checks, issue
templates, docs), so leftovers are a conscious decision.
Historical records — `deployment-evidence*.json`, `CHANGELOG.md` —
are reported but never rewritten.

When switching networks (for example Studio Next to Clarke), the
chain constants sync automatically, but page copy that names the
network or chain ID in text still needs a manual pass in
`frontend/src/`.

### 5. Review and commit

```bash
git diff
```

Check that the frontend config, rebuilt `frontend/index.html`
and its root `index.html` copy, backend
example, README and DEPLOYMENT all name the same new address, that
no key material appears anywhere in the diff, and that the old
deployment is recorded as superseded. Then commit the address sync
together with the deployment evidence update.

## Troubleshooting

- **`genlayer-js is not installed`** — run `npm install` in
  `scripts/` (or `backend/`).
- **`PRIVATE_KEY is not set`** — export it as shown under Keys.
  Scripts never accept keys as arguments.
- **Deploy/write rejected for missing fees** — the scripts estimate
  fees the same way the frontend does; if estimation itself fails,
  the network or preset is likely mismatched. Confirm `--network`
  and the RPC before retrying, and do not hand-edit fee values.
- **Finalization timeout** — the transaction may still land. Check
  the printed hash in the explorer and read `get_stats()` on the
  contract before sending anything else.
- **Smoke dispute path does not settle** — read the judge failure
  count and last error the script prints, and the milestone state
  via `get_deal`. Retry `judge_delivery`, or wait for the judge
  deadline and settle with `claim_timeout`. Do not sync the address
  into the frontend until adjudication is shown to work on the
  target network.
- **Delivery submission fails** — validators must fetch the
  delivery URL; it has to be public https with readable text.
  `--delivery-url` can point at another stable public page.
