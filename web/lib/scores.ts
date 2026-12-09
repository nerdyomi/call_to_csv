// Credit scores per loan (table loan_scores, migration 008; filled by `python -m call_pipeline import-scores`).

export type ScoreValue = string | number;
export interface LoanScore {
  fund_id: string;
  source_sheet: string | null;
  scores: Record<string, ScoreValue>;
  imported_at: string;
}

/** The farming total has a different name per portfolio: Total_crop_Farming_Score, Total_cow_Farming_Score, ... */
export function farmingTotalKey(scores: Record<string, ScoreValue>): string | null {
  return Object.keys(scores).find((k) => /^Total_\w+_Farming_Score$/i.test(k)) ?? null;
}

const LABELS: Record<string, string> = {
  Tier: "Tier", Total_Generic_Score: "Total generic score", Total_Score: "Total score", Final_Score: "Final score",
  Prev_Loan_Count: "Previous loans", Prev_Total_Disbursed: "Previously disbursed (BDT)", Loan_Gap_Days: "Days since last loan",
  Prev_Loan_Track_Score: "Previous loan track score", Existing_Score_Weight: "Existing score weight", AEZ_Score: "AEZ score",
  Upazila_Score: "Upazila score", Other_Farming_Activity: "Other farming activity", Agri_Machinery: "Agri machinery",
};

export function scoreLabel(key: string): string {
  if (LABELS[key]) return LABELS[key];
  const m = key.match(/^Total_(\w+)_Farming_Score$/i);
  if (m) return `Total ${m[1].toLowerCase()} farming score`;
  return key.replace(/_/g, " ");
}

export function fmtScore(key: string, v: ScoreValue | undefined): string {
  if (v === undefined || v === null || v === "") return "—";
  if (typeof v === "number") return key === "Prev_Total_Disbursed" ? `৳ ${v.toLocaleString("en-US")}` : v.toLocaleString("en-US", { maximumFractionDigits: 2 });
  return v;
}

export interface ScoreRow { key: string; label: string; value: string }

/** What the card shows at first: generic, farming total, total, (previous loans if there were any), final. */
export function headlineRows(scores: Record<string, ScoreValue>): ScoreRow[] {
  const keys: string[] = ["Total_Generic_Score"];
  const farming = farmingTotalKey(scores);
  if (farming) keys.push(farming);
  keys.push("Total_Score");
  if (Number(scores.Prev_Loan_Count) > 0) keys.push("Prev_Loan_Count", "Prev_Total_Disbursed", "Loan_Gap_Days");
  keys.push("Final_Score");
  return keys.filter((k) => scores[k] !== undefined).map((k) => ({ key: k, label: scoreLabel(k), value: fmtScore(k, scores[k]) }));
}

const SECTIONS: [string, string[]][] = [
  ["Generic score", ["Personal", "Family", "Assets", "Finance", "Loan_History", "Network", "Social_Factors", "Total_Generic_Score"]],
  ["Farming score", ["Variety", "Experience", "Infrastructure", "Other_Farming_Activity", "Advisory", "Storage", "Land", "Agri_Machinery",
    "Upazila_Score", "AEZ_Score", "Profitability", "Repayment_Capacity", "Input_Cost", "Fertilizer", "Market_Access", "Disease_Risk", "FARMING_TOTAL"]],
  ["Totals and previous loans", ["Total_Score", "Prev_Loan_Count", "Prev_Total_Disbursed", "Loan_Gap_Days", "Prev_Loan_Track_Score", "Existing_Score_Weight", "Final_Score"]],
];

/** Every score the sheet had for this loan, grouped; sections with nothing in them are left out. */
export function fullSections(scores: Record<string, ScoreValue>): { title: string; rows: ScoreRow[] }[] {
  const farming = farmingTotalKey(scores);
  const out: { title: string; rows: ScoreRow[] }[] = [];
  for (const [title, keys] of SECTIONS) {
    const rows = keys.map((k) => (k === "FARMING_TOTAL" ? farming : k))
      .filter((k): k is string => !!k && scores[k] !== undefined)
      .map((k) => ({ key: k, label: scoreLabel(k), value: fmtScore(k, scores[k]) }));
    if (rows.length) out.push({ title, rows });
  }
  return out;
}