import pytest

from openreceive.nwc.uri import NwcUriParseError, parse_uri
from tests.conftest import load_vector

VECTOR = load_vector("nwc-uri-parse.json")


@pytest.mark.parametrize("case", VECTOR["cases"], ids=lambda case: case["name"])
def test_nwc_uri_parse(case: dict) -> None:
    if "expected_error" in case:
        with pytest.raises(NwcUriParseError) as raised:
            parse_uri(case["uri"])
        assert raised.value.code == case["expected_error"]
        return
    parsed = parse_uri(case["uri"])
    expected = case["expected"]
    assert parsed.wallet_pubkey == expected["wallet_pubkey"]
    assert list(parsed.relays) == expected["relays"]
    assert bool(parsed.client_secret) == expected["secret_present"]
    assert parsed.lud16 == expected.get("lud16")
    assert parsed.redacted == expected["redacted"]
    # The secret never appears in the connection's repr.
    assert parsed.client_secret not in repr(parsed)


def test_the_uppercase_pubkey_case_is_in_the_vector() -> None:
    # The parametrized test above runs every case: this names the one that
    # must be there, so dropping it from the vector cannot pass unseen.
    assert "uppercase wallet pubkey is read as lowercase" in [
        case["name"] for case in VECTOR["cases"]
    ]


def test_a_pubkey_written_in_capitals_is_handed_on_in_lower_case() -> None:
    # Events carry a pubkey in lower case. The transport lowered it for its own
    # use; the parser's output still carried the capitals, so every other
    # reader of the connection (and the redacted code in a log) compared a
    # different string.
    case = next(
        case
        for case in VECTOR["cases"]
        if case["name"] == "uppercase wallet pubkey is read as lowercase"
    )
    mixed = "aB" * 32
    parsed = parse_uri(case["uri"].replace("A" * 64, mixed))
    assert parsed.wallet_pubkey == "ab" * 32
    assert parsed.redacted == case["expected"]["redacted"].replace("a" * 64, "ab" * 32)
    assert mixed not in parsed.redacted and parsed.client_secret not in parsed.redacted
    # A code already in lower case is handed on byte for byte.
    lower = parse_uri(case["uri"].replace("A" * 64, "ab" * 32))
    assert (lower.wallet_pubkey, lower.redacted) == (parsed.wallet_pubkey, parsed.redacted)
