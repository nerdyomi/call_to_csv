"""The group KYC sheet (CSV) -> rows of the `loans` table. See supabase/migrations/007_loans.sql.

The decision column is never part of what is written, so importing a newer sheet again keeps every decision."""
from __future__ import annotations

import csv
import re
from datetime import date, datetime
from pathlib import Path

CALL_STATUS_COLUMNS = ("Call Status 1", "Call Status 2", "Call Status 3", "Call Status 4")

# every row sent to the database has all of these keys (a batch upsert needs identical keys)
LOAN_KEYS = ("fund_id", "group_id", "farmer_id", "farmer_name", "phone", "portfolio", "fund_status", "approval_status",
             "requested_amount", "approved_amount", "repayment_history", "mf_name", "district", "upazila",
             "call_status", "connected", "cex_note", "call_date", "agent", "group_created", "sheet_row")


def _text(v: str | None) -> str | None:
    v = re.sub(r"\s+", " ", (v or "").strip())
    return v or None


def parse_amount(v: str | None) -> int | None:
    """'৳ 20,000' -> 20000 ; '' -> None"""
    digits = re.sub(r"[^\d.]", "", v or "")
    if not digits:
        return None
    try:
        return int(float(digits))
    except ValueError:
        return None


def parse_phone(v: str | None) -> str | None:
    """Last 10 digits: '1910402878', '01910402878' and '8801910402878' all become '1910402878'."""
    digits = re.sub(r"\D", "", v or "")
    return digits[-10:] if len(digits) >= 10 else (digits or None)


def parse_date(v: str | None) -> str | None:
    """'11/09/26', '12/6/2026' (month first) and 'Dec 6, 2026' -> ISO date; anything else -> None."""
    s = (v or "").strip()
    for fmt in ("%m/%d/%Y", "%m/%d/%y", "%b %d, %Y", "%B %d, %Y", "%Y-%m-%d"):
        try:
            return datetime.strptime(s, fmt).date().isoformat()
        except ValueError:
            continue
    return None


def parse_group(v: str | None) -> int | None:
    m = re.search(r"\d+", v or "")
    return int(m.group()) if m else None


def row_to_loan(row: dict, sheet_row: int) -> dict | None:
    fund_id = _text(row.get("Fund ID"))
    if not fund_id:
        return None
    statuses = [s for s in (_text(row.get(c)) for c in CALL_STATUS_COLUMNS) if s]
    return {
        "fund_id": fund_id,
        "group_id": parse_group(row.get("Group ID")),
        "farmer_id": _text(row.get("Farmer ID")),
        "farmer_name": _text(row.get("Farmer Name")),
        "phone": parse_phone(row.get("Phone")),
        "portfolio": _text(row.get("Protfolio")) or _text(row.get("Portfolio")),
        "fund_status": _text(row.get("Fund Status")),
        "approval_status": _text(row.get("Fund Approval Status")),
        "requested_amount": parse_amount(row.get("Requested Amount")),
        "approved_amount": parse_amount(row.get("Approved Amount")),
        "repayment_history": _text(row.get("Repayment History")),
        "mf_name": _text(row.get("MF Name")),
        "district": _text(row.get("District")),
        "upazila": _text(row.get("Upzila")) or _text(row.get("Upazila")),
        "call_status": statuses,
        "connected": any(s.lower() == "connected" for s in statuses),
        "cex_note": (row.get("Note") or "").strip() or None,
        "call_date": parse_date(row.get("Date")),
        "agent": _text(row.get("Name")),
        "group_created": parse_date(row.get("Group Creation Date")),
        "sheet_row": sheet_row,
    }


def read_loans(path: Path, groups: tuple[int, int] | None = None) -> tuple[list[dict], list[str]]:
    """Rows to import (optionally only groups a..b) and plain-words warnings."""
    warnings: list[str] = []
    with open(path, encoding="utf-8-sig", newline="") as f:
        rows = list(csv.DictReader(f))
    if not rows or "Fund ID" not in rows[0]:
        raise SystemExit(f"{path.name} has no 'Fund ID' column: is this the group KYC sheet?")
    loans: dict[str, dict] = {}
    for i, r in enumerate(rows, start=1):
        loan = row_to_loan(r, i)
        if loan is None:
            continue
        if groups and not (loan["group_id"] is not None and groups[0] <= loan["group_id"] <= groups[1]):
            continue
        if loan["fund_id"] in loans:
            warnings.append(f"Fund ID {loan['fund_id']} appears twice (sheet rows {loans[loan['fund_id']]['sheet_row']} and {i}); the later row is used")
        if not loan["phone"] or len(loan["phone"]) != 10:
            warnings.append(f"Fund ID {loan['fund_id']}: phone '{r.get('Phone')}' is not 10 digits, so it cannot be matched to a recording")
        loans[loan["fund_id"]] = loan
    return list(loans.values()), warnings


def parse_group_range(text: str) -> tuple[int, int]:
    """'233-253' -> (233, 253); '240' -> (240, 240)"""
    m = re.fullmatch(r"\s*(\d+)\s*(?:-\s*(\d+))?\s*", text or "")
    if not m:
        raise SystemExit(f"--groups must look like 233-253 (or a single number), not '{text}'")
    a = int(m.group(1))
    b = int(m.group(2) or a)
    return (min(a, b), max(a, b))


def import_loans(db, path: Path, groups: tuple[int, int] | None = None, batch: int = 200) -> dict:
    loans, warnings = read_loans(path, groups)
    for i in range(0, len(loans), batch):
        db.upsert("loans", loans[i:i + batch], on_conflict="fund_id")
    return {"imported": len(loans), "warnings": warnings, "groups": sorted({l["group_id"] for l in loans if l["group_id"] is not None})}
