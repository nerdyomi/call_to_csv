// Key facts: the loan-decision fields, double-checked by a second listen (see src/call_pipeline/keyfacts.py).

export type FactState = "found" | "verify" | "not_found";

export interface KeyFact {
  key: string;
  label: string;
  group: string;
  kind: "form" | "extra" | "calc";
  state: FactState;
  value: string;
  evidence: string;
  timestamp: string;
  note: string;
  first: string | null; // what the first listen heard, when it differs
}

export interface KeyFacts {
  facts: KeyFact[];
  counts: { found: number; verify: number; not_found: number; total: number };
  second_check: "ok" | "failed" | "skipped";
  loan_type: string | null;
  loan_type_name: string | null;
  note?: string;
  error?: string;
  model?: string;
}

/** Fields that exist only because of the key-facts check (they are not questions of the KYC form). */
export const EXTRA_LABELS: Record<string, string> = {
  farmer_income_yearly: "Farmer's own yearly income (BDT)",
  spouse_income_yearly: "Spouse's yearly income (BDT)",
  family_income_yearly: "Other family members' yearly income, or owner unclear (BDT)",
};

export const STATE_LABEL: Record<FactState, string> = { found: "Found", verify: "Verify", not_found: "Not found" };

/** "11 found · 2 to verify" */
export function countsText(c: { found: number; verify: number }): string {
  return `${c.found} found · ${c.verify} to verify`;
}

export function groupFacts(facts: KeyFact[]): [string, KeyFact[]][] {
  const out: [string, KeyFact[]][] = [];
  for (const f of facts) {
    const g = out.find(([name]) => name === f.group);
    if (g) g[1].push(f);
    else out.push([f.group, [f]]);
  }
  return out;
}
