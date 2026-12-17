import { describe, expect, it } from "vitest";
import { parseAmount, parseDate, parsePhone, readLoans, readScoreTab, syncSheets, type Db } from "../lib/sheetsSync";

const HEAD = ["Group Creation Date", "Protfolio", "Group ID", "Farmer ID", "Farmer Name", "Phone", "Fund ID", "Fund Status", "Fund Approval Status",
  "Requested Amount", "Approved Amount", "Repayment History", "MF Name", "District", "Upzila", "Call Status 1", "Call Status 2", "Call Status 3", "Call Status 4", "Note", "Flag", "Date", "Name"];
const row = (o: Record<string, string>) => HEAD.map((h) => o[h] ?? "");

describe("sheet value parsers", () => {
  it("amounts, phones, dates", () => {
    expect(parseAmount("৳ 20,000")).toBe(20000);
    expect(parseAmount("")).toBeNull();
    expect(parsePhone("01910402878")).toBe("1910402878");
    expect(parsePhone("8801910402878")).toBe("1910402878");
    expect(parseDate("11/09/26")).toBe("2026-11-09");
    expect(parseDate("12/6/2026")).toBe("2026-12-06");
    expect(parseDate("Dec 6, 2026")).toBe("2026-12-06");
    expect(parseDate("13/40/2026")).toBeNull();
    expect(parseDate("soon")).toBeNull();
  });
});

describe("loans sheet", () => {
  const sheet = [
    HEAD,
    row({ "Group ID": "232", "Fund ID": "70001", Phone: "01700000001" }),
    row({ "Group ID": "233", "Fund ID": "70002", "Farmer Name": "A  B", Phone: "01700000002", "Requested Amount": "৳ 50,000", "Call Status 1": "Connected", "Call Status 2": "", Note: " ok ", Date: "12/6/2026" }),
    row({ "Group ID": "Group 301", "Fund ID": "70003", Phone: "1700000003", "Call Status 1": "No answer" }),
    row({ "Group ID": "240", "Fund ID": "" }),
    row({ "Group ID": "240", "Fund ID": "70002", "Farmer Name": "later" }),
  ];
  it("with no lower limit every row with a Fund ID is taken, even with no group", () => {
    const { loans } = readLoans([...sheet, row({ "Fund ID": "70009" })]);
    expect(loans.map((l) => l.fund_id)).toEqual(["70001", "70002", "70003", "70009"]);
  });
  it("can still limit to a minimum group; no upper limit, later duplicate wins", () => {
    const { loans, warnings } = readLoans(sheet, 233);
    expect(loans.map((l) => l.fund_id)).toEqual(["70002", "70003"]);
    expect(loans[0]).toMatchObject({ group_id: 240, farmer_name: "later" });
    expect(loans[1]).toMatchObject({ group_id: 301, phone: "1700000003", connected: false, call_status: ["No answer"] });
    expect(warnings.some((w) => /appears twice/.test(w))).toBe(true);
  });
  it("keeps updating a known loan whose group was corrected to below 233", () => {
    const { loans } = readLoans(sheet, 233, new Set(["70001"]));
    expect(loans.map((l) => l.fund_id)).toContain("70001");
  });
  it("parses a full row", () => {
    const { loans } = readLoans(sheet.slice(0, 1).concat([sheet[2]]), 233);
    expect(loans[0]).toMatchObject({ farmer_name: "A B", requested_amount: 50000, connected: true, call_status: ["Connected"], cex_note: "ok", call_date: "2026-12-06", sheet_row: 1 });
  });
  it("complains when the layout changed", () => {
    expect(() => readLoans([["a", "b"]])).toThrow(/Fund ID/);
  });
});

describe("score tabs", () => {
  const tab = [
    ["", "", ""],
    ["Loan_Request_ID", "Final_Score", "Land", "Other", "Total_crop_Farming_Score", "Agri_Machinary"],
    [70002, 612.5, "", 9, 80, 3],
    ["70003.0", 500.123456, 7, 1, 1, ""],
    ["", 1, 1, 1, 1, 1],
  ];
  it("keeps only score columns, per loan id", () => {
    const { rows } = readScoreTab("Paddy_scores", tab);
    expect(rows).toEqual([
      { fund_id: "70002", source_sheet: "Paddy_scores", scores: { Final_Score: 612.5, Total_crop_Farming_Score: 80, Agri_Machinery: 3 } },
      { fund_id: "70003", source_sheet: "Paddy_scores", scores: { Final_Score: 500.1235, Land: 7, Total_crop_Farming_Score: 1 } },
    ]);
  });
  it("an empty tab is skipped quietly", () => {
    expect(readScoreTab("Onion_scores", [])).toEqual({ rows: [], note: undefined });
  });
});

describe("sync keeps decisions and never deletes", () => {
  it("writes only new/changed loans, never decision columns", async () => {
    const writes: Record<string, any[]> = {};
    const db: Db = {
      async select(t) {
        if (t === "loan_scores") return [{ fund_id: "70002", source_sheet: "Paddy_scores", scores: { Final_Score: 600 } }];
        return t === "loans" ? [
          { fund_id: "70002", group_id: 240, farmer_name: "later", phone: "1700000002", decision: "approved", sheet_row: 4, call_status: [], connected: false },
          { fund_id: "69999", group_id: 250, decision: "rejected" }, // removed from the sheet
        ] : [];
      },
      async upsert(t, rows) { (writes[t] ??= []).push(...rows); },
      async remove() {},
    };
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string) => {
      const u = String(url);
      const body = u.includes("fields=sheets") ? { sheets: [{ properties: { title: "Paddy_scores" } }, { properties: { title: "Notes" } }] }
        : u.includes("kyc") ? { valueRanges: [{ values: [HEAD, row({ "Group ID": "233", "Fund ID": "70002", Phone: "01700000002" })] }] }
        : { valueRanges: [{ values: [["Loan_Request_ID", "Final_Score"], [70002, 600]] }] };
      return new Response(JSON.stringify(body), { status: 200 });
    }) as typeof fetch;
    try {
      const r = await syncSheets(db, "t", { kycSheetId: "kyc", scoresSheetId: "sc", kycTab: "Sheet1", minGroup: 233 });
      expect(r.loans_missing_from_sheet).toBe(1); // 69999 has a decision: it stays
      expect(r.loans_removed).toBe(0);
      expect(writes.loans?.every((l) => !("decision" in l))).toBe(true);
      expect(writes.loan_scores).toBeUndefined(); // same score as stored: nothing to write
    } finally { globalThis.fetch = realFetch; }
  });
});

describe("score comparison ignores key order", () => {
  it("rewrites a score only when a value really changed", async () => {
    const writes: any[] = [];
    const db: Db = {
      async select(t) { return t === "loan_scores" ? [{ fund_id: "1", source_sheet: "Paddy_scores", scores: { B: 2, A: 1 } }] : [{ fund_id: "1", group_id: 240 }]; },
      async upsert(t, rows) { if (t === "loan_scores") writes.push(...rows); },
      async remove() {},
    };
    const realFetch = globalThis.fetch;
    let scores: any[][] = [["Loan_Request_ID", "Tier", "Final_Score"], [1, 1, 2]];
    globalThis.fetch = (async (url: string) => {
      const u = String(url);
      return new Response(JSON.stringify(u.includes("fields=sheets") ? { sheets: [{ properties: { title: "Paddy_scores" } }] }
        : u.includes("kyc") ? { valueRanges: [{ values: [HEAD] }] } : { valueRanges: [{ values: scores }] }), { status: 200 });
    }) as typeof fetch;
    try {
      const cfg = { kycSheetId: "kyc", scoresSheetId: "sc", kycTab: "Sheet1", minGroup: 233 };
      await syncSheets(db, "t", cfg);
      expect(writes).toEqual([{ fund_id: "1", source_sheet: "Paddy_scores", scores: { Tier: 1, Final_Score: 2 } }]); // differs from {A,B}: written
    } finally { globalThis.fetch = realFetch; }
  });
});

describe("loans that left the sheet", () => {
  const mk = (rows: any[], sheetRows: string[][]) => {
    const removed: string[] = [];
    const db: Db = {
      async select(t) { return t === "loans" ? rows : []; },
      async upsert() {}, async remove(_t, _c, ids) { removed.push(...ids); },
    };
    const f = globalThis.fetch;
    globalThis.fetch = (async (url: string) => new Response(JSON.stringify(String(url).includes("fields=sheets") ? { sheets: [] } : { valueRanges: [{ values: [HEAD, ...sheetRows] }] }), { status: 200 })) as typeof fetch;
    return { db, removed, restore: () => { globalThis.fetch = f; } };
  };
  const cfg = { kycSheetId: "kyc", scoresSheetId: "sc", kycTab: "Sheet1", minGroup: 0 };
  it("removes a pending one, keeps one with a decision", async () => {
    const t = mk([{ fund_id: "1", decision: "pending" }, { fund_id: "2", decision: "pending" }, { fund_id: "3", decision: "approved" }, { fund_id: "4", decision: "pending" }],
      [row({ "Group ID": "5", "Fund ID": "1" }), row({ "Group ID": "5", "Fund ID": "4" })]);
    try {
      const r = await syncSheets(t.db, "t", cfg);
      expect(t.removed).toEqual(["2"]);
      expect(r).toMatchObject({ loans_removed: 1, loans_missing_from_sheet: 1 });
    } finally { t.restore(); }
  });
  it("removes nothing when the sheet looks emptied", async () => {
    const t = mk([{ fund_id: "1", decision: "pending" }, { fund_id: "2", decision: "pending" }, { fund_id: "3", decision: "pending" }], [row({ "Group ID": "5", "Fund ID": "1" })]);
    try {
      const r = await syncSheets(t.db, "t", cfg);
      expect(t.removed).toEqual([]);
      expect(r.warnings.join(" ")).toMatch(/nothing was removed/);
    } finally { t.restore(); }
  });
});
