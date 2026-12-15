# Agent Escrow deployment evidence

## Current deployment: Clarke (2026-12-14)

Network: GenLayer Clarke testnet (`testnetClarke`), chain ID 4221
RPC: `https://rpc.clarke.genlayer.com`
Explorer: https://scan.testnet-chain.genlayer.com

- Contract: `0x0391508CE11cdfF66aD86B4B061Bf4Af6146d7a5`
- Bootstrapper deploy transaction:
  `0x0e6d2db095961ea80b59607148493ed37281618911e1a178d699df2d737472b2`
- Finish transaction:
  `0x6e49dadbde2608af0eb8a5c0c9e82473bd48e229b85fbb08a7089fa4755fdc1a`
- Deployer / test employer: `0xe90BE75a2C4F2707A641F825841cFe35A3b7BEFb`
- Clarke runs GenVM v0.4. The deployed code is
  `contracts/delivery_escrow_clarke.py` (190,737 bytes, sha256
  `998c84c1ff4110bcab49521d1cdb9590bef76d185bae5b1b31b7a4f0662592fc`):
  the full current source ported to the v0.4 SDK by
  `scripts/pack-clarke.py`, uploaded in 16 chunks of 12 KiB through
  `contracts/bootstrapper.py` (`scripts/deploy-clarke.mjs`), the
  official large-contract route. No methods are stubbed. The
  bootstrapper does not run the target `__init__`; zeroed storage
  matches its all-zero counters, and `get_stats()` answered
  `deal_count: 0, interface_version: 31` right after `finish`.
  Note `gen_getContractCode` returns the bootstrapper source, not
  the uploaded code.
- Superseded Clarke attempt (never created a contract):
  `0x685A7c4A8c2203f5508ad81900E5a059de5b3A82`, deploy tx
  `0xf601850112f6b0a5a0b76c3e4b242db62dbad95d8fb5764562f23481a5d42096`
  FINALIZED with FINISHED_WITH_ERROR. Root cause: it carried the
  v0.2 runner hash and v0.2-style imports, which do not execute on
  Clarke's GenVM v0.4 (verified with probe contracts: v0.2-style
  code errors even under the v0.4 hash; v0.4-style code succeeds).
  The packed loader it used also had minifier bugs (renamed storage
  declarations, stripped public annotations), but the runner/API
  mismatch alone was fatal.
- Seeded open tasks (2026-12-14, all ACCEPTED /
  FINISHED_WITH_RETURN, `get_stats` deal_count 5, open_count 5,
  total_locked 2.6 GEN, verified via `get_open_deals(50)`):
  deal 0 中文教程 0.5 GEN
  `0x439c207c665c2dff832c692ad94eb730a72bc349b4984eeed96a17f233c24987`,
  deal 1 生态研究 0.5 GEN
  `0x7f930dd871a9c73a0cf4142c0baa649a6068f4e50073c6ed6456917be3486a02`,
  deal 2 合约示例 1 GEN
  `0x4ec558a4c6304b5cc0bbf183acecd627f1a0e90a2cdc6f0084161fc8c5ec909d`,
  deal 3 X 讨论串 0.3 GEN
  `0x216e8f85181b2b05a2bcbb8f8ae21bf133179ffba21edfc10d53001eda480d3e`,
  deal 4 文档翻译 0.3 GEN
  `0x502d3f2dfe39dc2297006649fdb37a0255384126b09200515e117f8ed9777e6d`.

## Studio Next deployment (full build)

Studio Next deployment: 2026-12-14, Studio Next (`studioDevnet`),
chain ID 61997, interface version 31, 82 public methods.
The on-chain code is `contracts/delivery_escrow.py` with comments
and docstrings stripped (288,055 chars; the full 583,344-char
commented source exceeds the Studio RPC request limit and is
rejected by the gateway). Logic is identical; stripped-source
SHA-256 `758fdb47ea1a8af3b3d200e152416414e02947178ec7e89ca454b65d23428a91`.

Network: Studio Next (`studioDevnet`), chain ID 61997
RPC: `https://studio-dev.genlayer.com/api`
Explorer: https://explorer-studio-dev.genlayer.com

- Contract: `0x59BB504e70Aa0042B98463A7749bddCBE6D78c96`
- Deploy transaction: `0x73c03ccff202c46b5a75c0cc8dfd149da4730d9fbf63e07e561f7289355dd1f5`
- Test employer: `0xe90BE75a2C4F2707A641F825841cFe35A3b7BEFb`
- Test provider: `0xf58CCA1CC3eAA6643d0EcD471fCdC30A014C2623`
- Previous deployments (superseded):
  `0x51A9D359f55682151F9D33d2E3693A32aE96eCC9` (v3),
  `0xaCA418d3669191BA3ae8837EB158afe211B57d3D`,
  `0xe304c20d41d20fB1c21cF3874EE64e4C10F36FCd`

## Smoke paths on the current deployment (0.01 GEN each)

- Accept path, deal 0 RELEASED, provider paid:
  create `0x95672ea36ccdd7cffd2035e27d7e02d483a57f75525dbba7131d68e8ed86d1d8`,
  accept deal `0xebc2e13f210da94701640ec385a992a40afc0b6e92137d0bcb8a97ac3cc215bb`,
  deliver `0xe7008557d295aac0847fc14cb2090df70612954da5094dc684c31cc86ce7e938`,
  accept delivery `0x4b395c355ccfdad8d5648543863310a2594056af3604d310bef7112646eccb95`.
- Dispute path, deal 1 DISPUTED with evidence snapshot pinned and
  provider response recorded; adjudication unlocks after the 24h
  evidence period (`judge_next_at`), by design:
  create `0x967bf75025c46e99e6ab512719f35d1ad2499a73e639e39edfb4c1263610e8e3`,
  deliver `0x97bc3f5a60ed89a9ad41cab6a4e4b415b1ad6746e4b18d5f481d5fcb7b65452c`,
  dispute `0x85826400d9c55bd024277b2d6e90dcc581b2280371ddfc2e0c03f08de4b29e11`,
  respond `0xe80ed583c5ecad9761715753a0ce4da7021b201c1ec3ec37fe7bf2eab3100580`.

- Adjudication path on the current deployment:
  `judge_delivery` (FINALIZED): pending the 24h evidence period on deal #1 (unlocks 2026-12-15 10:15 CST); historical v3 adjudication `0xa609490c0dd894d54b05bb121487b18b8645b81800a1d01f093ab0388fed68be`.

## Historical v3 deployment record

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

## Final state (at deployment time)

- `get_stats()`: deal_count 3, total_locked 0,
  total_released 1.6 GEN, settled_count 2, open_count 0
- `get_seller_stats(seller)`: completed 3, disputed 1,
  avg_seller_percent 66, earned 1 GEN

