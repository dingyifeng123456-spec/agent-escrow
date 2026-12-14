"""Backend configuration, read from environment variables.

Every value has a default matching the live Studio Next deployment, so
``python3 backend/server.py`` works with no setup. See backend/README.md
for the full list and .env.example for a template.
"""

from __future__ import annotations

import os
from dataclasses import dataclass, field

DEFAULT_RPC_URL = "https://studio-dev.genlayer.com/api"
DEFAULT_CONTRACT = "0x51A9D359f55682151F9D33d2E3693A32aE96eCC9"
DEFAULT_CHAIN_ID = 61997


def _int_env(name: str, default: int) -> int:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        return int(raw)
    except ValueError:
        return default


def _bool_env(name: str) -> bool:
    return os.environ.get(name, "").strip().lower() in ("1", "true", "yes", "on")


@dataclass
class Config:
    rpc_url: str = DEFAULT_RPC_URL
    contract_address: str = DEFAULT_CONTRACT
    chain_id: int = DEFAULT_CHAIN_ID
    host: str = "127.0.0.1"
    port: int = 8787
    poll_interval_seconds: int = 30
    page_size: int = 50
    max_deals: int = 1000
    activity_limit: int = 50
    request_timeout_seconds: float = 20.0
    state_file: str = ""
    webhook_urls: list = field(default_factory=list)
    webhook_secret: str = ""
    admin_token: str = ""
    mock: bool = False

    @classmethod
    def from_env(cls) -> "Config":
        webhooks = [
            url.strip()
            for url in os.environ.get("WEBHOOK_URLS", "").split(",")
            if url.strip()
        ]
        return cls(
            rpc_url=os.environ.get("GENLAYER_RPC_URL", DEFAULT_RPC_URL).strip(),
            contract_address=os.environ.get(
                "CONTRACT_ADDRESS", DEFAULT_CONTRACT
            ).strip(),
            chain_id=_int_env("CHAIN_ID", DEFAULT_CHAIN_ID),
            host=os.environ.get("HOST", "127.0.0.1").strip(),
            port=_int_env("PORT", 8787),
            poll_interval_seconds=max(5, _int_env("POLL_INTERVAL_SECONDS", 30)),
            page_size=max(1, min(200, _int_env("PAGE_SIZE", 50))),
            max_deals=max(1, _int_env("MAX_DEALS", 1000)),
            activity_limit=max(1, min(200, _int_env("ACTIVITY_LIMIT", 50))),
            request_timeout_seconds=float(
                os.environ.get("REQUEST_TIMEOUT_SECONDS", "20") or 20
            ),
            state_file=os.environ.get("STATE_FILE", "").strip(),
            webhook_urls=webhooks,
            webhook_secret=os.environ.get("WEBHOOK_SECRET", ""),
            admin_token=os.environ.get("ADMIN_TOKEN", ""),
            mock=_bool_env("MOCK"),
        )
