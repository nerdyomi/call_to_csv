import { describe, expect, it } from "vitest";
import { desiredRows, rebuildDecisionSheet, sheetWord, updateDecisionCell } from "../lib/decisionSheet";

const loans = [
  { fund_id: "3", portfolio: "Goat", decision: "rejected", sheet_row: 3 },
  { fund_id: "1", portfolio: "Paddy", decision: "pending", sheet_row: 1 },
  { fund_id: "2", portfolio: null, decision: "approved", sheet_row: 2 },
  { fund_id: "4", portfolio: "Fish", decision: "verification", sheet_row: 4 },
];

describe("decision sheet", () => {
  it("uses the words pass / reject / verification / pending", () => {
    expect(["approved", "rejected", "verification", "pending", null].map(sheetWord)).toEqual(["pass", "reject", "verification", "pending", "pending"]);
  });
  it("rows follow the KYC sheet order, header first", () => {
    expect(desiredRows(loans)).toEqual([["loan id", "portfolio name", "decision"], ["1", "Paddy", "pending"], ["2", "", "pass"], ["3", "Goat", "reject"], ["4", "Fish", "verification"]]);
  });

  function fake(sheet: string[][]) {
    const calls: { method: string; url: string; body?: any }[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (url: string, init: any) => {
      const u = decodeURIComponent(String(url));
      calls.push({ method: init.method, url: u, body: init.body ? JSON.parse(init.body) : undefined });
      return new Response(JSON.stringify(init.method === "GET" ? { values: u.includes("!A:A") ? sheet.map((r) => [r[0]]) : sheet } : {}), { status: 200 });
    }) as typeof fetch;
    return { calls, restore: () => { globalThis.fetch = real; } };
  }

  it("writes the whole sheet and clears leftover rows below", async () => {
    const f = fake([["x", "y", "z"], ["9", "gone", "pending"], ["8", "gone", "pending"], ["7", "gone", "pending"], ["6", "gone", "pending"], ["5", "gone", "pending"], ["0", "gone", "pending"]]);
    try {
      expect(await rebuildDecisionSheet("t", "S", "Sheet1", loans)).toEqual({ written: true, rows: 4 });
      const write = f.calls.find((c) => c.url.includes("batchUpdate"))!;
      expect(write.body.data[0].range).toBe("'Sheet1'!A1:C5");
      expect(f.calls.some((c) => c.url.includes(":clear") && c.url.includes("A6:C7"))).toBe(true);
    } finally { f.restore(); }
  });
  it("writes nothing when the sheet already matches", async () => {
    const f = fake(desiredRows(loans));
    try {
      expect(await rebuildDecisionSheet("t", "S", "Sheet1", loans)).toEqual({ written: false, rows: 4 });
      expect(f.calls.every((c) => c.method === "GET")).toBe(true);
    } finally { f.restore(); }
  });
  it("a click changes only that loan's decision cell", async () => {
    const f = fake([["loan id"], ["1"], ["2"], ["3"], ["4"]]);
    try {
      expect(await updateDecisionCell("t", "S", "Sheet1", loans, "3")).toEqual({ how: "cell" });
      const put = f.calls.find((c) => c.method === "PUT")!;
      expect(put.url).toContain("'Sheet1'!C4");
      expect(put.body).toEqual({ values: [["reject"]] });
    } finally { f.restore(); }
  });
  it("a loan not in the sheet yet triggers a full rebuild", async () => {
    const f = fake([["loan id"], ["1"]]);
    try {
      expect(await updateDecisionCell("t", "S", "Sheet1", loans, "4")).toEqual({ how: "rebuilt" });
    } finally { f.restore(); }
  });
});
