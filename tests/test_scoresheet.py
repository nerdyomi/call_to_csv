"""Credit scores workbook -> loan_scores."""
import pytest

from call_pipeline import scoresheet as sc


def make_book(path):
    import openpyxl
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Maize_scores"
    ws.append(["T2", "T3", 783, 0.64])                        # a title-like first row, as in the real workbook
    ws.append(["Loan_Request_ID", "Farmer_Name", "Tier", "Total_Generic_Score", "Total_crop_Farming_Score", "Total Score",
               "Agri_Machinary", "Prev_Loan_Count", "Prev_Total_Disbursed", "Loan_Gap_Days", "Final_Score", "CRM_notes"])
    ws.append([101.0, "A", "T3", 190.22, 466, 656, 5, 1, 50000, 143, 708, "secret"])
    ws.append([102, "B", "T2", 190.9, 506, 697, None, 0, None, float("nan"), 697, None])
    ws.append([999, "C", "T1", 1, 1, 1, 1, 0, None, None, 1, None])
    cow = wb.create_sheet("Cow_scores")
    cow.append(["x"])
    cow.append(["Loan_Request_ID", "Tier", "Total_Generic_Score", "Total_cow_Farming_Score", "Final_Score"])
    cow.append(["201", "T1", 150, 300.5, 450.5])
    old = wb.create_sheet("Cow_score(9-10_Jul)")             # not a *_scores sheet: ignored
    old.append(["Loan_Request_ID", "Final_Score"])
    old.append(["101", 1])
    wb.save(path)


def test_reads_only_the_wanted_columns_for_the_asked_loans(tmp_path):
    p = tmp_path / "s.xlsx"
    make_book(p)
    found, notes = sc.read_scores(p, {"101", "102", "201"})
    assert set(found) == {"101", "102", "201"} and notes == []
    a = found["101"]
    assert a["source_sheet"] == "Maize_scores"
    assert a["scores"] == {"Tier": "T3", "Total_Generic_Score": 190.22, "Total_crop_Farming_Score": 466, "Total_Score": 656,
                           "Agri_Machinery": 5, "Prev_Loan_Count": 1, "Prev_Total_Disbursed": 50000, "Loan_Gap_Days": 143, "Final_Score": 708}
    assert "CRM_notes" not in a["scores"] and "Farmer_Name" not in a["scores"]       # not asked for, and personal
    b = found["102"]["scores"]
    assert "Loan_Gap_Days" not in b and "Prev_Total_Disbursed" not in b and b["Prev_Loan_Count"] == 0   # blanks / NaN dropped
    assert found["201"]["scores"]["Total_cow_Farming_Score"] == 300.5 and found["201"]["source_sheet"] == "Cow_scores"


def test_no_filter_returns_everything_and_unknown_ids_are_skipped_when_filtered(tmp_path):
    p = tmp_path / "s.xlsx"
    make_book(p)
    assert set(sc.read_scores(p)[0]) == {"101", "102", "999", "201"}
    assert set(sc.read_scores(p, {"999"})[0]) == {"999"}


def test_import_uses_only_loans_in_the_table(tmp_path):
    p = tmp_path / "s.xlsx"
    make_book(p)

    class Db:
        def __init__(self):
            self.up = []

        def select(self, table, query):
            return [{"fund_id": "101"}, {"fund_id": "102"}, {"fund_id": "555"}]

        def upsert(self, table, rows, on_conflict):
            self.up.append((table, rows, on_conflict))

    db = Db()
    out = sc.import_scores(db, p)
    assert out == {"loans": 3, "imported": 2, "without_score": 1, "notes": []}
    table, rows, conflict = db.up[0]
    assert table == "loan_scores" and conflict == "fund_id" and {r["fund_id"] for r in rows} == {"101", "102"}


def test_value_cleaning():
    assert sc.clean_value(5.0) == 5 and sc.clean_value(190.123456) == 190.1235 and sc.clean_value(" T3 ") == "T3"
    assert sc.clean_value("") is None and sc.clean_value(None) is None and sc.clean_value(float("nan")) is None
    assert sc.fund_id(78280.0) == "78280" and sc.fund_id(" ") is None