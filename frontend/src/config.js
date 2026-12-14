const CONTRACT = "0x59BB504e70Aa0042B98463A7749bddCBE6D78c96";
const EXPLORER = "https://explorer-studio-dev.genlayer.com";
const FAUCET = "https://studio-dev.genlayer.com/";
const RPC_URL = "https://studio-dev.genlayer.com/api";
const CHAIN_ID = 61997;
const CHAIN_HEX = "0xf22d"; // 61997
const ZERO = "0x0000000000000000000000000000000000000000";
const LANG_KEY = "agent-escrow-lang-v2";
/* Dismissed version notice, remembered per deployment version so a
   redeployment (a new id here) shows the notice again. */
const VERSION_BANNER_KEY = "agent-escrow-version-banner";
const VERSION_BANNER_ID = "v3-live";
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
