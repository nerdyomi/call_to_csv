// The "loan decisions" Google Sheet: loan id | portfolio name | decision, kept in step with the website (one way: website -> sheet).
// Only this one sheet is ever written. The two source sheets are read only (the robot is a Viewer there).

import type { Db } from "./sheetsSync";

export const DECISION_HEADER = ["loan id", "portfolio name", "decision"];

/** What the website calls a decision -> the word written in the sheet. */
export function sheetWord(decision: string | null | undefined): string {
  switch (decision) {
    case "approved": return "pass";
    case "rejected": return "reject";
    case "verification": return "verification";
    default: return "pending";
  }
}

export interface DecisionLoan { fund_id: string; portfolio: string | null; decision: string | null; sheet_row: number | null }

/** The sheet's rows (header first), in the KYC sheet's order. */
export function desiredRows(loans: DecisionLoan[]): string[][] {
  const sorted = [...loans].sort((a, b) => (a.sheet_row ?? 0) - (b.sheet_row ?? 0));
  return [DECISION_HEADER, ...sorted.map((l) => [l.fund_id, l.portfolio ?? "", sheetWord(l.decision)])];
}

const base = (id: string) => `https://sheets.googleapis.com/v4/spreadsheets/${id}`;
const q = (tab: string) => `'${tab.replace(/'/g, "''")}'`;

async function call(token: string, method: string, url: string, body?: unknown): Promise<any> {
  const res = await fetch(url, {
    method, cache: "no-store", body: body ? JSON.stringify(body) : undefined,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) {
    const why = j?.error?.message ?? res.status;
    throw new Error(res.status === 403 || res.status === 404
      ? `Cannot write to the loan decisions sheet (${why}). Is it shared with the robot login as Editor?` : `Google Sheets error: ${why}`);
  }
  return j;
}

const asText = (rows: unknown[][]) => rows.map((r) => [0, 1, 2].map((i) => String(r[i] ?? "").trim()));

/** Make the sheet match the website exactly: writes only when something differs, and clears leftover rows below. */
export async function rebuildDecisionSheet(token: string, sheetId: string, tab: string, loans: DecisionLoan[]): Promise<{ written: boolean; rows: number }> {
  const want = desiredRows(loans);
  const cur = await call(token, "GET", `${base(sheetId)}/values/${encodeURIComponent(q(tab))}!A:C?valueRenderOption=FORMATTED_VALUE`);
  const have = asText((cur.values ?? []) as unknown[][]);
  while (have.length && have[have.length - 1].every((c) => c === "")) have.pop();
  if (JSON.stringify(have) === JSON.stringify(want)) return { written: false, rows: want.length - 1 };
  await call(token, "POST", `${base(sheetId)}/values:batchUpdate`, {
    valueInputOption: "USER_ENTERED", data: [{ range: `${q(tab)}!A1:C${want.length}`, values: want }],
  });
  if (have.length > want.length) {
    await call(token, "POST", `${base(sheetId)}/values/${encodeURIComponent(`${q(tab)}!A${want.length + 1}:C${have.length}`)}:clear`, {});
  }
  return { written: true, rows: want.length - 1 };
}

/** One click on the website: change that loan's decision cell. If the loan is not in the sheet yet, rebuild everything. */
export async function updateDecisionCell(token: string, sheetId: string, tab: string, loans: DecisionLoan[], fundId: string): Promise<{ how: "cell" | "rebuilt" }> {
  const loan = loans.find((l) => l.fund_id === fundId);
  if (!loan) { await rebuildDecisionSheet(token, sheetId, tab, loans); return { how: "rebuilt" }; }
  const col = await call(token, "GET", `${base(sheetId)}/values/${encodeURIComponent(`${q(tab)}!A:A`)}?valueRenderOption=FORMATTED_VALUE`);
  const ids = ((col.values ?? []) as unknown[][]).map((r) => String(r[0] ?? "").trim());
  const at = ids.indexOf(fundId);
  if (at < 1) { await rebuildDecisionSheet(token, sheetId, tab, loans); return { how: "rebuilt" }; }
  await call(token, "PUT", `${base(sheetId)}/values/${encodeURIComponent(`${q(tab)}!C${at + 1}`)}?valueInputOption=RAW`, { values: [[sheetWord(loan.decision)]] });
  return { how: "cell" };
}

export async function loansForSheet(db: Db): Promise<DecisionLoan[]> {
  return (await db.select("loans", "fund_id,portfolio,decision,sheet_row")) as unknown as DecisionLoan[];
}
