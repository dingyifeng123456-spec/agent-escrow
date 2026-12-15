# Deployment

This page explains how to deploy your own instance and verify it.
The record of the current live deployment — addresses, transaction
hashes and end-to-end verification paths — lives in
[../DEPLOYMENT.md](../DEPLOYMENT.md) and is the source of truth for
"what is running where".

## Current deployment

| Item | Value |
| --- | --- |
| Network | GenLayer Clarke testnet (`testnetClarke`) |
| Chain ID | 4221 |
| RPC | `https://rpc.clarke.genlayer.com` |
| Explorer | <https://scan.testnet-chain.genlayer.com> |
| Contract | `0x0391508CE11cdfF66aD86B4B061Bf4Af6146d7a5` |
| Faucet | Clarke testnet faucet at <https://testnet-faucet.genlayer.foundation/> — **not** the Studio faucet |

Full evidence (deploy tx, smoke paths):
[../DEPLOYMENT.md](../DEPLOYMENT.md). Clarke runs GenVM v0.4, so
this deployment is `contracts/delivery_escrow_clarke.py`: the full
current source ported to the v0.4 SDK by `scripts/pack-clarke.py`,
uploaded in 12 KiB chunks through `contracts/bootstrapper.py`
(`scripts/deploy-clarke.mjs`) because a single deploy transaction
caps out at a few tens of KB. No methods are stubbed. The historical Studio Next deployment
(`0x59BB504e70Aa0042B98463A7749bddCBE6D78c96`, chain 61997, RPC
`https://studio-dev.genlayer.com/api`, explorer
<https://explorer-studio-dev.genlayer.com>) runs the full build
(82 public methods: 52 write, 30 view).

Faucets are per-network and not interchangeable: the public
Clarke testnet (chain 4221) uses
<https://testnet-faucet.genlayer.foundation/>, while historical
Studio Next accounts are funded from the Studio faucet /
`sim_fundAccount` at <https://studio-dev.genlayer.com/>. Clarke
GEN does not spend on Studio Next, and Studio GEN does not spend
on Clarke.

## Prerequisites

- Python 3.10+ for the test suite.
- A GenLayer deployment route for the target network: GenLayer
  Studio, or the GenLayer CLI / SDK configured for that network.
- A funded deployer account on the target network (Clarke: the
  Clarke testnet faucet; historical Studio Next: Studio faucet /
  `sim_fundAccount` — see the note above).
- Optional: `genvm-lint` for static checks of the contract.

## 1. Verify locally first

Never deploy code that has not passed the offline suite:

```bash
python3 tests/test_delivery_escrow.py
genvm-lint check contracts/delivery_escrow.py   # if installed
```

Expected: 256/256 simulation tests pass; lint reports 82 methods
(52 write, 30 view). Backend: `cd backend && node --test`
(454 tests, Node >= 22.5). SDK/CLI: 275 tests. Frontend: 185 tests
(1170 in total),
and `python3 frontend/build.py
--check` confirms the committed page matches `frontend/src/`, and
the root `index.html` copy must be identical to
`frontend/index.html` (`cmp index.html frontend/index.html`).

## 2. Deploy the contract

The supported route is the tooling in
[../scripts/README.md](../scripts/README.md): `scripts/deploy.mjs`
(Clarke or Studio Next, key from the `PRIVATE_KEY` environment
variable, `--dry-run` first), `scripts/smoke.mjs` for the three
verification paths, and `scripts/update-address.mjs` to sync the
new address into the frontend config, backend `.env.example`,
README and DEPLOYMENT. That README is the full redeploy runbook,
including why audit fixes require a redeploy rather than an
upgrade.

Deploy `contracts/delivery_escrow.py` with **no constructor
arguments**. The contract has no owner or admin configuration, so
there is nothing to set after deployment — and nothing that can be
changed later. A redeploy is a brand-new, empty escrow; existing
deals stay on the old contract.

Record, at minimum:

- network name and chain ID,
- contract address,
- deploy transaction hash,
- the exact contract source revision (commit) that was deployed.

## 3. Point the frontend at it

The shipped page is assembled from `frontend/src/`; never edit
`frontend/index.html` (or the root `index.html` copy) by hand.
Network settings — contract address, explorer, faucet, RPC and
chain id — live in `frontend/src/config.js`. For your own instance,
edit that file (all of them together when you change networks: a
Studio contract address with a Clarke faucet, or vice versa, sends
users to the wrong place), then rebuild and verify:

```bash
# edit frontend/src/config.js first
make build                           # assemble page + root index.html copy
make frontend-check                  # page matches src/, copies identical
cd frontend && python3 -m http.server 8000
```

`scripts/update-address.mjs` performs the same address sync across
the frontend config, backend `.env.example`, README and DEPLOYMENT
after a redeploy. There is no server-side configuration. The
frontend works against the contract alone and never reads deal data
from the backend; if a backend indexer (`backend/`) is running, the
page only uses it for the optional webhook subscription form.

## 4. Backend indexer (optional)

The `backend/` service runs read-only and polls contract views
(`get_activity_page` with `get_activity` fallback, `get_deals`,
`get_stats`) and
serves indexed queries. It needs:

- the contract address and RPC endpoint (via environment, never
  committed — see `.gitignore` rules for `.env*`),
- no private keys of any kind,
- a rebuild path: wiping its store and re-syncing from chain must
  always be safe.

The supported backend is the Node service in `backend/src/`
(the Python original is archived in `backend/legacy-python/` and
must not be deployed). Before exposing it, work through the
production checklist in `backend/README.md`: exactly one
instance run by one operator against its SQLite file (no
replicas sharing `DB_PATH`, no end-user subscriptions),
`NODE_ENV=production` with `DATA_SOURCE=chain` (enforced — demo
data cannot serve in production) and an `https://` RPC endpoint
(a plain-http loopback RPC needs `RPC_ALLOW_LOOPBACK_HTTP=1`),
loopback bind behind a TLS reverse proxy (or a non-loopback
bind with a `WEBHOOK_API_KEY` of at least 16 characters — the
service refuses to start without one), public `https://`
webhook receivers only, an explicit `CORS_ORIGIN` allowlist,
persistent `DB_PATH` with backups, and a shutdown grace period
of at least `SHUTDOWN_TIMEOUT_MS`. Dependencies install from the committed
`backend/package-lock.json` with `npm ci`. A one-command mock
demo is `cd backend && npm run demo`. The system is fully
functional without the backend.

## 5. Smoke-test the deployment

Reproduce the three paths recorded in
[../DEPLOYMENT.md](../DEPLOYMENT.md) with small amounts:

1. **Milestone deal** — create a 2-milestone deal, deliver and
   accept milestone 0, deliver and dispute milestone 1, run
   `judge_delivery`, confirm the split and provider stats.
2. **Open board** — `create_open_deal`, accept from a second
   account, deliver, accept.
3. **Timeout refund** — create a deal with a 1-hour (3,600-second,
   the contract minimum) delivery window, wait for it to lapse,
   `claim_timeout`, confirm the refund. `scripts/smoke.mjs`
   defaults to `--timeout-window-seconds 3600`; shorter windows
   are rejected at creation, so this path takes an hour of wall
   time.

Then check `get_stats()` and `get_seller_stats(...)` against what
you did, and write the addresses/tx hashes into your deployment
record before announcing the instance.

## Moving to another network

- Clarke GEN is testnet value with no monetary worth (the
  historical Studio Next GEN was simulated); a mainnet deployment
  escrows real value and needs a fresh security review first
  (see [../SECURITY.md](../SECURITY.md)).
- Confirm validator web-fetch and adjudication behaviour on the
  target network with the smoke tests above before directing users
  to it — evidence snapshotting depends on it.
- Update the README badge/address, `frontend/src/config.js` (then
  rebuild with `make build`, which refreshes the root `index.html` copy) and the deployment
  record in the same change; stale addresses in docs are how users
  lose funds.
- Old deployments are superseded, never upgraded: announce the new
  address and let open deals on the old contract settle through
  their normal deadline paths.
