// The Loans tab: loan requests from the group KYC sheet, matched to uploaded recordings by phone number.
// The table is created by supabase/migrations/007_loans.sql and filled by `python -m call_pipeline import-loans`.

import type { Call } from "./types";

export type Decision = "pending" | "approved" | "rejected" | "verification";
export const DECISIONS: Decision[] = ["pending", "approved", "rejected", "verification"];
export const DECISION_LABEL: Record<Decision, string> = {
  pending: "Pending", approved: "Approved", rejected: "Rejected", verification: "Needs verification",
};

export interface Loan {
  fund_id: string;
  group_id: number | null;
  farmer_id: string | null;
  farmer_name: string | null;
  phone: string | null; // last 10 digits
  portfolio: string | null;
  fund_status: string | null;
  approval_status: string | null;
  requested_amount: number | null;
  approved_amount: number | null;
  repayment_history: string | null;
  mf_name: string | null;
  district: string | null;
  upazila: string | null;
  call_status: string[];
  connected: boolean;
  cex_note: string | null;
  call_date: string | null;
  agent: string | null;
  group_created: string | null;
  sheet_row: number | null;
  decision: Decision;
  decision_at: string | null;
  decision_by: string | null;
}

export type RecordingState = "not_uploaded" | "uploaded" | "evaluated";
export const RECORDING_LABEL: Record<RecordingState, string> = {
  not_uploaded: "Not uploaded yet", uploaded: "Uploaded, not evaluated", evaluated: "Uploaded and evaluated",
};

export type CallLite = Pick<Call, "id" | "phone" | "status" | "created_at" | "finished_at">;

/** Last 10 digits of a phone number: calls store 8801745139322, the sheet 1745139322. */
export function last10(phone: string | null | undefined): string {
  const d = (phone ?? "").replace(/\D/g, "");
  return d.length > 10 ? d.slice(-10) : d;
}

/** Calls grouped by the last 10 digits of their phone, newest first. */
export function indexCalls<T extends Pick<Call, "phone" | "created_at">>(calls: T[]): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const c of calls) {
    const k = last10(c.phone);
    if (!k) continue;
    const list = m.get(k) ?? [];
    list.push(c);
    m.set(k, list);
  }
  for (const list of m.values()) list.sort((a, b) => b.created_at.localeCompare(a.created_at));
  return m;
}

export interface Recording {
  state: RecordingState;
  call: CallLite | null; // the evaluated call when evaluated (the latest one), else the newest upload
  detail: string; // one short line for the card
}

export function recordingFor(loan: Pick<Loan, "phone">, index: Map<string, CallLite[]>): Recording {
  const calls = index.get(last10(loan.phone)) ?? [];
  if (calls.length === 0) return { state: "not_uploaded", call: null, detail: "" };
  const done = calls.find((c) => c.status === "done");
  if (done) return { state: "evaluated", call: done, detail: calls.length > 1 ? `${calls.length} recordings, latest evaluated one shown` : "" };
  const c = calls[0];
  const detail = c.status === "queued" ? "waiting to be evaluated" : c.status === "processing" ? "being evaluated now"
    : c.status === "failed" ? "last evaluation failed" : "";
  return { state: "uploaded", call: c, detail };
}

/** Plain-words list of what is still missing for a loan, shown on its card. */
export function needsFor(loan: Pick<Loan, "phone">, rec: Recording, hasScore: boolean): string[] {
  const out: string[] = [];
  if (!loan.phone || loan.phone.length !== 10) out.push("Phone number missing or wrong in the sheet");
  if (rec.state === "not_uploaded") out.push("No recording yet: upload it");
  else if (rec.state === "uploaded") out.push(rec.detail ? `Recording uploaded, ${rec.detail}` : "Recording uploaded: evaluate it");
  if (!hasScore) out.push("No iCore Score for this loan ID yet");
  return out;
}

export type SortKey = "sheet" | "fund" | "group" | "phone";
export const SORT_LABEL: Record<SortKey, string> = { sheet: "Sheet order", fund: "Loan ID", group: "Group", phone: "Phone" };

const num = (a: string | null) => (a && /^\d+$/.test(a) ? Number(a) : Number.MAX_SAFE_INTEGER);

export function sortLoans(loans: Loan[], key: SortKey, desc = false): Loan[] {
  const cmp: Record<SortKey, (a: Loan, b: Loan) => number> = {
    sheet: (a, b) => (a.sheet_row ?? 0) - (b.sheet_row ?? 0),
    fund: (a, b) => num(a.fund_id) - num(b.fund_id) || a.fund_id.localeCompare(b.fund_id),
    group: (a, b) => (a.group_id ?? 0) - (b.group_id ?? 0) || (a.sheet_row ?? 0) - (b.sheet_row ?? 0),
    phone: (a, b) => (a.phone ?? "").localeCompare(b.phone ?? ""),
  };
  const out = [...loans].sort(cmp[key]);
  return desc ? out.reverse() : out;
}

export type SearchField = "all" | "name" | "phone" | "loan" | "group" | "mf" | "farmer" | "portfolio";
export const SEARCH_LABEL: Record<SearchField, string> = {
  all: "Everything", name: "Farmer name", phone: "Phone", loan: "Loan ID", group: "Group", mf: "MF name", farmer: "Farmer ID", portfolio: "Portfolio",
};

function searchValues(l: Loan, field: SearchField): (string | null)[] {
  const g = l.group_id != null ? String(l.group_id) : "";
  switch (field) {
    case "name": return [l.farmer_name];
    case "phone": return [l.phone, l.phone ? `0${l.phone}` : null];
    case "loan": return [l.fund_id];
    case "group": return [g];
    case "mf": return [l.mf_name];
    case "farmer": return [l.farmer_id];
    case "portfolio": return [l.portfolio];
    default: return [l.farmer_name, l.phone, l.fund_id, g, l.farmer_id, l.mf_name, l.portfolio];
  }
}

/** Text search, in one field (name, phone, loan id, group, MF, ...) or in all of them. */
export function matchesSearch(l: Loan, q: string, field: SearchField = "all"): boolean {
  const s = q.trim().toLowerCase();
  if (!s) return true;
  return searchValues(l, field).some((v) => (v ?? "").toLowerCase().includes(s));
}

export function taka(n: number | null | undefined): string {
  return n == null ? "—" : `৳ ${n.toLocaleString("en-US")}`;
}

// ------------------------------------------------------------------ export of the decisions
export const EXPORT_FIELDS = ["farmer_id", "loan_id", "group_number", "phone", "mf_name", "decision"] as const;
export type ExportRow = Record<(typeof EXPORT_FIELDS)[number], string | number | null>;

export function exportRows(loans: Loan[]): ExportRow[] {
  return loans.map((l) => ({
    farmer_id: l.farmer_id, loan_id: l.fund_id, group_number: l.group_id, phone: l.phone, mf_name: l.mf_name,
    decision: l.decision,
  }));
}

export function exportJson(loans: Loan[]): string {
  return JSON.stringify(exportRows(loans), null, 2);
}

function csvCell(v: string | number | null): string {
  const s = v == null ? "" : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// ------------------------------------------------------------------ filters that survive a visit to a loan
export interface LoanFilters {
  search: string; field: SearchField; sort: SortKey; desc: boolean;
  rec: RecordingState | "all"; dec: Decision | "all"; groups: number[]; format: "csv" | "json";
}
export const DEFAULT_FILTERS: LoanFilters = { search: "", field: "all", sort: "sheet", desc: false, rec: "all", dec: "all", groups: [], format: "csv" };
export const FILTERS_KEY = "loans-filters";

/** Saved filters, checked field by field: anything unknown or damaged falls back to the default. */
export function parseFilters(raw: string | null): LoanFilters {
  const f: LoanFilters = { ...DEFAULT_FILTERS };
  if (!raw) return f;
  let o: Record<string, unknown>;
  try { o = JSON.parse(raw); } catch { return f; }
  if (!o || typeof o !== "object") return f;
  if (typeof o.search === "string") f.search = o.search;
  if (typeof o.field === "string" && o.field in SEARCH_LABEL) f.field = o.field as SearchField;
  if (typeof o.sort === "string" && o.sort in SORT_LABEL) f.sort = o.sort as SortKey;
  if (typeof o.desc === "boolean") f.desc = o.desc;
  if (o.rec === "all" || (typeof o.rec === "string" && o.rec in RECORDING_LABEL)) f.rec = o.rec as LoanFilters["rec"];
  if (o.dec === "all" || (typeof o.dec === "string" && (DECISIONS as string[]).includes(o.dec))) f.dec = o.dec as LoanFilters["dec"];
  if (Array.isArray(o.groups)) f.groups = o.groups.filter((g): g is number => typeof g === "number");
  if (o.format === "csv" || o.format === "json") f.format = o.format;
  return f;
}

/** True when anything is filtered (sorting and the export format are not filters). */
export function isFiltered(f: LoanFilters): boolean {
  return !!f.search.trim() || f.rec !== "all" || f.dec !== "all" || f.groups.length > 0;
}

/** A BOM makes Bangla names readable in Excel. */
export function exportCsv(loans: Loan[]): string {
  const rows = exportRows(loans);
  const lines = [EXPORT_FIELDS.join(",")];
  for (const r of rows) lines.push(EXPORT_FIELDS.map((f) => csvCell(r[f])).join(","));
  return "﻿" + lines.join("\r\n") + "\r\n";
}
