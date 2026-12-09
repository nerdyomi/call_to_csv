"""Credit scores (an .xlsx workbook with one `<Portfolio>_scores` sheet per portfolio) -> the `loan_scores` table.

A sheet has a title row, then a header row with Loan_Request_ID (= the loan's Fund ID), then one row per loan.
Only the score columns listed in SCORE_COLUMNS are kept, plus the portfolio's own farming total
(Total_crop_Farming_Score, Total_cow_Farming_Score, Total_fish_Farming_Score, ...)."""
from __future__ import annotations

import math
import re
from pathlib import Path

SCORE_COLUMNS = (
    "Tier", "Personal", "Family", "Assets", "Finance", "Loan_History", "Network", "Social_Factors", "Total_Generic_Score",
    "Variety", "Experience", "Infrastructure", "Other_Farming_Activity", "Advisory", "Storage", "Land", "Agri_Machinery",
    "Upazila_Score", "AEZ_Score", "Profitability", "Repayment_Capacity", "Input_Cost", "Fertilizer", "Market_Access",
    "Disease_Risk", "Total_crop_Farming_Score", "Total_Score", "Prev_Loan_Count", "Prev_Total_Disbursed", "Loan_Gap_Days",
    "Prev_Loan_Track_Score", "Existing_Score_Weight", "Final_Score",
)

# the sheets spell a few headers differently
ALIASES = {
    "Total Score": "Total_Score", "Agri_Machinary": "Agri_Machinery", "Profitibility": "Profitability",
    "Other Farming Activity": "Other_Farming_Activity", "Other_Farming": "Other_Farming_Activity",
}
FARMING_TOTAL = re.compile(r"^Total_\w+_Farming_Score$", re.I)   # Total_crop_..., Total_cow_..., Total_Vegetable_...
ID_COLUMN = "Loan_Request_ID"


def clean_header(h) -> str:
    s = re.sub(r"\s+", " ", str(h).strip()) if h is not None else ""
    return ALIASES.get(s, s)


def clean_value(v):
    """Numbers stay numbers (whole numbers as int), text stays text, blanks and NaN become None."""
    if v is None:
        return None
    if isinstance(v, bool):
        return v
    if isinstance(v, (int, float)):
        if isinstance(v, float) and (math.isnan(v) or math.isinf(v)):
            return None
        return int(v) if float(v).is_integer() else round(float(v), 4)
    s = str(v).strip()
    return s or None


def fund_id(v) -> str | None:
    s = re.sub(r"\.0$", "", str(v).strip()) if v is not None else ""
    return s or None


def read_scores(path: Path, only_ids: set[str] | None = None) -> tuple[dict[str, dict], list[str]]:
    """{fund_id: {"source_sheet": ..., "scores": {...}}} and plain-words notes. Sheets used: names ending in _scores."""
    import openpyxl

    notes: list[str] = []
    out: dict[str, dict] = {}
    wb = openpyxl.load_workbook(path, read_only=True, data_only=True)
    try:
        for ws in wb.worksheets:
            if not ws.title.lower().endswith("_scores"):
                continue
            rows = ws.iter_rows(values_only=True)
            header: list[str] | None = None
            for _ in range(4):                       # the header is in the first rows (after a title row)
                row = next(rows, None)
                if row is None:
                    break
                cand = [clean_header(c) for c in row]
                if ID_COLUMN in cand:
                    header = cand
                    break
            if header is None:
                notes.append(f"sheet {ws.title}: no {ID_COLUMN} column found, skipped")
                continue
            wanted = {i: h for i, h in enumerate(header) if h in SCORE_COLUMNS or FARMING_TOTAL.match(h)}
            id_at = header.index(ID_COLUMN)
            for row in rows:
                fid = fund_id(row[id_at]) if id_at < len(row) else None
                if not fid or (only_ids is not None and fid not in only_ids):
                    continue
                scores = {h: clean_value(row[i]) for i, h in wanted.items() if i < len(row)}
                scores = {k: v for k, v in scores.items() if v is not None}
                if fid in out:
                    notes.append(f"loan {fid} is in {out[fid]['source_sheet']} and {ws.title}; the later one is used")
                out[fid] = {"source_sheet": ws.title, "scores": scores}
    finally:
        wb.close()
    return out, notes


def import_scores(db, path: Path, batch: int = 100) -> dict:
    """Scores for the loans that are in the `loans` table (a score for an unknown loan has nowhere to go)."""
    ids = {r["fund_id"] for r in db.select("loans", "select=fund_id&limit=10000")}
    found, notes = read_scores(path, ids)
    rows = [{"fund_id": f, "source_sheet": v["source_sheet"], "scores": v["scores"]} for f, v in found.items()]
    for i in range(0, len(rows), batch):
        db.upsert("loan_scores", rows[i:i + batch], on_conflict="fund_id")
    return {"loans": len(ids), "imported": len(rows), "without_score": len(ids) - len(rows), "notes": notes}
