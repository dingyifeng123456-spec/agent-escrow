# Agent Escrow deployment evidence

## Current deployment: Clarke (2026-12-14)

Network: GenLayer Clarke testnet (`testnetClarke`), chain ID 4221
RPC: `https://rpc.clarke.genlayer.com`
Explorer: https://scan.testnet-chain.genlayer.com

- Contract: `0x0391508CE11cdfF66aD86B4B061Bf4Af6146d7a5`
- Bootstrapper deploy transaction: `0x0e6d2db095961ea80b59607148493ed37281618911e1a178d699df2d737472b2`
- Finish transaction: `0x6e49dadbde2608af0eb8a5c0c9e82473bd48e229b85fbb08a7089fa4755fdc1a`
- Clarke runs GenVM v0.4, so the deployed code is
  `contracts/delivery_escrow_clarke.py`: the full current source
  ported to the v0.4 SDK, uploaded in chunks through the official
  bootstrapper large-contract route; no methods are stubbed. Full
  record: [../DEPLOYMENT.md](../DEPLOYMENT.md).

## Historical deployment: Studio Next (full build)

Network: Studio Next (`studioDevnet`), chain ID 61997
RPC: `https://studio-dev.genlayer.com/api`
Explorer: https://explorer-studio-dev.genlayer.com

- Contract (historical, interface 31, 82 methods): `0x59BB504e70Aa0042B98463A7749bddCBE6D78c96`
- Deploy transaction: `0x73c03ccff202c46b5a75c0cc8dfd149da4730d9fbf63e07e561f7289355dd1f5`
- `judge_delivery` adjudication (FINALIZED): pending the 24h evidence period on deal #1 (unlocks 2026-12-15 10:15 CST); historical v3 adjudication `0xa609490c0dd894d54b05bb121487b18b8645b81800a1d01f093ab0388fed68be`
- Historical v3 contract (superseded): `0x51A9D359f55682151F9D33d2E3693A32aE96eCC9`, deploy `0xa0481d35263adbb9a29e2c35287de321e34e640aed2933387c7817c31284d581`
- Test employer: `0xe90BE75a2C4F2707A641F825841cFe35A3b7BEFb`
- Test provider: `0xf58CCA1CC3eAA6643d0EcD471fCdC30A014C2623`
- Previous deployments (superseded):
  `0xaCA418d3669191BA3ae8837EB158afe211B57d3D`,
  `0xe304c20d41d20fB1c21cF3874EE64e4C10F36FCd`

Both test accounts hold simulated GEN from `sim_fundAccount`. Every
transaction below finalized (status 7, FINISHED_WITH_RETURN). Full
receipts are in `deployment-evidence-v3.json`.

## Path 1: milestone deal, accept then dispute (deal 0, 1 GEN)

Two milestones of 0.5 GEN each.

- `create_milestone_deal`: `0x6a221e402de475c682d30248e0f1e81043ee73c0e0a2c70c1dd2f30456e2c6f6`
- `submit_delivery` milestone 0 (evidence snapshot pinned): `0x4ef3261ae5bda4efe7a306ba127ca2a1c0c06cbd3836ece0ec131515198b91d4`
- `accept_delivery` milestone 0: `0xedcffaa41de7ec5aa864fa77babfeeca678f272069bb611268e732aced0c5c36`
- `submit_delivery` milestone 1: `0xdb158afcbe5ad03c69e255a6defe5c52ab34dce65b4ceb2ae8251fdd9c902d15`
- `dispute_delivery` milestone 1: `0xe42c8ba5e5460482729d443731fb4e9db6fcfad771184f93b2751a9d70282ea8`
- `judge_delivery` milestone 1: `0xa609490c0dd894d54b05bb121487b18b8645b81800a1d01f093ab0388fed68be`
- Result: milestone 0 released 0.5 GEN to the provider; milestone 1
  adjudicated from the evidence snapshot.

## Path 2: open board deal (deal 1, 0.5 GEN)

- `create_open_deal`: `0x3fee1b1f022e19fbe58a8bc82f0029d17d59324e67b8112b26abb22e155cd2f4`
- `accept_open_deal` (provider locks the job): `0xaee3a575201acf38d10292ef36341ffa1ebeda7de7c0d921916cb19d475953c4`
- `submit_delivery` (empty note): `0x1b9e03b3f7b11a7157aa0e109270c3f10ec32a378fce1831c9424f0831b9d949`
- `accept_delivery`: `0xab560c50a59a6fc80523c86562a78e349d2d0fd387c69313935f723777bbbfdd`

## Path 3: delivery timeout refund (deal 2, 0.1 GEN)

- `create_deal` (60-second delivery window): `0x16ab310e27cb6e620e39865b26682238b1591304f33608cf576eb879f6029787`
- `claim_timeout` after the deadline: `0x92ba90f7c57193c4c9f7c2ac3e92a12330d62e25ce88ae66e3826241f2001756`

## Final state

- `get_stats()`: deal_count 3, total_locked 0,
  total_released 1.6 GEN, settled_count 2, open_count 0
- `get_seller_stats(seller)`: completed 3, disputed 1,
  avg_seller_percent 66, earned 1 GEN

The paths above are the historical v3 record. The current deployment is the Clarke contract at the top of this file; the interface-31 Studio Next full build above it is historical. See [../DEPLOYMENT.md](../DEPLOYMENT.md). The web frontend is prefilled with the current (Clarke) contract address.
