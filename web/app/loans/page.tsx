"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import { btn } from "@/components/ui";
import { DecisionChip, RecordingChip } from "@/components/loans/chips";
import {
  DECISION_LABEL, DECISIONS, exportCsv, exportJson, indexCalls, matchesSearch, RECORDING_LABEL, recordingFor, sortLoans, SORT_LABEL, taka,
  type CallLite, type Decision, type Loan, type RecordingState, type SortKey,
} from "@/lib/loans";
import { supabaseBrowser } from "@/lib/supabase/client";

function download(name: string, text: string, type: string) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

export default function LoansPage() {
  const sb = useMemo(() => supabaseBrowser(), []);
  const [loans, setLoans] = useState<Loan[]>([]);
  const [calls, setCalls] = useState<CallLite[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [sort, setSort] = useState<SortKey>("sheet");
  const [desc, setDesc] = useState(false);
  const [search, setSearch] = useState("");
  const [rec, setRec] = useState<RecordingState | "all">("all");
  const [dec, setDec] = useState<Decision | "all">("all");
  const [group, setGroup] = useState<string>("all");

  const load = useCallback(async () => {
    const [l, c] = await Promise.all([
      sb.from("loans").select("*").order("sheet_row", { ascending: true }).limit(5000),
      sb.from("calls").select("id,phone,status,created_at,finished_at").order("created_at", { ascending: false }).limit(5000),
    ]);
    if (l.error) {
      setError(/does not exist|schema cache|relation/i.test(l.error.message)
        ? "The loans table does not exist yet. Run supabase/migrations/007_loans.sql in Supabase, then python -m call_pipeline import-loans."
        : l.error.message);
    } else {
      setError(null);
      setLoans((l.data ?? []) as Loan[]);
    }
    if (!c.error) setCalls((c.data ?? []) as CallLite[]);
    setLoading(false);
  }, [sb]);

  useEffect(() => {
    load();
    const t = setInterval(load, 15000); // recordings uploaded or evaluated meanwhile show up on their own
    return () => clearInterval(t);
  }, [load]);

  const index = useMemo(() => indexCalls(calls), [calls]);
  const withRec = useMemo(() => loans.map((l) => ({ loan: l, rec: recordingFor(l, index) })), [loans, index]);
  const groups = useMemo(() => [...new Set(loans.map((l) => l.group_id).filter((g): g is number => g != null))].sort((a, b) => a - b), [loans]);

  const shown = useMemo(() => {
    const recOf = new Map(withRec.map((x) => [x.loan.fund_id, x.rec]));
    const base = sortLoans(loans, sort, desc).filter((l) =>
      matchesSearch(l, search) && (dec === "all" || l.decision === dec) && (group === "all" || String(l.group_id) === group)
      && (rec === "all" || recOf.get(l.fund_id)?.state === rec));
    return base.map((l) => ({ loan: l, rec: recOf.get(l.fund_id)! }));
  }, [loans, withRec, sort, desc, search, dec, rec, group]);

  const count = (f: (x: (typeof withRec)[number]) => boolean) => withRec.filter(f).length;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Loans</h1>
          <p className="text-sm text-slate-500">
            {loans.length} loan requests · {count((x) => x.loan.decision === "pending")} pending · {count((x) => x.rec.state === "not_uploaded")} recordings not uploaded yet
          </p>
        </div>
        <div className="flex gap-2">
          <button className={btn.secondary} disabled={!loans.length} onClick={() => download("loan-decisions.csv", exportCsv(sortLoans(loans, "group")), "text/csv;charset=utf-8")}>Decision export (CSV)</button>
          <button className={btn.primary} disabled={!loans.length} onClick={() => download("loan-decisions.json", exportJson(sortLoans(loans, "group")), "application/json")}>Decision export (JSON)</button>
        </div>
      </div>

      {error && <div className="rounded-xl bg-amber-50 px-4 py-3 text-sm text-amber-900">{error}</div>}

      <div className="flex flex-wrap items-center gap-2 rounded-2xl border border-slate-200 bg-white p-3">
        <input
          value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search name, phone, loan ID, group, MF…"
          className="min-w-[14rem] flex-1 rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-emerald-500"
        />
        <label className="flex items-center gap-1.5 text-sm text-slate-600">
          Sort by
          <select value={sort} onChange={(e) => setSort(e.target.value as SortKey)} className="rounded-lg border border-slate-300 px-2 py-2 text-sm">
            {(Object.keys(SORT_LABEL) as SortKey[]).map((k) => <option key={k} value={k}>{SORT_LABEL[k]}</option>)}
          </select>
        </label>
        <button className={btn.secondary} onClick={() => setDesc((d) => !d)} title="Reverse the order">{desc ? "↓ Descending" : "↑ Ascending"}</button>
        <select value={group} onChange={(e) => setGroup(e.target.value)} className="rounded-lg border border-slate-300 px-2 py-2 text-sm" aria-label="Group">
          <option value="all">All groups</option>
          {groups.map((g) => <option key={g} value={g}>Group {g}</option>)}
        </select>
        <select value={dec} onChange={(e) => setDec(e.target.value as Decision | "all")} className="rounded-lg border border-slate-300 px-2 py-2 text-sm" aria-label="Decision">
          <option value="all">Any decision</option>
          {DECISIONS.map((d) => <option key={d} value={d}>{DECISION_LABEL[d]} ({count((x) => x.loan.decision === d)})</option>)}
        </select>
        <select value={rec} onChange={(e) => setRec(e.target.value as RecordingState | "all")} className="rounded-lg border border-slate-300 px-2 py-2 text-sm" aria-label="Recording">
          <option value="all">Any recording status</option>
          {(Object.keys(RECORDING_LABEL) as RecordingState[]).map((k) => <option key={k} value={k}>{RECORDING_LABEL[k]} ({count((x) => x.rec.state === k)})</option>)}
        </select>
      </div>

      {loading ? (
        <p className="py-16 text-center text-slate-500"><span className="spinner" /> Loading…</p>
      ) : shown.length === 0 ? (
        <p className="py-16 text-center text-slate-500">{loans.length ? "No loans match these filters." : "No loans yet."}</p>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {shown.map(({ loan: l, rec: r }) => (
            <Link key={l.fund_id} href={`/loans/${encodeURIComponent(l.fund_id)}`} className="block rounded-2xl border border-slate-200 bg-white p-4 shadow-sm transition hover:border-emerald-300 hover:shadow">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="truncate text-[15px] font-semibold text-slate-900">{l.farmer_name ?? "—"}</div>
                  <div className="text-sm tabular-nums text-slate-500">0{l.phone}</div>
                </div>
                <DecisionChip decision={l.decision} />
              </div>
              <div className="mt-3 grid grid-cols-2 gap-x-3 gap-y-1 text-sm">
                <div className="text-slate-500">Loan ID</div><div className="tabular-nums">{l.fund_id}</div>
                <div className="text-slate-500">Group</div><div className="tabular-nums">{l.group_id ?? "—"}</div>
                <div className="text-slate-500">Portfolio</div><div>{l.portfolio ?? "—"}</div>
                <div className="text-slate-500">Requested</div><div className="font-medium tabular-nums">{taka(l.requested_amount)}</div>
              </div>
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <RecordingChip state={r.state} />
                {r.detail && <span className="text-xs text-slate-500">{r.detail}</span>}
              </div>
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}
