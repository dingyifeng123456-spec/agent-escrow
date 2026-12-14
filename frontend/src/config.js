const CONTRACT = "0x685A7c4A8c2203f5508ad81900E5a059de5b3A82";
const EXPLORER = "https://scan.testnet-chain.genlayer.com";
const FAUCET = "https://testnet-faucet.genlayer.foundation/";
const RPC_URL = "https://rpc.clarke.genlayer.com";
const CHAIN_ID = 4221;
const CHAIN_HEX = "0x107d"; // 4221
const ZERO = "0x0000000000000000000000000000000000000000";
const LANG_KEY = "agent-escrow-lang-v2";
/* Dismissed version notice, remembered per deployment version so a
   redeployment (a new id here) shows the notice again. */
const VERSION_BANNER_KEY = "agent-escrow-version-banner";
const VERSION_BANNER_ID = "clarke-live";
/* Optional notification backend (indexer + webhooks). The page is fully
   usable without it; this is only the prefilled base URL for the
   subscription form, and the user can point it anywhere. */
const BACKEND_DEFAULT = "http://localhost:8787";
const NOTIFY_KEY = "agent-escrow-notify";
/* A broadcast transaction whose finalization has not been verified
   yet. Persisted so a reload restores the hash link and the polling
   instead of inviting a duplicate send. */
const PENDING_TX_KEY = "agent-escrow-pending-tx";
/* Last 20 finalized transactions from this browser (hash, method,
   deal, time, outcome), shown under My Deals. Local only. */
const TX_HISTORY_KEY = "agent-escrow-tx-history";
