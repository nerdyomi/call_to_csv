"""The group KYC sheet -> loans table."""
from pathlib import Path

import pytest

from call_pipeline import loansheet as ls

SHEET = Path(__file__).resolve().parents[1] / "ref" / "Copy of Group Wise KYC Data Verification - Sheet1.csv"


def test_amounts_phones_and_dates():
    assert ls.parse_amount("৳ 20,000") == 20000 and ls.parse_amount("৳ 0") == 0 and ls.parse_amount("") is None
    assert ls.parse_phone("1910402878") == "1910402878"
    assert ls.parse_phone("01910402878") == "1910402878" and ls.parse_phone("8801910402878") == "1910402878"
    assert ls.parse_phone("") is None
    assert ls.parse_date("11/09/26") == "2026-11-09" and ls.parse_date("12/6/2026") == "2026-12-06"
    assert ls.parse_date("Dec 6, 2026") == "2026-12-06" and ls.parse_date("") is None and ls.parse_date("soon") is None


def test_group_range():
    assert ls.parse_group_range("233-253") == (233, 253) and ls.parse_group_range("240") == (240, 240)
    assert ls.parse_group_range("253-233") == (233, 253)
    with pytest.raises(SystemExit):
        ls.parse_group_range("abc")


def test_a_row_becomes_a_loan_without_a_decision():
    row = {"Protfolio": "Maize", "Group ID": "174", "Farmer ID": "165831", "Farmer Name": " Sohel  Rana ", "Phone": "1910402878",
           "Fund ID": "77022", "Fund Status": "Pending", "Fund Approval Status": "RC Approved", "Requested Amount": "৳ 20,000",
           "Approved Amount": "৳ 0", "Repayment History": "", "MF Name": "MD. X", "District": "Joypurhat ", "Upzila": "Y",
           "Call Status 1": "Did Not Receive", "Call Status 2": "", "Call Status 3": "Connected", "Call Status 4": "",
           "Note": "uni 20 shotok", "Date": "11/09/26", "Name": "jibon", "Group Creation Date": "Dec 6, 2026"}
    loan = ls.row_to_loan(row, 7)
    assert set(loan) == set(ls.LOAN_KEYS) and "decision" not in loan
    assert loan["farmer_name"] == "Sohel Rana" and loan["district"] == "Joypurhat" and loan["requested_amount"] == 20000
    assert loan["call_status"] == ["Did Not Receive", "Connected"] and loan["connected"] is True
    assert loan["agent"] == "jibon" and loan["sheet_row"] == 7 and loan["repayment_history"] is None
    assert ls.row_to_loan({"Fund ID": " "}, 1) is None


@pytest.mark.skipif(not SHEET.exists(), reason="reference sheet not present")
def test_groups_233_to_253_of_the_real_sheet():
    loans, warnings = ls.read_loans(SHEET, (233, 253))
    assert len(loans) == 131 and len({l["fund_id"] for l in loans}) == 131
    assert {l["group_id"] for l in loans} == set(range(233, 254))
    assert all(len(l["phone"]) == 10 for l in loans) and warnings == []
    assert all(set(l) == set(ls.LOAN_KEYS) for l in loans)


def test_import_sends_rows_in_batches_and_never_a_decision():
    class Db:
        def __init__(self):
            self.calls = []

        def upsert(self, table, rows, on_conflict):
            self.calls.append((table, rows, on_conflict))

    db = Db()
    if not SHEET.exists():
        pytest.skip("reference sheet not present")
    out = ls.import_loans(db, SHEET, (233, 253), batch=50)
    assert out["imported"] == 131 and [len(c[1]) for c in db.calls] == [50, 50, 31]
    assert all(c[0] == "loans" and c[2] == "fund_id" for c in db.calls)
    assert not any("decision" in r for c in db.calls for r in c[1])
