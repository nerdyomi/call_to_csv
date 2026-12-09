"use client";

import { useState } from "react";
import { Card } from "@/components/ui";
import { fullSections, headlineRows, type LoanScore } from "@/lib/scores";

export default function ScoreCard({ score }: { score: LoanScore | null }) {
  const [open, setOpen] = useState(false);
  const tier = score?.scores.Tier;
  return (
    <Card title="Score from iScore" right={tier ? <span className="rounded-full bg-slate-800 px-2.5 py-0.5 text-xs font-semibold text-white">Tier {String(tier).replace(/^T/i, "")}</span> : undefined}>
      {!score ? (
        <p className="text-sm text-slate-500">No score has been loaded for this loan yet.</p>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
            {headlineRows(score.scores).map((r) => (
              <div key={r.key} className={`rounded-xl border px-3 py-2 ${r.key === "Final_Score" ? "border-emerald-300 bg-emerald-50" : "border-slate-200"}`}>
                <div className="text-xs text-slate-500">{r.label}</div>
                <div className="text-lg font-semibold tabular-nums">{r.value}</div>
              </div>
            ))}
          </div>
          <button className="mt-3 text-sm font-medium text-emerald-700 hover:underline" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
            {open ? "Hide full score list ▴" : "Full score list ▾"}
          </button>
          {open && (
            <div className="mt-3 grid gap-5 md:grid-cols-3">
              {fullSections(score.scores).map((s) => (
                <div key={s.title}>
                  <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-slate-500">{s.title}</h3>
                  <div className="divide-y divide-slate-100 rounded-xl border border-slate-200">
                    {s.rows.map((r) => (
                      <div key={r.key} className="flex justify-between gap-3 px-3 py-1.5 text-sm">
                        <span className="text-slate-600">{r.label}</span>
                        <span className="font-medium tabular-nums text-slate-900">{r.value}</span>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
          <p className="mt-3 text-xs text-slate-400">From the scoring sheet{score.source_sheet ? ` (${score.source_sheet})` : ""}.</p>
        </>
      )}
    </Card>
  );
}