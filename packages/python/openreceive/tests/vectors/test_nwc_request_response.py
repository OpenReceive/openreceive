import pytest

from openreceive import settlement
from openreceive.nwc import requests
from tests.conftest import load_vector

VECTOR = load_vector("nwc-request-response.json")


@pytest.mark.parametrize("case", VECTOR["cases"], ids=lambda case: case["name"])
def test_nwc_request_response(case: dict) -> None:
    if case["method"] == "make_invoice":
        assert (
            requests.make_invoice_request(case["openreceive_request"])
            == case["expected_nip47_request"]
        )
        if "expected_openreceive_response" in case:
            actual = requests.normalize_make_invoice_response(case["raw_response"])
            for key, value in case["expected_openreceive_response"].items():
                assert actual[key] == value, key
        return
    assert (
        requests.list_transactions_request(case["openreceive_request"])
        == case["expected_nip47_request"]
    )
    if case.get("expected_error"):
        with pytest.raises(ValueError):
            requests.normalize_list_transactions_response(case["raw_response"])
        return
    if "expected_openreceive_response" in case:
        actual = requests.normalize_list_transactions_response(case["raw_response"])
        if "expected_skipped_rows" in case:
            assert actual.get("skipped_rows", 0) == case["expected_skipped_rows"]
        expected = case["expected_openreceive_response"]
        assert len(actual["transactions"]) == len(expected["transactions"])
        for index, row in enumerate(expected["transactions"]):
            for key, value in row.items():
                assert actual["transactions"][index][key] == value, f"row {index} {key}"


def test_unrecognized_shape_fails_the_scan() -> None:
    with pytest.raises(ValueError):
        requests.normalize_list_transactions_response({"unexpected": "shape"})
    with pytest.raises(ValueError):
        requests.normalize_list_transactions_response({"transactions": [{"payment_hash": "bad"}]})


def test_a_skipped_row_count_survives_normalizing_the_page_again() -> None:
    # The client normalizes the wallet's page and the wallet walk normalizes it
    # again: the count must survive, or a full page with a dropped row reads as
    # the end of the wallet's history.
    once = requests.normalize_list_transactions_response(
        {
            "transactions": [
                {"payment_hash": "not-hex"},
                {"payment_hash": "a" * 64, "amount": 1000, "state": "settled"},
            ]
        }
    )
    assert once["skipped_rows"] == 1
    assert requests.normalize_list_transactions_response(once)["skipped_rows"] == 1


def test_empty_reply_is_an_empty_scan() -> None:
    assert requests.normalize_list_transactions_response({}) == {"transactions": []}
    assert requests.normalize_list_transactions_response(None) == {"transactions": []}


def test_the_fractional_timestamp_case_is_in_the_vector() -> None:
    # The parametrized test above runs every case: this names the one that
    # must be there, so dropping it from the vector cannot pass unseen.
    assert "a timestamp with a fraction of a second is read as its whole second" in [
        case["name"] for case in VECTOR["cases"]
    ]


def test_a_wallet_timestamp_with_a_fraction_is_floored() -> None:
    row = requests.normalize_transaction(
        {
            "payment_hash": "a" * 64,
            "amount": 1000,
            "createdAt": 1717171700.25,
            "expiresAt": 1717175300.999,
            "settledAt": 1717171717.5,
        }
    )
    assert (row["created_at"], row["expires_at"], row["settled_at"]) == (
        1717171700,
        1717175300,
        1717171717,
    )
    assert all(type(row[key]) is int for key in ("created_at", "expires_at", "settled_at"))
    # The settlement rule reads the wallet's own number the same way.
    assert settlement.is_settled({"settled_at": 1717171717.5})
    assert settlement.status(row) == "settled"
    # A whole number, as a number or as text, reads as before.
    row = requests.normalize_transaction({"created_at": 1717171700.0, "settled_at": "1717171717"})
    assert (row["created_at"], row["settled_at"]) == (1717171700, 1717171717)


@pytest.mark.parametrize(
    "value", [-1.5, float("nan"), float("inf"), float("-inf"), "1717171717.5", "soon", True, [1]]
)
@pytest.mark.parametrize("field", ["created_at", "expires_at", "settled_at"])
def test_a_timestamp_that_is_no_time_is_still_refused(field: str, value: object) -> None:
    with pytest.raises((ValueError, TypeError)):
        requests.normalize_transaction({"payment_hash": "a" * 64, field: value})


@pytest.mark.parametrize("field", ["amount", "amount_msats", "fees_paid"])
def test_an_amount_with_a_fraction_is_still_refused(field: str) -> None:
    # Money stays exact: only the three timestamps are floored.
    with pytest.raises(ValueError):
        requests.normalize_transaction({"payment_hash": "a" * 64, field: 1000.5})
    with pytest.raises(ValueError):
        requests.normalize_make_invoice_response(
            {"invoice": "lnbc1", "payment_hash": "a" * 64, "amount": 1000.5}
        )


def test_a_minted_invoice_with_sub_second_times_is_read() -> None:
    # A wallet that keeps sub-second times sends them on the invoice it makes
    # too. Refusing them there refused every invoice of that wallet.
    minted = requests.normalize_make_invoice_response(
        {
            "invoice": "lnbc1",
            "payment_hash": "a" * 64,
            "amount": 1000,
            "created_at": 1717171700.25,
            "expires_at": 1717175300.999,
        }
    )
    assert (minted["created_at"], minted["expires_at"]) == (1717171700, 1717175300)
    assert all(type(minted[key]) is int for key in ("created_at", "expires_at"))
    for field in ("created_at", "expires_at"):
        for value in (-1.5, float("nan"), "1717171700.25", True):
            with pytest.raises((ValueError, TypeError)):
                requests.normalize_make_invoice_response(
                    {"invoice": "lnbc1", "payment_hash": "a" * 64, "amount": 1000, field: value}
                )


def test_the_fee_survives_normalizing_the_row_again() -> None:
    # The client normalizes the wallet's page and the wallet walk normalizes it
    # again. The second reading looked for the wallet's own name for the fee
    # only, so a payment found by a scan lost it.
    once = requests.normalize_transaction(
        {"payment_hash": "a" * 64, "amount": 1000, "fees_paid": 12, "state": "settled"}
    )
    assert once["fees_paid_msats"] == 12
    assert requests.normalize_transaction(once)["fees_paid_msats"] == 12
    page = requests.normalize_list_transactions_response({"transactions": [once]})
    assert page["transactions"][0]["fees_paid_msats"] == 12
