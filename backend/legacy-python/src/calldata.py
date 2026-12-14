"""GenLayer calldata codec and the RLP envelope used by ``gen_call``.

GenLayer contracts do not use Ethereum ABI encoding. A call is a
calldata *map* such as ``{"": "get_deals", "args": [0, 50]}`` encoded
with a compact tagged format:

- unsigned LEB128 varints carry a 3-bit type tag in the low bits and
  the value (or length) in the remaining bits;
- type 0 is the special group: 0 = null, 8 = false, 16 = true,
  24 = address followed by 20 raw bytes;
- type 1 = non-negative integer, type 2 = negative integer stored as
  ``-value - 1``, type 3 = bytes, type 4 = UTF-8 string,
  type 5 = array, type 6 = map (entries sorted by key, each key a
  varint byte length plus UTF-8 bytes, then the encoded value).

For a read, the encoded call and a ``leader_only`` flag are wrapped as
an RLP list ``[calldata, leader_only]`` and sent as the ``data`` field
of a ``gen_call`` JSON-RPC request. The result comes back as an
RLP-encoded byte string holding one calldata value.
"""

from __future__ import annotations

__all__ = [
    "Address",
    "CalldataError",
    "decode_calldata",
    "decode_result",
    "encode_call",
    "encode_calldata",
    "encode_read_request_data",
    "rlp_decode",
    "rlp_encode",
]

_TYPE_SPECIAL = 0
_TYPE_POS_INT = 1
_TYPE_NEG_INT = 2
_TYPE_BYTES = 3
_TYPE_STRING = 4
_TYPE_ARRAY = 5
_TYPE_MAP = 6

_SPECIAL_NULL = 0
_SPECIAL_FALSE = 1 << 3
_SPECIAL_TRUE = 2 << 3
_SPECIAL_ADDRESS = 3 << 3


class CalldataError(ValueError):
    """Raised when calldata or RLP bytes cannot be decoded."""


class Address(bytes):
    """A 20-byte account or contract address in calldata."""

    def __new__(cls, value):
        if isinstance(value, str):
            text = value[2:] if value.startswith(("0x", "0X")) else value
            try:
                raw = bytes.fromhex(text)
            except ValueError as exc:
                raise CalldataError(f"invalid address: {value!r}") from exc
        else:
            raw = bytes(value)
        if len(raw) != 20:
            raise CalldataError(f"address must be 20 bytes, got {len(raw)}")
        return super().__new__(cls, raw)

    def __str__(self) -> str:
        return "0x" + self.hex()

    __repr__ = __str__


def _encode_varint(out: bytearray, value: int) -> None:
    if value < 0:
        raise CalldataError("varint cannot be negative")
    while True:
        byte = value & 0x7F
        value >>= 7
        if value:
            out.append(byte | 0x80)
        else:
            out.append(byte)
            return


def _encode_tagged(out: bytearray, value: int, type_tag: int) -> None:
    _encode_varint(out, (value << 3) | type_tag)


def _encode_value(out: bytearray, value) -> None:
    if value is None:
        out.append(_SPECIAL_NULL)
    elif value is True:
        out.append(_SPECIAL_TRUE)
    elif value is False:
        out.append(_SPECIAL_FALSE)
    elif isinstance(value, Address):
        out.append(_SPECIAL_ADDRESS)
        out.extend(value)
    elif isinstance(value, int):
        if value >= 0:
            _encode_tagged(out, value, _TYPE_POS_INT)
        else:
            _encode_tagged(out, -value - 1, _TYPE_NEG_INT)
    elif isinstance(value, str):
        raw = value.encode("utf-8")
        _encode_tagged(out, len(raw), _TYPE_STRING)
        out.extend(raw)
    elif isinstance(value, (bytes, bytearray)):
        _encode_tagged(out, len(value), _TYPE_BYTES)
        out.extend(value)
    elif isinstance(value, (list, tuple)):
        _encode_tagged(out, len(value), _TYPE_ARRAY)
        for item in value:
            _encode_value(out, item)
    elif isinstance(value, dict):
        items = sorted(value.items(), key=lambda kv: [ord(c) for c in kv[0]])
        _encode_tagged(out, len(items), _TYPE_MAP)
        for key, item in items:
            if not isinstance(key, str):
                raise CalldataError("calldata map keys must be strings")
            raw_key = key.encode("utf-8")
            _encode_varint(out, len(raw_key))
            out.extend(raw_key)
            _encode_value(out, item)
    else:
        raise CalldataError(f"unsupported calldata value: {type(value).__name__}")


def encode_calldata(value) -> bytes:
    """Encode one Python value as GenLayer calldata."""
    out = bytearray()
    _encode_value(out, value)
    return bytes(out)


def encode_call(method: str, args=None, kwargs=None) -> bytes:
    """Encode a contract call: ``{"": method, "args": [...]}``."""
    call = {"": method}
    if args:
        call["args"] = list(args)
    if kwargs:
        call["kwargs"] = dict(kwargs)
    return encode_calldata(call)


class _Reader:
    def __init__(self, data: bytes):
        self.data = data
        self.pos = 0

    def take(self, count: int) -> bytes:
        end = self.pos + count
        if end > len(self.data):
            raise CalldataError("calldata ends unexpectedly")
        chunk = self.data[self.pos:end]
        self.pos = end
        return chunk

    def varint(self) -> int:
        result = 0
        shift = 0
        while True:
            if self.pos >= len(self.data):
                raise CalldataError("calldata ends inside a varint")
            byte = self.data[self.pos]
            self.pos += 1
            result |= (byte & 0x7F) << shift
            if byte < 0x80:
                return result
            shift += 7
            if shift > 4096:
                raise CalldataError("varint is unreasonably long")


def _decode_value(reader: _Reader):
    head = reader.varint()
    if head == _SPECIAL_NULL:
        return None
    if head == _SPECIAL_FALSE:
        return False
    if head == _SPECIAL_TRUE:
        return True
    if head == _SPECIAL_ADDRESS:
        return Address(reader.take(20))
    type_tag = head & 0b111
    value = head >> 3
    if type_tag == _TYPE_POS_INT:
        return value
    if type_tag == _TYPE_NEG_INT:
        return -value - 1
    if type_tag == _TYPE_BYTES:
        return reader.take(value)
    if type_tag == _TYPE_STRING:
        return reader.take(value).decode("utf-8")
    if type_tag == _TYPE_ARRAY:
        return [_decode_value(reader) for _ in range(value)]
    if type_tag == _TYPE_MAP:
        result = {}
        for _ in range(value):
            key_len = reader.varint()
            key = reader.take(key_len).decode("utf-8")
            result[key] = _decode_value(reader)
        return result
    raise CalldataError(f"unknown calldata type tag {type_tag}")


def decode_calldata(data: bytes):
    """Decode exactly one calldata value; trailing bytes are an error."""
    reader = _Reader(bytes(data))
    value = _decode_value(reader)
    if reader.pos != len(reader.data):
        raise CalldataError("trailing bytes after calldata value")
    return value


# ---------------------------------------------------------------- RLP

def rlp_encode(item) -> bytes:
    """Encode bytes / bool / int / list as Ethereum RLP."""
    if isinstance(item, bool):
        return rlp_encode(b"\x01" if item else b"")
    if isinstance(item, int):
        if item < 0:
            raise CalldataError("RLP cannot encode negative integers")
        raw = item.to_bytes((item.bit_length() + 7) // 8, "big") if item else b""
        return rlp_encode(raw)
    if isinstance(item, (bytes, bytearray)):
        raw = bytes(item)
        if len(raw) == 1 and raw[0] < 0x80:
            return raw
        return _rlp_length(len(raw), 0x80) + raw
    if isinstance(item, (list, tuple)):
        payload = b"".join(rlp_encode(child) for child in item)
        return _rlp_length(len(payload), 0xC0) + payload
    raise CalldataError(f"unsupported RLP value: {type(item).__name__}")


def _rlp_length(length: int, offset: int) -> bytes:
    if length < 56:
        return bytes([offset + length])
    raw = length.to_bytes((length.bit_length() + 7) // 8, "big")
    return bytes([offset + 55 + len(raw)]) + raw


def rlp_decode(data: bytes):
    """Decode one RLP item into bytes or nested lists of bytes."""
    item, pos = _rlp_decode_at(bytes(data), 0)
    if pos != len(data):
        raise CalldataError("trailing bytes after RLP item")
    return item


def _rlp_decode_at(data: bytes, pos: int):
    if pos >= len(data):
        raise CalldataError("RLP data ends unexpectedly")
    first = data[pos]
    if first < 0x80:
        return data[pos:pos + 1], pos + 1
    if first < 0xC0:  # byte string
        length, start = _rlp_read_length(data, pos, 0x80)
        end = start + length
        if end > len(data):
            raise CalldataError("RLP string overruns the data")
        return data[start:end], end
    length, start = _rlp_read_length(data, pos, 0xC0)  # list
    end = start + length
    if end > len(data):
        raise CalldataError("RLP list overruns the data")
    items = []
    cursor = start
    while cursor < end:
        item, cursor = _rlp_decode_at(data, cursor)
        items.append(item)
    if cursor != end:
        raise CalldataError("RLP list length mismatch")
    return items, end


def _rlp_read_length(data: bytes, pos: int, offset: int):
    first = data[pos]
    if first < offset + 56:
        return first - offset, pos + 1
    length_of_length = first - offset - 55
    start = pos + 1
    end = start + length_of_length
    if end > len(data):
        raise CalldataError("RLP length overruns the data")
    return int.from_bytes(data[start:end], "big"), end


def encode_read_request_data(method: str, args=None, leader_only: bool = False) -> str:
    """Hex ``data`` field for a ``gen_call`` read of ``method``."""
    payload = rlp_encode([encode_call(method, args), leader_only])
    return "0x" + payload.hex()


def decode_result(result) -> object:
    """Decode a ``gen_call`` result into a Python value.

    Accepts the shapes the RPC returns in practice: a hex string, an
    object with ``data`` (and optional ``status``), or a simulation
    object with ``result``. The payload is an RLP byte string holding
    one calldata value; a bare calldata payload is also accepted.
    """
    payload_hex = None
    if isinstance(result, str):
        payload_hex = result
    elif isinstance(result, dict):
        status = result.get("status")
        if isinstance(status, dict) and status.get("code") not in (None, 0):
            raise CalldataError(f"gen_call failed: {status.get('message', status)}")
        if isinstance(result.get("data"), str):
            payload_hex = result["data"]
        elif isinstance(result.get("result"), str):
            payload_hex = result["result"]
    if payload_hex is None:
        raise CalldataError(f"unexpected gen_call result shape: {result!r:.200}")
    text = payload_hex[2:] if payload_hex.startswith(("0x", "0X")) else payload_hex
    try:
        raw = bytes.fromhex(text)
    except ValueError as exc:
        raise CalldataError("gen_call result is not hex") from exc
    try:
        unwrapped = rlp_decode(raw)
    except CalldataError:
        return decode_calldata(raw)
    if isinstance(unwrapped, bytes):
        return decode_calldata(unwrapped)
    raise CalldataError("gen_call result is not a byte string")
