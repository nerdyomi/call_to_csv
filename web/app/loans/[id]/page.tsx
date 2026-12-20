"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
import { btn, Card } from "@/components/ui";
import { DecisionChip, RecordingChip } from "@/components/loans/chips";
import ScoreCard from "@/components/loans/ScoreCard";
import type { LoanScore } from "@/lib/scores";
import { fmtDateTime } from "@/lib/format";
import { valueLabel } from "@/lib/formLabels";
import { DECISION_LABEL, last10, recordingFor, taka, type CallLite, type Decision, type Loan } from "@/lib/loans";
import { supabaseBrowser } from "@/lib/supabase/client";
import type { CallResult } from "@/lib/types";

const KEY_FIELDS: [string, string][] = [
  ["project_sub_type", "Loan for"],
  ["loan_amount", "Loan wanted (BDT)"],
  ["calc_land_own_decimals", "Own land (decimals)"],
  ["calc_land_lease_decimals", "Leased / mortgaged land (decimals)"],
  ["current_loan_count", "Farmer's running loans"],
  ["current_spouse_loan_count", "Spouse's running loans"],
  ["monthly_expenses", "Monthly expenses (BDT)"],
  ["number_of_dependents", "Household members"],
  ["number_of_earning_members", "Earning members"],
];

const BUTTONS: { d: Decision; label: string; cls: string }[] = [
  { d: "approved", label: "Approve", cls: "bg-emerald-600 text-white hover:bg-emerald-700" },
  { d: "rejected", label: "Reject", cls: "bg-red-600 text-white hover:bg-red-700" },
  { d: "verification", label: "Needs verification", cls: "bg-amber-500 text-white hover:bg-amber-600" },
];

function Row({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex justify-between gap-4 border-b border-slate-100 py-1.5 text-sm last:border-0">
      <span className="text-slate-500">{label}</span>
      <span className="text-right font-medium text-slate-800">{value ?? "—"}</span>
    </div>
  );
}

export default function LoanPage() {
  const { id: rawId } = useParams<{ id: string }>();
  const id = decodeURIComponent(rawId);
  const sb = useMemo(() => supabaseBrowser(), []);
  const [loan, setLoan] = useState<Loan | null>(null);
  const [missing, setMissing] = useState(false);
  const [calls, setCalls] = useState<CallLite[]>([]);
  const [result, setResult] = useState<CallResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [score, setScore] = useState<LoanScore | null>(null);

  const load = useCallback(async () => {
    const { data, error: e } = await sb.from("loans").select("*").eq("fund_id", id).maybeSingle();
    if (e) { setError(e.message); return; }
    if (!data) { setMissing(true); return; }
    const l = data as Loan;
    setLoan(l);
    // the score card is optional: without migration 008 or an imported score it simply says there is none
    sb.from("loan_scores").select("*").eq("fund_id", id).maybeSingle().then(({ data: s }) => setScore((s as LoanScore | null) ?? null));
    const key = last10(l.phone);
    if (key.length < 10) return;
    const c = await sb.from("calls").select("id,phone,status,created_at,finished_at").like("phone", `%${key}`).order("created_at", { ascending: false });
    setCalls((c.data ?? []) as CallLite[]);
  }, [sb, id]);

  useEffect(() => { load(); }, [load]);

  const rec = loan ? recordingFor(loan, new Map([[last10(loan.phone), calls]])) : null;
  const callId = rec?.state === "evaluated" ? rec.call?.id : undefined;
  useEffect(() => {
    if (!callId) { setResult(null); return; }
    sb.from("call_results").select("*").eq("call_id", callId).maybeSingle().then(({ data }) => setResult((data as CallResult | null) ?? null));
  }, [sb, callId]);

  async function decide(d: Decision) {
    if (!loan) return;
    setSaving(true);
    setError(null);
    const { data: u } = await sb.auth.getUser();
    const patch = { decision: d, decision_at: new Date().toISOString(), decision_by: u.user?.email ?? null };
    const { error: e } = await sb.from("loans").update(patch).eq("fund_id", loan.fund_id);
    setSaving(false);
    if (e) setError(`Could not save the decision: ${e.message}`);
    else {
      setLoan({ ...loan, ...patch });
      // put it into the "loan decisions" Google Sheet too (failure here never undoes the decision)
      fetch("/api/sync-decision", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ fundId: loan.fund_id }) }).catch(() => {});
    }
  }

  if (missing) return <p className="py-20 text-center text-slate-500">This loan was not found. <Link href="/loans" className={btn.link}>Back to loans</Link></p>;
  if (!loan || !rec) return <p className="py-20 text-center text-slate-500">{error ? error : <><span className="spinner" /> Loading…</>}</p>;

  const fields = result?.fields ?? {};
  const aiFacts = KEY_FIELDS.filter(([k]) => fields[k] !== undefined && fields[k] !== "");

  return (
    <div className="space-y-5">
      <div>
        <Link href="/loans" className="text-sm text-slate-500 hover:text-emerald-700">← All loans</Link>
        <div className="mt-1 flex flex-wrap items-center gap-3">
          <h1 className="text-2xl font-semibold">{loan.farmer_name ?? "Farmer"}</h1>
          <DecisionChip decision={loan.decision} />
          <RecordingChip state={rec.state} />
          {rec.call && <Link href={`/calls/${rec.call.id}`} className={`${btn.link} ml-auto`}>Open the call →</Link>}
        </div>
        <p className="mt-1 text-sm text-slate-500">
          Loan {loan.fund_id} · group {loan.group_id ?? "—"} · 0{loan.phone} · {loan.portfolio ?? "no portfolio"}
          {rec.detail && ` · ${rec.detail}`}
        </p>
      </div>

      {error && <div className="rounded-xl bg-red-50 px-4 py-3 text-sm text-red-800">{error}</div>}

      <Card title="Your decision">
        <div className="flex flex-wrap items-center gap-2">
          {BUTTONS.map((b) => (
            <button
              key={b.d} disabled={saving} onClick={() => decide(b.d)}
              className={`rounded-lg px-4 py-2 text-sm font-medium shadow-sm transition disabled:opacity-50 ${b.cls} ${loan.decision === b.d ? "ring-2 ring-offset-2 ring-slate-800" : "opacity-80"}`}
            >
              {b.label}
            </button>
          ))}
          {loan.decision !== "pending" && <button className={btn.secondary} disabled={saving} onClick={() => decide("pending")}>Back to pending</button>}
        </div>
        <p className="mt-2 text-xs text-slate-500">
          {loan.decision_at
            ? `Now: ${DECISION_LABEL[loan.decision]} · changed ${fmtDateTime(loan.decision_at)}${loan.decision_by ? ` by ${loan.decision_by}` : ""}. You can change it any time.`
            : "Not decided yet. You can change the decision any time."}
        </p>
      </Card>

      <ScoreCard score={score} />

      <div className="grid gap-5 lg:grid-cols-2">
        <Card title="CEX agent's note">
          {loan.cex_note ? <p className="whitespace-pre-wrap text-[15px] leading-relaxed text-slate-800">{loan.cex_note}</p> : <p className="text-sm text-slate-500">The CEX agent did not write a note.</p>}
          <p className="mt-3 text-xs text-slate-400">
            {[loan.agent && `by ${loan.agent}`, loan.call_date && `call date ${loan.call_date}`, loan.call_status.length ? `call attempts: ${loan.call_status.join(" → ")}` : null].filter(Boolean).join(" · ")}
          </p>
        </Card>

        <Card title="AI note (from the recording)">
          {rec.state === "evaluated" && result ? (
            <>
              <p className="text-[15px] leading-relaxed text-slate-800">{result.eng_notes || "No summary."}</p>
              {result.notes && (
                <details className="mt-3">
                  <summary className="cursor-pointer text-sm text-slate-500">Banglish version</summary>
                  <p className="mt-2 rounded-lg bg-slate-50 p-3 text-sm leading-relaxed text-slate-700">{result.notes}</p>
                </details>
              )}
            </>
          ) : rec.state === "evaluated" ? (
            <p className="text-sm text-slate-500"><span className="spinner" /> Loading the evaluation…</p>
          ) : rec.state === "uploaded" ? (
            <p className="text-sm text-slate-600">The recording is uploaded but not evaluated yet.{rec.call && <> <Link href={`/calls/${rec.call.id}`} className={btn.link}>Open it to evaluate</Link>.</>}</p>
          ) : (
            <p className="text-sm text-slate-600">No recording has been uploaded for 0{loan.phone} yet. Upload it on the <Link href="/" className={btn.link}>Calls</Link> page, then evaluate it.</p>
          )}
        </Card>
      </div>

      <div className="grid gap-5 lg:grid-cols-2">
        <Card title="Loan (from the sheet)">
          <Row label="Portfolio" value={loan.portfolio} />
          <Row label="Requested amount" value={taka(loan.requested_amount)} />
          <Row label="Approved amount" value={taka(loan.approved_amount)} />
          <Row label="Fund status" value={loan.fund_status} />
          <Row label="Approval status" value={loan.approval_status} />
          <Row label="Repayment history" value={loan.repayment_history} />
          <Row label="MF" value={loan.mf_name} />
          <Row label="Place" value={[loan.upazila, loan.district].filter(Boolean).join(", ") || null} />
          <Row label="Farmer ID" value={loan.farmer_id} />
        </Card>

        <Card title="Important facts (from the AI)">
          {rec.state !== "evaluated" ? (
            <p className="text-sm text-slate-500">These appear once the recording is evaluated.</p>
          ) : aiFacts.length === 0 && !result?.key_facts ? (
            <p className="text-sm text-slate-500">No key facts were extracted.</p>
          ) : (
            <>
              {result?.key_facts
                ? result.key_facts.facts.filter((f) => f.state !== "not_found").slice(0, 40).map((f) => (
                    <Row key={f.key} label={f.label} value={<>{/^-?\d+(\.\d+)?$/.test(f.value) ? Number(f.value).toLocaleString("en-US") : valueLabel(f.key, f.value)}{f.state === "verify" && <span className="ml-1.5 text-xs font-normal text-amber-700">verify</span>}</>} />
                  ))
                : aiFacts.map(([k, label]) => <Row key={k} label={label} value={/^-?\d+(\.\d+)?$/.test(fields[k]) ? Number(fields[k]).toLocaleString("en-US") : valueLabel(k, fields[k])} />)}
              {rec.call && <p className="mt-2 text-xs text-slate-400">The full list is on the <Link href={`/calls/${rec.call.id}`} className="text-emerald-700 hover:underline">call's Summary page</Link>.</p>}
            </>
          )}
        </Card>
      </div>
    </div>
  );
}
