"use client";

import { useEffect, useState } from "react";
import { isWaitingStage, stageLabel } from "@/lib/format";
import type { Call, CallStatus } from "@/lib/types";

const CHIP: Record<CallStatus, string> = {
  uploaded: "bg-slate-100 text-slate-700 ring-slate-200",
  queued: "bg-amber-50 text-amber-800 ring-amber-200",
  processing: "bg-sky-50 text-sky-800 ring-sky-200",
  done: "bg-emerald-50 text-emerald-800 ring-emerald-200",
  failed: "bg-red-50 text-red-800 ring-red-200",
};
const CHIP_LABEL: Record<CallStatus, string> = {
  uploaded: "Uploaded",
  queued: "Waiting in queue",
  processing: "Evaluating",
  done: "Evaluated",
  failed: "Failed",
};

export function StatusChip({ status }: { status: CallStatus }) {
  return (
    <span className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium ring-1 ring-inset ${CHIP[status]}`}>
      {CHIP_LABEL[status]}
    </span>
  );
}

/** Re-renders every second while `active`, so elapsed-time labels tick. */
export function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

export function elapsed(since: string | null | undefined, now: number): string {
  if (!since) return "";
  const s = Math.max(0, Math.round((now - new Date(since).getTime()) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** Live bar for an evaluating call: real percentage while the transcript is written, striped while the AI thinks. */
export function CallProgress({ call, now }: { call: Call; now: number }) {
  const pct = Math.max(0, Math.min(100, call.progress ?? 0));
  const thinking = call.status === "processing" && (isWaitingStage(call.stage) || pct <= 10);
  const busy = (call.stage ?? "").startsWith("busy|");
  const label =
    call.status === "queued"
      ? "Waiting for the analysis worker…"
      : stageLabel(call.stage);
  return (
    <div className="min-w-[220px]">
      <div className="mb-1 flex items-center justify-between text-xs">
        <span className={`font-medium ${busy ? "text-amber-700" : "text-slate-700"}`}>{label}</span>
        <span className="tabular-nums text-slate-500">
          {call.status === "processing" && !thinking ? `${pct}%` : ""}
          {call.status === "processing" && call.started_at ? ` · ${elapsed(call.started_at, now)}` : ""}
        </span>
      </div>
      <div className="h-2 overflow-hidden rounded-full bg-slate-200">
        <div
          className={`h-full rounded-full bg-emerald-500 transition-all duration-700 ${thinking || call.status === "queued" ? "bar-indeterminate" : ""}`}
          style={{ width: call.status === "queued" ? "8%" : `${Math.max(pct, 4)}%` }}
        />
      </div>
    </div>
  );
}

export function Card({ title, children, right }: { title?: string; children: React.ReactNode; right?: React.ReactNode }) {
  return (
    <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
      {(title || right) && (
        <div className="mb-3 flex items-center justify-between">
          {title && <h2 className="text-sm font-semibold uppercase tracking-wide text-slate-500">{title}</h2>}
          {right}
        </div>
      )}
      {children}
    </section>
  );
}

export const btn = {
  primary: "rounded-lg bg-emerald-600 px-3.5 py-2 text-sm font-medium text-white shadow-sm transition hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-50",
  secondary: "rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-sm font-medium text-slate-700 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50",
  danger: "rounded-lg px-2 py-1 text-xs font-medium text-red-600 hover:bg-red-50",
  link: "text-sm font-medium text-emerald-700 hover:underline",
};

export function Confidence({ level }: { level: string }) {
  const cls =
    level === "high" ? "bg-emerald-50 text-emerald-700"
    : level === "medium" ? "bg-amber-50 text-amber-800"
    : level === "calculated" ? "bg-slate-100 text-slate-600"
    : "bg-red-50 text-red-700";
  return <span className={`rounded px-1.5 py-0.5 text-xs font-medium ${cls}`}>{level}</span>;
}

/** Queues a call for the worker. `model` = the model picked on the page ("" / null = Auto).
 *  `secondListen` = false skips the second Gemini request (key-facts check) for this evaluation.
 *  Falls back gracefully when migration 002 (progress columns), 004 (model choice) or 009 (second-listen switch) has not been run. */
export async function queueCall(sb: ReturnType<typeof import("@/lib/supabase/client").supabaseBrowser>, id: string, model?: string | null, secondListen = true) {
  const base = { status: "queued", queued_at: new Date().toISOString(), error: null };
  const pick = model || null;
  const tries: Record<string, unknown>[] = [
    { ...base, progress: 0, stage: null, requested_model: pick },
    { ...base, requested_model: pick },
    { ...base, progress: 0, stage: null },
    base,
  ];
  // the switch is always written (so an earlier "off" is reset); without migration 009 only "on" can fall back
  const withSwitch = tries.map((t) => ({ ...t, skip_second_listen: !secondListen }));
  let error: { message: string } | null = null;
  for (const patch of secondListen ? [...withSwitch, ...tries] : withSwitch) {
    // a model that was picked, or a second listen that was switched off, must never be silently ignored
    if (pick && !("requested_model" in patch)) return { message: "Choosing a model needs supabase/migrations/004_requested_model.sql to be run first." };
    ({ error } = await sb.from("calls").update(patch).eq("id", id));
    if (!error) return null;
    if (!secondListen && /skip_second_listen/.test(error.message)) return { message: "Switching the second listen off needs supabase/migrations/009_second_listen_switch.sql to be run first." };
  }
  return error;
}

export const STOPPED_NOTE = "Stopped by you";

/** Stops a waiting or running evaluation: the call goes back to "not evaluated". The worker sees this within a few
 *  seconds (or when its current request times out), stops, and does not save anything for this run. */
export async function stopCall(sb: ReturnType<typeof import("@/lib/supabase/client").supabaseBrowser>, id: string) {
  const base = { status: "uploaded", error: STOPPED_NOTE };
  let { error } = await sb.from("calls").update({ ...base, progress: 0, stage: null }).eq("id", id).in("status", ["queued", "processing"]);
  if (error) ({ error } = await sb.from("calls").update(base).eq("id", id).in("status", ["queued", "processing"]));
  return error;
}
