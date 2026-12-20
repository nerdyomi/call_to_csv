import { NextRequest, NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { requireAllowedUser, supabaseService } from "@/lib/supabase/server";
import { serviceDb } from "@/lib/serviceDb";
import { loansForSheet, rebuildDecisionSheet } from "@/lib/decisionSheet";
import { googleToken, MIN_GROUP, parseServiceAccount, syncSheets } from "@/lib/sheetsSync";

export const runtime = "nodejs";
export const maxDuration = 60;
export const dynamic = "force-dynamic";

function cronAllowed(req: NextRequest): boolean {
  const secret = process.env.SYNC_SECRET;
  const given = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  if (!secret || secret.length < 16 || !given) return false;
  const a = Buffer.from(given), b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function run(req: NextRequest) {
  // the timer (Supabase pg_cron) sends the secret; a signed-in allowed person (the "Sync now" button) needs no secret
  if (!cronAllowed(req) && !(await requireAllowedUser())) return NextResponse.json({ error: "not allowed" }, { status: 403 });
  const dry = req.nextUrl.searchParams.get("dry") === "1";
  const db = serviceDb();
  let report;
  try {
    const kycSheetId = process.env.GOOGLE_KYC_SHEET_ID, scoresSheetId = process.env.GOOGLE_SCORES_SHEET_ID;
    if (!kycSheetId || !scoresSheetId) throw new Error("GOOGLE_KYC_SHEET_ID / GOOGLE_SCORES_SHEET_ID are not set");
    const token = await googleToken(parseServiceAccount(process.env.GOOGLE_SERVICE_ACCOUNT_JSON));
    report = await syncSheets(db, token, {
      kycSheetId, scoresSheetId, kycTab: process.env.GOOGLE_KYC_TAB || "Sheet1", minGroup: Number(process.env.SYNC_MIN_GROUP) || MIN_GROUP,
    }, dry);
    // the "loan decisions" sheet follows the website: new loans appear as pending, removed ones go. A problem here never stops the loans sync.
    const decisionsId = process.env.GOOGLE_DECISIONS_SHEET_ID;
    if (decisionsId && !dry) {
      try {
        const writeToken = await googleToken(parseServiceAccount(process.env.GOOGLE_SERVICE_ACCOUNT_JSON), true);
        const d = await rebuildDecisionSheet(writeToken, decisionsId, process.env.GOOGLE_DECISIONS_TAB || "Sheet1", await loansForSheet(db));
        report.message += ` Decision sheet: ${d.rows} rows${d.written ? " updated" : ", already up to date"}.`;
      } catch (e) {
        report.warnings.push(`Decision sheet not updated: ${String((e as Error).message ?? e).slice(0, 200)}`);
      }
    }
  } catch (e) {
    report = { ok: false, message: String((e as Error).message ?? e).slice(0, 400), warnings: [] as string[] };
  }
  if (!dry) {
    await supabaseService().from("sheet_sync").upsert({ id: 1, last_run: new Date().toISOString(), ok: report.ok, message: report.message, report });
  }
  return NextResponse.json(report, { status: report.ok ? 200 : 500 });
}

export const GET = run;
export const POST = run;
