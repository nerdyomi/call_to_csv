import { NextRequest, NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { requireAllowedUser, supabaseService } from "@/lib/supabase/server";
import { googleToken, MIN_GROUP, parseServiceAccount, syncSheets, type Db } from "@/lib/sheetsSync";

export const runtime = "nodejs";
export const maxDuration = 60;
export const dynamic = "force-dynamic";

function serviceDb(): Db {
  const sb = supabaseService();
  return {
    async select(table, columns) {
      const out: Record<string, any>[] = [];
      for (let from = 0; ; from += 1000) { // the API returns at most 1000 rows at a time
        const { data, error } = await sb.from(table).select(columns).range(from, from + 999);
        if (error) throw new Error(`${table}: ${error.message}`);
        out.push(...((data ?? []) as unknown as Record<string, any>[]));
        if (!data || data.length < 1000) return out;
      }
    },
    async upsert(table, rows) {
      const { error } = await sb.from(table).upsert(rows, { onConflict: "fund_id" });
      if (error) throw new Error(`${table}: ${error.message}`);
    },
    async remove(table, column, ids) {
      const { error } = await sb.from(table).delete().in(column, ids);
      if (error) throw new Error(`${table}: ${error.message}`);
    },
  };
}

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
