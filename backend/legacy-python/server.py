#!/usr/bin/env python3
"""ARCHIVED: legacy Python backend entrypoint.

The supported backend is the Node service in backend/src/ (see
backend/README.md). This Python implementation is kept for reference
only: it receives no fixes, is not run in CI, and must not be
deployed. Its API differs from the Node service.


    python3 backend/legacy-python/server.py            # poll Studio Next, serve the API
    MOCK=1 python3 backend/legacy-python/server.py     # offline demo data
    python3 backend/legacy-python/server.py --once     # one poll, print stats, exit

Configuration is by environment variable; see backend/README.md.
Standard library only — no packages to install.
"""

from __future__ import annotations

import argparse
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from src.config import Config
from src.http_api import serve
from src.indexer import Indexer, MockClient
from src.notify import WebhookNotifier
from src.rpc import GenLayerClient, RpcError
from src.store import DealStore


def build(config: Config):
    store = DealStore(state_file=config.state_file)
    if config.mock:
        client = MockClient(chain_id=config.chain_id)
    else:
        client = GenLayerClient(
            config.rpc_url,
            config.contract_address,
            timeout=config.request_timeout_seconds,
        )
    notifier = WebhookNotifier(config.webhook_urls, secret=config.webhook_secret)
    indexer = Indexer(
        client,
        store,
        notifier=notifier,
        page_size=config.page_size,
        max_deals=config.max_deals,
        activity_limit=config.activity_limit,
    )
    return store, indexer, notifier


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="Agent Escrow backend")
    parser.add_argument("--once", action="store_true",
                        help="poll once, print the index summary, and exit")
    parser.add_argument("--mock", action="store_true",
                        help="serve sample data instead of reading the chain")
    parser.add_argument("--port", type=int, default=None, help="override PORT")
    parser.add_argument("--host", default=None, help="override HOST")
    args = parser.parse_args(argv)

    config = Config.from_env()
    if args.mock:
        config.mock = True
    if args.port is not None:
        config.port = args.port
    if args.host:
        config.host = args.host

    store, indexer, notifier = build(config)

    if args.once:
        indexer.check_chain()
        try:
            events = indexer.poll_once()
        except (RpcError, ValueError) as exc:
            print(json.dumps({"error": str(exc)}, indent=2))
            return 1
        print(json.dumps(
            {"events": events, "summary": store.summary()}, indent=2, default=str
        ))
        return 0

    notifier.start()
    indexer.start(config.poll_interval_seconds)
    server = serve(config, store, indexer)
    mode = "mock data" if config.mock else f"contract {config.contract_address}"
    print(
        f"agent-escrow backend on http://{config.host}:{config.port} "
        f"({mode}, chain {config.chain_id}, poll every "
        f"{config.poll_interval_seconds}s)",
        flush=True,
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("shutting down")
    finally:
        indexer.stop()
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
