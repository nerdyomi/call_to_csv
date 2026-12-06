"use client";

import { Card } from "@/components/ui";
import { fmtDateTime } from "@/lib/format";
import { valueLabel } from "@/lib/formLabels";
import { countsText, foundPercent, groupFacts, STATE_LABEL, type FactState } from "@/lib/keyFacts";
import type { Call, CallResult } from "@/lib/types";

const FACTS: [string, string][] = [
  ["project_sub_type", "Loan for"],
  ["loan_amount", "Loan wanted (BDT)"],
  ["current_landsize", "Land to cultivate (decimals)"],
  ["calc_land_own_decimals", "Own land (decimals, calculated)"],
  ["calc_land_lease_decimals", "Leased / mortgaged (decimals, calculated)"],
  ["invest", "Season cost (BDT)"],
  ["yield", "Last harvest (maund)"],
  ["unit_price", "Price per maund (BDT)"],
  ["number_of_dependents", "Household members"],
  ["number_of_earning_members", "Earning members"],
  ["monthly_expenses", "Monthly expenses (BDT)"],
  ["current_loan_count", "Farmer's running loans"],
  ["current_spouse_loan_count", "Spouse's running loans"],
  ["income_from_business", "Yearly business income (BDT)"],
];

const KIND_LABEL: Record<string, string> = {
  low_confidence: "Low confidence", warning: "Warning", invalid_value: "Invalid value",
  unknown_code: "New value", duplicate: "Duplicate", not_in_schema: "Unknown field",
  invalid_option: "Not an option", not_applicable: "Not asked for this loan", missing_gate: "Loan type unclear", missing_required: "Unanswered questions",
};

const STATE_STYLE: Record<FactState, string> = {
  found: "bg-emerald-50 text-emerald-800 ring-emerald-200",
  verify: "bg-amber-50 text-amber-900 ring-amber-300",
  not_found: "bg-slate-100 text-slate-600 ring-slate-200",
};

function showValue(key: string, v: string): string {
  if (!v) return "";
  return /^-?\d+(\.\d+)?$/.test(v) ? Number(v).toLocaleString("en-US") : valueLabel(key, v);
}

export default function SummaryTab({ call, result, onSeek, playingStamp }: {
  call: Call; result: CallResult; onSeek: (t: string) => void; playingStamp: string | null;
}) {
  const kfacts = result.key_facts ?? null;
  const facts = FACTS.filter(([k]) => result.fields[k] !== undefined);
  const a = result.assessment;
  const usage = (result.usage ?? {}) as Record<string, number | string>;
  return (
    <div className="grid gap-6 lg:grid-cols-3">
      <div className="space-y-6 lg:col-span-2">
        <Card title="Summary">
          <p className="text-[15px] leading-relaxed text-slate-800">{result.eng_notes || "No summary."}</p>
          {result.notes && (
            <details className="mt-3">
              <summary className="cursor-pointer text-sm text-slate-500">Banglish version (as the CEX team writes it)</summary>
              <p className="mt-2 rounded-lg bg-slate-50 p-3 text-sm leading-relaxed text-slate-700">{result.notes}</p>
            </details>
          )}
        </Card>

        {kfacts && (
          <Card
            title={`Key facts for the loan decision${kfacts.loan_type_name ? ` · ${kfacts.loan_type_name} loan` : ""}`}
            right={<span className="text-sm font-semibold tabular-nums text-slate-700">{foundPercent(kfacts.counts) ?? 0}% found</span>}
          >
            <p className="mb-3 text-sm text-slate-600">
              <b className="text-emerald-700">{kfacts.counts.found}</b> found · <b className="text-amber-700">{kfacts.counts.verify}</b> to verify · <b className="text-slate-500">{kfacts.counts.not_found}</b> not found
              <span className="text-slate-400"> (of {kfacts.counts.total} that apply to this loan)</span>
            </p>
            {kfacts.second_check !== "ok" && (
              <div className="mb-3 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">
                The second, focused check did not run{kfacts.error ? ` (${kfacts.error.slice(0, 120)})` : ""}, so these come from the first listen only. Evaluate again to double-check them.
              </div>
            )}
            {kfacts.note && <div className="mb-3 rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-700">{kfacts.note}</div>}
            <div className="space-y-5">
              {groupFacts(kfacts.facts).map(([group, items]) => (
                <div key={group}>
                  <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-slate-500">{group}</h3>
                  <div className="divide-y divide-slate-100 rounded-xl border border-slate-200">
                    {items.map((f) => (
                      <div key={f.key} className={`grid grid-cols-1 gap-x-4 gap-y-1 px-3 py-2 sm:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)_auto] ${f.state === "verify" ? "bg-amber-50/50" : ""}`}>
                        <div className="text-sm text-slate-700">{f.label}</div>
                        <div className="min-w-0">
                          {f.state === "not_found" ? <span className="text-sm text-slate-400">Not found in the call</span> : (
                            <>
                              <div className={`text-[15px] font-semibold tabular-nums ${f.state === "verify" ? "text-amber-900" : ""}`}>
                                {showValue(f.key, f.value) || <span className="font-normal text-slate-500">could not make out</span>}
                                {f.state === "verify" && f.value && <span className="ml-1.5 text-xs font-normal text-amber-800">best guess</span>}
                              </div>
                              {(f.evidence || f.note) && (
                                <div className="text-xs text-slate-500">
                                  {f.evidence}
                                  {f.note && <span className="ml-1 text-amber-800">{f.note}</span>}
                                  {f.timestamp && (
                                    <button className="ml-2 font-mono text-emerald-700 hover:underline" onClick={() => onSeek(f.timestamp)}>
                                      {playingStamp === f.timestamp ? "⏸ pause" : `▶ ${f.timestamp}`}
                                    </button>
                                  )}
                                </div>
                              )}
                            </>
                          )}
                        </div>
                        <div className="sm:text-right">
                          <span className={`inline-flex rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset ${STATE_STYLE[f.state]}`}>{STATE_LABEL[f.state]}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
            <p className="mt-3 text-xs text-slate-400">{countsText(kfacts.counts)}. Each of these was checked by listening to the call twice. “Verify” means the farmer was asked and answered but the two listens disagree or the answer was unclear: please listen.</p>
          </Card>
        )}

        {!kfacts && <Card title="Key facts">
          {facts.length === 0 ? <p className="text-sm text-slate-500">No key facts were extracted.</p> : (
            <dl className="grid grid-cols-2 gap-3 md:grid-cols-3">
              {facts.map(([k, label]) => (
                <div key={k} className="rounded-xl bg-slate-50 p-3">
                  <dt className="text-xs text-slate-500">{label}</dt>
                  <dd className="mt-0.5 text-lg font-semibold tabular-nums">{Number.isNaN(Number(result.fields[k])) ? valueLabel(k, result.fields[k]) : Number(result.fields[k]).toLocaleString("en-US")}</dd>
                </div>
              ))}
            </dl>
          )}
          <p className="mt-3 text-xs text-slate-400">{Object.keys(result.fields).length} questions were answered in total — see the “Fields” tab. Evaluate this call again to get the double-checked key facts.</p>
        </Card>}
      </div>

      <div className="space-y-6">
        <Card title="Call quality">
          <ul className="space-y-2 text-sm">
            <li className="flex justify-between"><span className="text-slate-500">Audio quality</span><b className="capitalize">{a?.audio_quality ?? "–"}</b></li>
            <li className="flex justify-between"><span className="text-slate-500">KYC call</span><b>{a?.is_kyc_call === false ? "No" : "Yes"}</b></li>
            <li className="flex justify-between"><span className="text-slate-500">Farmer answered</span><b className="capitalize">{a?.respondent_is_farmer ?? "–"}</b></li>
            {a?.language_note && <li className="text-slate-600">{a.language_note}</li>}
          </ul>
        </Card>

        <Card title={`Needs a human look (${result.review.length})`}>
          {result.review.length === 0 ? <p className="text-sm text-slate-500">Nothing flagged.</p> : (
            <ul className="space-y-2">
              {result.review.map((r, i) => (
                <li key={i} className="rounded-lg bg-amber-50 p-2.5 text-sm text-amber-900">
                  <span className="mr-1 rounded bg-amber-200/70 px-1.5 py-0.5 text-xs font-medium">{KIND_LABEL[r.kind] ?? r.kind}</span>
                  {r.field && <b className="mr-1">{r.field}:</b>}{r.detail}
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card title="Technical">
          <ul className="space-y-1 text-xs text-slate-500">
            <li>Model: {result.model ?? call.model ?? "–"}</li>
            <li>Evaluated: {fmtDateTime(result.updated_at)}</li>
            {usage.prompt_tokens !== undefined && <li>Tokens: {String(usage.prompt_tokens)} in · {String(usage.output_tokens)} out · {String(usage.thought_tokens ?? 0)} thinking</li>}
            <li>File: {call.file_name}</li>
          </ul>
        </Card>
      </div>
    </div>
  );
}
