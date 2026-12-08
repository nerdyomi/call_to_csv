import { DECISION_LABEL, RECORDING_LABEL, type Decision, type RecordingState } from "@/lib/loans";

const DECISION_STYLE: Record<Decision, string> = {
  pending: "bg-slate-100 text-slate-700 ring-slate-200",
  approved: "bg-emerald-50 text-emerald-800 ring-emerald-200",
  rejected: "bg-red-50 text-red-800 ring-red-200",
  verification: "bg-amber-50 text-amber-900 ring-amber-300",
};

const RECORDING_STYLE: Record<RecordingState, string> = {
  not_uploaded: "bg-slate-100 text-slate-600 ring-slate-200",
  uploaded: "bg-sky-50 text-sky-800 ring-sky-200",
  evaluated: "bg-emerald-50 text-emerald-800 ring-emerald-200",
};

export function DecisionChip({ decision }: { decision: Decision }) {
  return <span className={`inline-flex shrink-0 rounded-full px-2.5 py-0.5 text-xs font-medium ring-1 ring-inset ${DECISION_STYLE[decision]}`}>{DECISION_LABEL[decision]}</span>;
}

export function RecordingChip({ state }: { state: RecordingState }) {
  return <span className={`inline-flex rounded-full px-2.5 py-0.5 text-xs font-medium ring-1 ring-inset ${RECORDING_STYLE[state]}`}>{RECORDING_LABEL[state]}</span>;
}
