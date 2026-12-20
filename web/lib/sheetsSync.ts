// Live sync: the two Google Sheets (read only) -> the `loans` and `loan_scores` tables.
// A TypeScript port of src/call_pipeline/loansheet.py and scoresheet.py, so the website server can run it on a timer.
// It only ever READS the sheets. It never deletes a loan, and never writes the decision columns.

import { createSign } from "node:crypto";

export const MIN_GROUP = 0; // 0 = no limit: every row with a Fund ID is taken (set SYNC_MIN_GROUP to limit it)
const CALL_STATUS_COLUMNS = ["Call Status 1", "Call Status 2", "Call Status 3", "Call Status 4"];

export interface LoanRow {
  fund_id: string; group_id: number | null; farmer_id: string | null; farmer_name: string | null; phone: string | null;
  portfolio: string | null; fund_status: string | null; approval_status: string | null;
  requested_amount: number | null; approved_amount: number | null; repayment_history: string | null;
  mf_name: string | null; district: string | null; upazila: string | null; call_status: string[]; connected: boolean;
  cex_note: string | null; call_date: string | null; agent: string | null; group_created: string | null; sheet_row: number;
}

export type Cell = string | number | boolean | null | undefined;
type Row = Record<string, Cell>;

// ------------------------------------------------------------------ small parsers
const text = (v: Cell): string | null => {
  const s = String(v ?? "").replace(/\s+/g, " ").trim();
  return s || null;
};

export function parseAmount(v: Cell): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? Math.trunc(v) : null;
  const digits = String(v ?? "").replace(/[^\d.]/g, "");
  if (!digits) return null;
  const n = Number(digits);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

/** Last 10 digits: 1910402878, 01910402878 and 8801910402878 all become 1910402878. */
export function parsePhone(v: Cell): string | null {
  const d = String(v ?? "").replace(/\D/g, "");
  return d.length >= 10 ? d.slice(-10) : d || null;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const iso = (y: number, m: number, d: number): string | null => {
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return dt.toISOString().slice(0, 10);
};

/** '11/09/26', '12/6/2026' (month first), 'Dec 6, 2026' and '2026-12-06' -> ISO date; anything else -> null. */
export function parseDate(v: Cell): string | null {
  const s = String(v ?? "").trim();
  let m = /^(\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2})$/.exec(s);
  if (m) {
    const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
    return iso(y, Number(m[1]), Number(m[2]));
  }
  m = /^([A-Za-z]{3,9})\.? (\d{1,2}), (\d{4})$/.exec(s);
  if (m) {
    const mi = MONTHS.indexOf(m[1].slice(0, 3).toLowerCase());
    return mi < 0 ? null : iso(Number(m[3]), mi + 1, Number(m[2]));
  }
  m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  return m ? iso(Number(m[1]), Number(m[2]), Number(m[3])) : null;
}

export function parseGroup(v: Cell): number | null {
  const m = /\d+/.exec(String(v ?? ""));
  return m ? Number(m[0]) : null;
}

export function rowToLoan(row: Row, sheetRow: number): LoanRow | null {
  const fund_id = text(row["Fund ID"]);
  if (!fund_id) return null;
  const statuses = CALL_STATUS_COLUMNS.map((c) => text(row[c])).filter((s): s is string => !!s);
  const note = String(row["Note"] ?? "").trim();
  return {
    fund_id: fund_id.replace(/\.0$/, ""),
    group_id: parseGroup(row["Group ID"]),
    farmer_id: text(row["Farmer ID"]),
    farmer_name: text(row["Farmer Name"]),
    phone: parsePhone(row["Phone"]),
    portfolio: text(row["Protfolio"]) ?? text(row["Portfolio"]),
    fund_status: text(row["Fund Status"]),
    approval_status: text(row["Fund Approval Status"]),
    requested_amount: parseAmount(row["Requested Amount"]),
    approved_amount: parseAmount(row["Approved Amount"]),
    repayment_history: text(row["Repayment History"]),
    mf_name: text(row["MF Name"]),
    district: text(row["District"]),
    upazila: text(row["Upzila"]) ?? text(row["Upazila"]),
    call_status: statuses,
    connected: statuses.some((s) => s.toLowerCase() === "connected"),
    cex_note: note || null,
    call_date: parseDate(row["Date"]),
    agent: text(row["Name"]),
    group_created: parseDate(row["Group Creation Date"]),
    sheet_row: sheetRow,
  };
}

/** Header row + data rows (as the Sheets API gives them) -> loans from MIN_GROUP up, plus plain-words warnings. */
export function readLoans(values: Cell[][], minGroup = MIN_GROUP, keep: Set<string> = new Set()): { loans: LoanRow[]; warnings: string[] } {
  const warnings: string[] = [];
  if (!values.length || !values[0].some((h) => String(h).trim() === "Fund ID")) {
    throw new Error("The loans sheet has no 'Fund ID' column in its first row: has its layout changed?");
  }
  const header = values[0].map((h) => String(h ?? "").replace(/\s+/g, " ").trim());
  const loans = new Map<string, LoanRow>();
  for (let i = 1; i < values.length; i++) {
    const row: Row = {};
    header.forEach((h, c) => { if (h) row[h] = values[i][c]; });
    const loan = rowToLoan(row, i); // i = the row's position below the header, like the CSV import
    if (!loan) continue;
    // a loan already on the website keeps updating even if its group is corrected to below minGroup
    if (minGroup > 0 && !keep.has(loan.fund_id) && (loan.group_id == null || loan.group_id < minGroup)) continue;
    if (loans.has(loan.fund_id)) warnings.push(`Loan ${loan.fund_id} appears twice in the sheet (rows ${loans.get(loan.fund_id)!.sheet_row} and ${i}); the later row is used`);
    if (!loan.phone || loan.phone.length !== 10) warnings.push(`Loan ${loan.fund_id}: phone "${String(row["Phone"] ?? "")}" is not 10 digits, so no recording can be matched`);
    loans.set(loan.fund_id, loan);
  }
  return { loans: [...loans.values()], warnings };
}

// ------------------------------------------------------------------ credit scores
export const SCORE_COLUMNS = new Set([
  "Tier", "Personal", "Family", "Assets", "Finance", "Loan_History", "Network", "Social_Factors", "Total_Generic_Score",
  "Variety", "Experience", "Infrastructure", "Other_Farming_Activity", "Advisory", "Storage", "Land", "Agri_Machinery",
  "Upazila_Score", "AEZ_Score", "Profitability", "Repayment_Capacity", "Input_Cost", "Fertilizer", "Market_Access",
  "Disease_Risk", "Total_crop_Farming_Score", "Total_Score", "Prev_Loan_Count", "Prev_Total_Disbursed", "Loan_Gap_Days",
  "Prev_Loan_Track_Score", "Existing_Score_Weight", "Final_Score",
]);
const ALIASES: Record<string, string> = {
  "Total Score": "Total_Score", Agri_Machinary: "Agri_Machinery", Profitibility: "Profitability",
  "Other Farming Activity": "Other_Farming_Activity", Other_Farming: "Other_Farming_Activity",
};
const FARMING_TOTAL = /^Total_\w+_Farming_Score$/i;
const ID_COLUMN = "Loan_Request_ID";

const cleanHeader = (h: Cell) => { const s = String(h ?? "").replace(/\s+/g, " ").trim(); return ALIASES[s] ?? s; };

export function cleanValue(v: Cell): string | number | boolean | null {
  if (v == null) return null;
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return !Number.isFinite(v) ? null : Number.isInteger(v) ? v : Math.round(v * 1e4) / 1e4;
  const s = String(v).trim();
  return s || null;
}

export interface ScoreRow { fund_id: string; source_sheet: string; scores: Record<string, string | number | boolean> }

/** One `<Portfolio>_scores` tab (title row, then a header row with Loan_Request_ID, then one row per loan). */
export function readScoreTab(tab: string, values: Cell[][]): { rows: ScoreRow[]; note?: string } {
  let at = -1;
  let header: string[] = [];
  for (let i = 0; i < Math.min(4, values.length); i++) {
    const cand = values[i].map(cleanHeader);
    if (cand.includes(ID_COLUMN)) { at = i; header = cand; break; }
  }
  if (at < 0) return { rows: [], note: values.length ? `tab ${tab}: no ${ID_COLUMN} column found, skipped` : undefined };
  const idAt = header.indexOf(ID_COLUMN);
  const wanted = header.map((h, i) => [h, i] as const).filter(([h]) => SCORE_COLUMNS.has(h) || FARMING_TOTAL.test(h));
  const rows: ScoreRow[] = [];
  for (const r of values.slice(at + 1)) {
    const fid = String(r[idAt] ?? "").trim().replace(/\.0$/, "");
    if (!fid) continue;
    const scores: ScoreRow["scores"] = {};
    for (const [h, i] of wanted) { const v = cleanValue(r[i]); if (v != null) scores[h] = v; }
    rows.push({ fund_id: fid, source_sheet: tab, scores });
  }
  return { rows };
}

// ------------------------------------------------------------------ Google Sheets (read only)
export interface ServiceAccount { client_email: string; private_key: string }

/** The key can be pasted as the JSON itself or as base64 of it (either survives an environment variable). */
export function parseServiceAccount(raw: string | undefined): ServiceAccount {
  if (!raw) throw new Error("GOOGLE_SERVICE_ACCOUNT_JSON is not set");
  const t = raw.trim();
  const json = t.startsWith("{") ? t : Buffer.from(t, "base64").toString("utf8");
  const o = JSON.parse(json);
  if (!o.client_email || !o.private_key) throw new Error("The Google key has no client_email / private_key");
  return { client_email: o.client_email, private_key: o.private_key };
}

const b64u = (b: Buffer | string) => Buffer.from(b).toString("base64url");

export async function googleToken(sa: ServiceAccount, write = false): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const head = b64u(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = b64u(JSON.stringify({
    iss: sa.client_email, scope: write ? "https://www.googleapis.com/auth/spreadsheets" : "https://www.googleapis.com/auth/spreadsheets.readonly",
    aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3300,
  }));
  const sig = createSign("RSA-SHA256").update(`${head}.${claims}`).sign(sa.private_key);
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${head}.${claims}.${b64u(sig)}` }),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j.access_token) throw new Error(`Google sign-in failed: ${j.error_description ?? j.error ?? res.status}`);
  return j.access_token as string;
}

async function gget(token: string, url: string): Promise<any> {
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, cache: "no-store" });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) {
    const why = j?.error?.message ?? res.status;
    throw new Error(res.status === 403 || res.status === 404
      ? `Google cannot open this sheet (${why}). Is it shared with the robot login as Viewer?` : `Google Sheets error: ${why}`);
  }
  return j;
}

export async function sheetTabs(token: string, id: string): Promise<string[]> {
  const j = await gget(token, `https://sheets.googleapis.com/v4/spreadsheets/${id}?fields=sheets.properties.title`);
  return (j.sheets ?? []).map((s: any) => s.properties.title as string);
}

/** Whole tabs, in one request. `formatted` gives the text as shown (dates, ৳ amounts); otherwise real numbers. */
export async function readTabs(token: string, id: string, tabs: string[], formatted: boolean): Promise<Record<string, Cell[][]>> {
  if (!tabs.length) return {};
  const q = tabs.map((t) => `ranges=${encodeURIComponent(`'${t.replace(/'/g, "''")}'`)}`).join("&");
  const j = await gget(token, `https://sheets.googleapis.com/v4/spreadsheets/${id}/values:batchGet?${q}&valueRenderOption=${formatted ? "FORMATTED_VALUE" : "UNFORMATTED_VALUE"}`);
  const out: Record<string, Cell[][]> = {};
  (j.valueRanges ?? []).forEach((vr: any, i: number) => { out[tabs[i]] = vr.values ?? []; });
  return out;
}

// ------------------------------------------------------------------ the sync
export interface Db {
  select(table: string, columns: string): Promise<Record<string, any>[]>;
  upsert(table: string, rows: Record<string, any>[]): Promise<void>;
  remove(table: string, column: string, ids: string[]): Promise<void>;
}

export interface SyncReport {
  ok: boolean; message: string; loans_in_sheet: number; loans_new: number; loans_changed: number; loans_unchanged: number;
  loans_missing_from_sheet: number; loans_removed: number; scores_found: number; scores_changed: number; loans_without_score: number; warnings: string[];
}

// compares values ignoring the order of keys (the database hands jsonb back in its own order)
const canon = (v: unknown): unknown => Array.isArray(v) ? v.map(canon)
  : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon((v as Record<string, unknown>)[k])])) : v ?? null;
const same = (a: unknown, b: unknown) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
const chunks = <T,>(a: T[], n: number) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));

export interface SyncConfig { kycSheetId: string; scoresSheetId: string; kycTab: string; minGroup: number }

export async function syncSheets(db: Db, token: string, cfg: SyncConfig, dryRun = false): Promise<SyncReport> {
  const warnings: string[] = [];

  const kyc = (await readTabs(token, cfg.kycSheetId, [cfg.kycTab], true))[cfg.kycTab] ?? [];
  const existing = new Map((await db.select("loans", "*")).map((r) => [r.fund_id as string, r]));
  const { loans, warnings: lw } = readLoans(kyc, cfg.minGroup, new Set(existing.keys()));
  warnings.push(...lw);

  // changed rows are updated, new rows added; the decision columns are not in the payload, so they stay as they are
  const keys = Object.keys(loans[0] ?? {}) as (keyof LoanRow)[];
  const toWrite: LoanRow[] = [];
  let isNew = 0, changed = 0;
  for (const l of loans) {
    const old = existing.get(l.fund_id);
    if (!old) { isNew++; toWrite.push(l); continue; }
    if (keys.some((k) => k !== "sheet_row" && !same(old[k], l[k])) || old.sheet_row !== l.sheet_row) { changed++; toWrite.push(l); }
  }
  const inSheet = new Set(loans.map((l) => l.fund_id));
  // a loan that left the sheet is removed from the website too, unless someone already made a decision on it
  // (then it stays and is only counted). Nothing is removed if the sheet looks emptied or broken.
  const gone = [...existing.values()].filter((r) => !inSheet.has(r.fund_id));
  const sheetLooksHealthy = loans.length > 0 && loans.length >= existing.size * 0.5;
  const toRemove = sheetLooksHealthy ? gone.filter((r) => (r.decision ?? "pending") === "pending").map((r) => r.fund_id as string) : [];
  const missing = gone.length - toRemove.length;
  if (!sheetLooksHealthy && gone.length) warnings.push(`${gone.length} loans are not in the sheet, but it looks emptied or damaged (${loans.length} rows), so nothing was removed`);
  if (!dryRun) {
    for (const c of chunks(toWrite, 200)) await db.upsert("loans", c);
    for (const c of chunks(toRemove, 100)) await db.remove("loans", "fund_id", c); // its score goes with it
  }

  // scores: every `_scores` tab, matched to loans by Loan_Request_ID = Fund ID
  const tabs = (await sheetTabs(token, cfg.scoresSheetId)).filter((t) => t.toLowerCase().endsWith("_scores"));
  const data = await readTabs(token, cfg.scoresSheetId, tabs, false);
  const removing = new Set(toRemove);
  const known = new Set([...[...existing.keys()].filter((k) => !removing.has(k)), ...loans.map((l) => l.fund_id)]);
  const found = new Map<string, ScoreRow>();
  for (const tab of tabs) {
    const { rows, note } = readScoreTab(tab, data[tab] ?? []);
    if (note) warnings.push(note);
    for (const r of rows) {
      if (!known.has(r.fund_id)) continue;
      if (found.has(r.fund_id)) warnings.push(`Loan ${r.fund_id} is in ${found.get(r.fund_id)!.source_sheet} and ${tab}; the later one is used`);
      found.set(r.fund_id, r);
    }
  }
  const oldScores = new Map((await db.select("loan_scores", "fund_id,source_sheet,scores")).map((r) => [r.fund_id as string, r]));
  const scoreWrite = [...found.values()].filter((r) => {
    const o = oldScores.get(r.fund_id);
    return !o || o.source_sheet !== r.source_sheet || !same(o.scores, r.scores);
  });
  if (!dryRun) {
    // a score needs its loan to exist first (foreign key): the loans were written above
    for (const c of chunks(scoreWrite, 100)) await db.upsert("loan_scores", c);
  }

  const without = loans.filter((l) => !found.has(l.fund_id) && !oldScores.has(l.fund_id)).length;
  return {
    ok: true, loans_in_sheet: loans.length, loans_new: isNew, loans_changed: changed, loans_unchanged: loans.length - isNew - changed,
    loans_missing_from_sheet: missing, loans_removed: toRemove.length, scores_found: found.size, scores_changed: scoreWrite.length, loans_without_score: without,
    warnings: warnings.slice(0, 50),
    message: `${loans.length} loans in the sheet: ${isNew} new, ${changed} changed, ${toRemove.length} removed. ${scoreWrite.length} score rows updated.` + (dryRun ? " (dry run, nothing written)" : ""),
  };
}
