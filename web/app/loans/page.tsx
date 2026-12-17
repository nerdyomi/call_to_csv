"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { btn } from "@/components/ui";
import { DecisionChip, RecordingChip } from "@/components/loans/chips";
import {
  DECISION_LABEL, DECISIONS, DEFAULT_FILTERS, exportCsv, FILTERS_KEY, isFiltered, parseFilters, exportJson, indexCalls, matchesSearch, needsFor, RECORDING_LABEL, recordingFor, SEARCH_LABEL, sortLoans, SORT_LABEL, taka,
  type CallLite, type Decision, type Loan, type RecordingState, type SearchField, type SortKey,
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

/** Pick any number of groups: a button that opens a list of tick boxes. */
function GroupPicker({ groups, selected, onChange }: { groups: number[]; selected: number[]; onChange: (g: number[]) => void }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => { if (box.current && !box.current.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [open]);
  const toggle = (g: number) => onChange(selected.includes(g) ? selected.filter((x) => x !== g) : [...selected, g]);
  const label = selected.length === 0 ? "All groups" : selected.length <= 3 ? `Group ${[...selected].sort((a, b) => a - b).join(", ")}` : `${selected.length} groups`;
  return (
    <div className="relative" ref={box}>
      <button type="button" className={`${btn.secondary} ${selected.length ? "border-emerald-400 bg-emerald-50" : ""}`} onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        {label} ▾
      </button>
      {open && (
        <div className="absolute left-0 z-20 mt-1 w-56 rounded-xl border border-slate-200 bg-white p-2 shadow-lg">
          <div className="mb-1 flex justify-between px-1 text-xs">
            <button type="button" className="text-emerald-700 hover:underline" onClick={() => onChange([...groups])}>Select all</button>
            <button type="button" className="text-slate-500 hover:underline" onClick={() => onChange([])}>Clear</button>
          </div>
          <div className="max-h-64 overflow-y-auto">
            {groups.map((g) => (
              <label key={g} className="flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-sm hover:bg-slate-50">
                <input type="checkbox" checked={selected.includes(g)} onChange={() => toggle(g)} className="h-4 w-4 accent-emerald-600" />
                Group {g}
              </label>
            ))}
          </div>
        </div>
      )}
    </div>
  );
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
  const [field, setField] = useState<SearchField>("all");
  const [pickedGroups, setPickedGroups] = useState<number[]>([]);
  const [format, setFormat] = useState<"csv" | "json">("csv");
  const [scored, setScored] = useState<Set<string>>(new Set());
  const [sync, setSync] = useState<{ last_run: string; ok: boolean; message: string | null } | null>(null);
  const [syncing, setSyncing] = useState(false);

  // the filters are kept for this browser tab: open a loan, decide, come back, and they are still there
  const [restored, setRestored] = useState(false);
  useEffect(() => {
    const f = parseFilters(sessionStorage.getItem(FILTERS_KEY));
    setSearch(f.search); setField(f.field); setSort(f.sort); setDesc(f.desc); setRec(f.rec); setDec(f.dec); setPickedGroups(f.groups); setFormat(f.format);
    setRestored(true);
  }, []);
  useEffect(() => {
    if (!restored) return;
    sessionStorage.setItem(FILTERS_KEY, JSON.stringify({ search, field, sort, desc, rec, dec, groups: pickedGroups, format }));
  }, [restored, search, field, sort, desc, rec, dec, pickedGroups, format]);
  const filtered = isFiltered({ ...DEFAULT_FILTERS, search, rec, dec, groups: pickedGroups });
  const clearFilters = () => { setSearch(""); setRec("all"); setDec("all"); setPickedGroups([]); };

  const load = useCallback(async () => {
    const [l, c, sc, sy] = await Promise.all([
      sb.from("loans").select("*").order("sheet_row", { ascending: true }).limit(5000),
      sb.from("calls").select("id,phone,status,created_at,finished_at").order("created_at", { ascending: false }).limit(5000),
      sb.from("loan_scores").select("fund_id").limit(10000),
      sb.from("sheet_sync").select("last_run,ok,message").eq("id", 1).maybeSingle(),
    ]);
    if (!sc.error) setScored(new Set((sc.data ?? []).map((r) => r.fund_id as string)));
    if (!sy.error) setSync(sy.data as typeof sync);
    if (l.error) {
      setError(/does not exist|schema cache|relation/i.test(l.error.message)
        ? "The loans table does not exist yet. Run supabase/migrations/007_loans.sql in Supabase; the loans then arrive from the Google Sheet on their own."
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
      matchesSearch(l, search, field) && (dec === "all" || l.decision === dec) && (pickedGroups.length === 0 || (l.group_id != null && pickedGroups.includes(l.group_id)))
      && (rec === "all" || recOf.get(l.fund_id)?.state === rec));
    return base.map((l) => ({ loan: l, rec: recOf.get(l.fund_id)! }));
  }, [loans, withRec, sort, desc, search, field, dec, rec, pickedGroups]);

  const syncNow = async () => {
    setSyncing(true);
    try {
      const res = await fetch("/api/sync-sheets", { method: "POST" });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) setError(j.message ?? j.error ?? "The sheet sync failed.");
      await load();
    } finally { setSyncing(false); }
  };

  const count = (f: (x: (typeof withRec)[number]) => boolean) => withRec.filter(f).length;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Loans</h1>
          <p className="text-sm text-slate-500">
            {loans.length} loan requests · {count((x) => x.loan.decision === "pending")} pending · {count((x) => x.rec.state === "not_uploaded")} recordings not uploaded yet
          </p>
          <p className="mt-0.5 text-xs text-slate-500">
            {sync
              ? <>Sheets {sync.ok ? "synced" : <span className="text-red-700">sync failed</span>} {new Date(sync.last_run).toLocaleString()}{sync.message ? ` · ${sync.message}` : ""}</>
              : "Sheets sync has not run yet."}{" "}
            <button className={btn.link} onClick={syncNow} disabled={syncing}>{syncing ? "Syncing…" : "Sync now"}</button>
          </p>
        </div>
        <div className="flex items-center gap-2">
          <div className="inline-flex overflow-hidden rounded-lg border border-slate-300 text-sm" role="group" aria-label="Export format">
            {(["csv", "json"] as const).map((f) => (
              <button key={f} type="button" onClick={() => setFormat(f)} aria-pressed={format === f}
                className={`px-3 py-2 font-medium uppercase ${format === f ? "bg-slate-800 text-white" : "bg-white text-slate-600 hover:bg-slate-50"}`}>{f}</button>
            ))}
          </div>
          <button className={btn.primary} disabled={!loans.length} onClick={() => {
            const all = sortLoans(loans, "group");
            if (format === "csv") download("loan-decisions.csv", exportCsv(all), "text/csv;charset=utf-8");
            else download("loan-decisions.json", exportJson(all), "application/json");
          }}>Decision export</button>
        </div>
      </div>

      {error && <div className="rounded-xl bg-amber-50 px-4 py-3 text-sm text-amber-900">{error}</div>}

      <div className="flex flex-wrap items-center gap-2 rounded-2xl border border-slate-200 bg-white p-3">
        <div className="flex min-w-[18rem] flex-1">
          <select value={field} onChange={(e) => setField(e.target.value as SearchField)} className="rounded-l-lg border border-r-0 border-slate-300 bg-slate-50 px-2 py-2 text-sm" aria-label="Search in">
            {(Object.keys(SEARCH_LABEL) as SearchField[]).map((k) => <option key={k} value={k}>{SEARCH_LABEL[k]}</option>)}
          </select>
          <input
            value={search} onChange={(e) => setSearch(e.target.value)} placeholder={`Search ${SEARCH_LABEL[field].toLowerCase()}…`}
            className="min-w-0 flex-1 rounded-r-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-emerald-500"
          />
        </div>
        <label className="flex items-center gap-1.5 text-sm text-slate-600">
          Sort by
          <select value={sort} onChange={(e) => setSort(e.target.value as SortKey)} className="rounded-lg border border-slate-300 px-2 py-2 text-sm">
            {(Object.keys(SORT_LABEL) as SortKey[]).map((k) => <option key={k} value={k}>{SORT_LABEL[k]}</option>)}
          </select>
        </label>
        <button className={btn.secondary} onClick={() => setDesc((d) => !d)} title="Reverse the order">{desc ? "↓ Descending" : "↑ Ascending"}</button>
        <GroupPicker groups={groups} selected={pickedGroups} onChange={setPickedGroups} />
        <select value={dec} onChange={(e) => setDec(e.target.value as Decision | "all")} className="rounded-lg border border-slate-300 px-2 py-2 text-sm" aria-label="Decision">
          <option value="all">Any decision</option>
          {DECISIONS.map((d) => <option key={d} value={d}>{DECISION_LABEL[d]} ({count((x) => x.loan.decision === d)})</option>)}
        </select>
        <select value={rec} onChange={(e) => setRec(e.target.value as RecordingState | "all")} className="rounded-lg border border-slate-300 px-2 py-2 text-sm" aria-label="Recording">
          <option value="all">Any recording status</option>
          {(Object.keys(RECORDING_LABEL) as RecordingState[]).map((k) => <option key={k} value={k}>{RECORDING_LABEL[k]} ({count((x) => x.rec.state === k)})</option>)}
        </select>
      </div>

      {filtered && !loading && (
        <div className="flex items-center gap-3 text-sm text-slate-600">
          Showing {shown.length} of {loans.length} loans.
          <button className={btn.link} onClick={clearFilters}>Clear filters</button>
        </div>
      )}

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
              {needsFor(l, r, scored.has(l.fund_id)).map((n) => <div key={n} className="mt-1.5 text-xs text-amber-800">• {n}</div>)}
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}
