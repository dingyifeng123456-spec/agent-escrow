"""Minimal GenLayer JSON-RPC client for read-only contract calls."""

from __future__ import annotations

import json
import urllib.error
import urllib.request

from .calldata import decode_result, encode_read_request_data

ZERO_ADDRESS = "0x0000000000000000000000000000000000000000"


class RpcError(RuntimeError):
    """The RPC endpoint returned an error or an unusable response."""


class GenLayerClient:
    """Reads contract views through ``gen_call``.

    Only view methods are exposed: the indexer never signs or sends
    transactions, so it needs no keys and cannot move funds.
    """

    def __init__(self, rpc_url: str, contract_address: str, timeout: float = 20.0):
        self.rpc_url = rpc_url
        self.contract_address = contract_address
        self.timeout = timeout
        self._next_id = 1

    def _request(self, method: str, params: list):
        payload = {
            "jsonrpc": "2.0",
            "id": self._next_id,
            "method": method,
            "params": params,
        }
        self._next_id += 1
        request = urllib.request.Request(
            self.rpc_url,
            data=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:
                body = json.loads(response.read().decode("utf-8"))
        except (urllib.error.URLError, TimeoutError, ValueError) as exc:
            raise RpcError(f"{method} request failed: {exc}") from exc
        if isinstance(body, dict) and body.get("error"):
            error = body["error"]
            message = error.get("message", error) if isinstance(error, dict) else error
            raise RpcError(f"{method} returned an error: {message}")
        if not isinstance(body, dict) or "result" not in body:
            raise RpcError(f"{method} returned no result")
        return body["result"]

    def chain_id(self) -> int:
        result = self._request("eth_chainId", [])
        return int(result, 16) if isinstance(result, str) else int(result)

    def read_contract(self, method: str, args=None):
        """Call a view method and return the decoded Python value.

        The escrow contract returns JSON strings from most views; those
        are parsed here so callers always see dicts and lists.
        """
        data = encode_read_request_data(method, args or [])
        result = self._request(
            "gen_call",
            [
                {
                    "type": "read",
                    "to": self.contract_address,
                    "from": ZERO_ADDRESS,
                    "data": data,
                    "transaction_hash_variant": "latest-nonfinal",
                }
            ],
        )
        value = decode_result(result)
        if isinstance(value, str):
            try:
                return json.loads(value)
            except ValueError:
                return value
        return value
