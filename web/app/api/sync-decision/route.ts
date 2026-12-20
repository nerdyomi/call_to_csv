import { NextRequest, NextResponse } from "next/server";
import { requireAllowedUser } from "@/lib/supabase/server";
import { googleToken, parseServiceAccount } from "@/lib/sheetsSync";
import { loansForSheet, updateDecisionCell } from "@/lib/decisionSheet";
import { serviceDb } from "@/lib/serviceDb";

export const runtime = "nodejs";
export const maxDuration = 30;
export const dynamic = "force-dynamic";

/** Called by the website right after someone saves a decision: puts it into the "loan decisions" sheet. */
export async function POST(req: NextRequest) {
  if (!(await requireAllowedUser())) return NextResponse.json({ error: "not allowed" }, { status: 403 });
  const body = await req.json().catch(() => null);
  const fundId = String(body?.fundId ?? "").trim();
  const sheetId = process.env.GOOGLE_DECISIONS_SHEET_ID;
  if (!fundId) return NextResponse.json({ error: "fundId missing" }, { status: 400 });
  if (!sheetId) return NextResponse.json({ skipped: "GOOGLE_DECISIONS_SHEET_ID is not set" });
  try {
    const token = await googleToken(parseServiceAccount(process.env.GOOGLE_SERVICE_ACCOUNT_JSON), true);
    const loans = await loansForSheet(serviceDb());
    const r = await updateDecisionCell(token, sheetId, process.env.GOOGLE_DECISIONS_TAB || "Sheet1", loans, fundId);
    return NextResponse.json({ ok: true, ...r });
  } catch (e) {
    return NextResponse.json({ error: String((e as Error).message ?? e).slice(0, 300) }, { status: 500 });
  }
}
