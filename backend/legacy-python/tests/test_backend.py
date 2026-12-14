"""Backend unit tests. No network: the chain client is faked.

Run from the repository root:

    python3 -m unittest discover -s backend/legacy-python/tests -v
"""

import json
import os
import sys
import threading
import unittest
import urllib.request

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from src.calldata import (
    Address,
    decode_calldata,
    decode_result,
    encode_call,
    encode_calldata,
    encode_read_request_data,
    rlp_decode,
    rlp_encode,
)
from src.config import Config
from src.http_api import serve
from src.indexer import Indexer, MockClient
from src.notify import WebhookNotifier
from src.store import DealStore


class CalldataTests(unittest.TestCase):
    def test_roundtrip_values(self):
        values = [
            None,
            True,
            False,
            0,
            1,
            61997,
            10**18,
            -1,
            -123456,
            "",
            "get_deals",
            "交付验收",
            b"\x00\x01\xff",
            [1, "two", [3]],
            {"": "get_deals", "args": [0, 50]},
            {"b": 2, "a": 1},
        ]
        for value in values:
            with self.subTest(value=value):
                self.assertEqual(decode_calldata(encode_calldata(value)), value)

    def test_address_roundtrip(self):
        address = Address("0x51A9D359f55682151F9D33d2E3693A32aE96eCC9")
        decoded = decode_calldata(encode_calldata(address))
        self.assertEqual(str(decoded), "0x51a9d359f55682151f9d33d2e3693a32ae96ecc9")

    def test_map_keys_sorted(self):
        encoded = encode_calldata({"b": 1, "a": 2})
        self.assertLess(encoded.index(b"a"), encoded.index(b"b"))

    def test_call_shape(self):
        decoded = decode_calldata(encode_call("get_deals", [0, 50]))
        self.assertEqual(decoded, {"": "get_deals", "args": [0, 50]})
        decoded = decode_calldata(encode_call("get_stats"))
        self.assertEqual(decoded, {"": "get_stats"})

    def test_rlp_roundtrip(self):
        for item in [b"", b"\x00", b"hello", [b"a", [b"b", b""]], b"x" * 100]:
            with self.subTest(item=item[:10]):
                self.assertEqual(rlp_decode(rlp_encode(item)), item)
        self.assertEqual(rlp_encode(False), b"\x80")
        self.assertEqual(rlp_encode(True), b"\x01")

    def test_read_request_and_result(self):
        data = encode_read_request_data("get_stats")
        envelope = rlp_decode(bytes.fromhex(data[2:]))
        self.assertEqual(envelope[1], b"")  # leader_only = false
        self.assertEqual(decode_calldata(envelope[0]), {"": "get_stats"})

        payload = "0x" + rlp_encode(encode_calldata('{"deal_count": 3}')).hex()
        self.assertEqual(decode_result(payload), '{"deal_count": 3}')
        self.assertEqual(decode_result({"data": payload}), '{"deal_count": 3}')


class StoreTests(unittest.TestCase):
    def deal(self, deal_id=0, state="OPEN", milestone_state="OPEN"):
        return {
            "deal_id": deal_id,
            "buyer": "0x1111111111111111111111111111111111111111",
            "seller": "0x2222222222222222222222222222222222222222",
            "title": "Job",
            "amount_wei": "1000",
            "state": state,
            "milestones": [{"title": "M1", "amount_wei": "1000",
                            "state": milestone_state}],
        }

    def test_events_on_create_and_change(self):
        store = DealStore()
        events = store.apply_snapshot([self.deal()], {"deal_count": 1}, [])
        self.assertEqual([e["event"] for e in events], ["deal.created"])

        events = store.apply_snapshot(
            [self.deal(state="DELIVERED", milestone_state="DELIVERED")],
            {"deal_count": 1},
            [],
        )
        kinds = [e["event"] for e in events]
        self.assertIn("deal.state_changed", kinds)
        self.assertIn("milestone.state_changed", kinds)

        events = store.apply_snapshot(
            [self.deal(state="DELIVERED", milestone_state="DELIVERED")],
            {"deal_count": 1},
            [],
        )
        self.assertEqual(events, [])

    def test_filters(self):
        store = DealStore()
        store.apply_snapshot(
            [self.deal(0, "OPEN"), self.deal(1, "LISTED")], {}, []
        )
        deals, total = store.list_deals(state="listed")
        self.assertEqual(total, 1)
        self.assertEqual(deals[0]["deal_id"], 1)
        deals, total = store.list_deals(
            buyer="0x1111111111111111111111111111111111111111"
        )
        self.assertEqual(total, 2)


class IndexerAndApiTests(unittest.TestCase):
    def setUp(self):
        self.config = Config(mock=True, host="127.0.0.1", port=0)
        self.store = DealStore()
        self.indexer = Indexer(MockClient(), self.store)
        self.indexer.poll_once()
        self.server = serve(self.config, self.store, self.indexer)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()

    def get(self, path):
        with urllib.request.urlopen(
            f"http://127.0.0.1:{self.port}{path}", timeout=5
        ) as response:
            return response.status, json.loads(response.read())

    def test_health(self):
        status, body = self.get("/api/health")
        self.assertEqual(status, 200)
        self.assertEqual(body["status"], "ok")
        self.assertTrue(body["mock"])
        self.assertEqual(body["indexed_deals"], 2)
        self.assertEqual(body["chain_id"], 61997)

    def test_deals_stats_and_open_board(self):
        _, body = self.get("/api/deals")
        self.assertEqual(body["total"], 2)
        _, body = self.get("/api/deals?state=LISTED")
        self.assertEqual(body["total"], 1)
        _, body = self.get("/api/deals/0")
        self.assertEqual(body["title"], "Mock milestone deal")
        _, body = self.get("/api/open-deals")
        self.assertEqual(body["total"], 1)
        _, body = self.get("/api/stats")
        self.assertEqual(body["indexed_deals"], 2)
        self.assertEqual(body["contract_stats"]["deal_count"], 2)
        _, body = self.get("/api/activity")
        self.assertEqual(body["total"], 1)
        _, body = self.get("/api/events")
        self.assertEqual(body["total"], 2)

    def test_refresh(self):
        request = urllib.request.Request(
            f"http://127.0.0.1:{self.port}/api/refresh", method="POST"
        )
        with urllib.request.urlopen(request, timeout=5) as response:
            body = json.loads(response.read())
        self.assertTrue(body["refreshed"])
        self.assertEqual(body["events"], [])


class NotifierTests(unittest.TestCase):
    def test_signature_header(self):
        notifier = WebhookNotifier(["http://127.0.0.1:9/hook"], secret="s3cret")
        captured = {}

        def fake_urlopen(request, timeout=None):
            captured["headers"] = dict(request.header_items())
            captured["body"] = request.data

            class Response:
                status = 200

                def __enter__(self):
                    return self

                def __exit__(self, *args):
                    return False

            return Response()

        import src.notify as notify_module

        original = notify_module.urllib.request.urlopen
        notify_module.urllib.request.urlopen = fake_urlopen
        try:
            ok = notifier._deliver(
                "http://127.0.0.1:9/hook",
                {"event": "deal.created", "deal_id": 1},
            )
        finally:
            notify_module.urllib.request.urlopen = original
        self.assertTrue(ok)
        headers = {k.lower(): v for k, v in captured["headers"].items()}
        self.assertTrue(headers["x-agent-escrow-signature"].startswith("sha256="))
        self.assertEqual(headers["x-agent-escrow-event"], "deal.created")


if __name__ == "__main__":
    unittest.main()
