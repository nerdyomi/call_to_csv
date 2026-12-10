import { afterEach, describe, expect, it, vi } from "vitest";
import { isValidDate, normalizePhone, parseRecordingName, safeStorageName, stripAudioExtensions } from "../lib/filename";
import { hmsToSeconds, callLabel, stageLabel, isWaitingStage } from "../lib/format";
import { aggregate, matches, runTool, searchCalls, type Row } from "../lib/tools";
import { normalizeBehaviour, parseJson } from "../lib/behaviour";
import { buildCallContext, estimateTokens } from "../lib/context";
import { chatOnce, chatStream, stripThink } from "../lib/groq";
import type { Call, CallResult } from "../lib/types";
import { farmingTotalKey, fmtScore, fullSections, headlineRows } from "../lib/scores";
import { DEFAULT_FILTERS, isFiltered, parseFilters } from "../lib/loans";
import { exportCsv, exportJson, exportRows, indexCalls, last10, matchesSearch, recordingFor, sortLoans, type Loan } from "../lib/loans";
import { countsText, groupFacts, type KeyFact } from "../lib/keyFacts";
import { ago, checkPending, checkStuck, resetInfo, quotaDay, shownStatus, typicalCallCost, usedToday, type KeyModelRow, type ModelInfo } from "../lib/apiStatus";

describe("recording file names", () => {
  it("reads phone and date from the CEX naming pattern", () => {
    expect(parseRecordingName("20261101-183111_IFARMER__4004_01727641576-all.mp3")).toEqual({ phone: "8801727641576", date: "2026-11-01" });
    expect(parseRecordingName("20261025-114133_IFARMERR__4004_01745196254-all.mp3")).toEqual({ phone: "8801745196254", date: "2026-10-25" });
    expect(parseRecordingName("20261205-151221_01793818369.mp3")).toEqual({ phone: "8801793818369", date: "2026-12-05" });
    expect(parseRecordingName("78068_20261209-124037_01306624091.mp3")).toEqual({ phone: "8801306624091", date: "2026-12-09" });
    expect(parseRecordingName("20261108-122942_01819703482 (1).mp3")).toEqual({ phone: "8801819703482", date: "2026-11-08" });
  });
  it("handles a bare phone number and double extensions, with no date", () => {
    expect(parseRecordingName("01762709049.mp3.mpeg")).toEqual({ phone: "8801762709049", date: null });
    expect(stripAudioExtensions("01762709049.mp3.mpeg")).toBe("01762709049");
  });
  it("returns null when there is no phone number", () => {
    expect(parseRecordingName("recording.mp3").phone).toBeNull();
  });
  it("normalises phone numbers typed by hand", () => {
    for (const p of ["01762709049", "1762709049", "8801762709049", "+88 01762-709049"]) expect(normalizePhone(p)).toBe("8801762709049");
    expect(normalizePhone("12345")).toBeNull();
  });
  it("validates dates and makes storage-safe names", () => {
    expect(isValidDate("2026-11-01")).toBe(true);
    expect(isValidDate("2026-02-30")).toBe(false);
    expect(isValidDate("01/11/2026")).toBe(false);
    expect(safeStorageName("কল রেকর্ড (1).mp3")).toBe("_1_.mp3");
  });
  it("formats call labels as phone · date (seq)", () => {
    expect(callLabel({ phone: "8801", call_date: null, call_seq: 1 })).toBe("8801 · none");
    expect(callLabel({ phone: "8801", call_date: "2026-11-01", call_seq: 2 })).toBe("8801 · 2026-11-01 (2)");
    expect(hmsToSeconds("00:02:33")).toBe(153);
    expect(hmsToSeconds("02:33")).toBe(153);
  });
});

const rows: Row[] = [
  { id: "a", phone: "8801", date: "2026-11-01", seq: 1, fields: { loan_amount: "40000", own: "16.5", farmland: "own, lease_mortgage", monthly_expenses: "8000" }, notes: "", eng_notes: "wife has a loan" },
  { id: "b", phone: "8802", date: "2026-11-02", seq: 1, fields: { loan_amount: "50000", own: "108", monthly_expenses: "3000" }, notes: "", eng_notes: "" },
  { id: "c", phone: "8803", date: null, seq: 2, fields: { loan_amount: "9500", farmland: "own" }, notes: "", eng_notes: "" },
];

describe("global chat tools (exact numbers)", () => {
  it("sums, averages and counts", () => {
    expect(aggregate(rows, { op: "sum", field: "loan_amount" })).toEqual({ calls_considered: 3, result: 99500 });
    expect(aggregate(rows, { op: "avg", field: "monthly_expenses" }).result).toBe(5500);
    expect(aggregate(rows, { op: "count" }).result).toBe(3);
    expect(aggregate(rows, { op: "count", field: "own" }).result).toBe(2);
    expect(aggregate(rows, { op: "max", field: "loan_amount" }).result).toBe(50000);
  });
  it("filters numerically, not alphabetically", () => {
    // as text "9500" > "40000", as numbers it is smaller
    expect(searchCalls(rows, { filters: [{ field: "loan_amount", op: "gt", value: 20000 }], fields: ["loan_amount"] }).rows.map((r) => r.call))
      .toEqual(["8801|2026-11-01", "8802|2026-11-02"]);
  });
  it("supports contains / in / empty / nonempty and pseudo fields", () => {
    expect(matches(rows[0], { field: "farmland", op: "contains", value: "lease" })).toBe(true);
    expect(matches(rows[2], { field: "own", op: "empty" })).toBe(true);
    expect(matches(rows[1], { field: "farmland", op: "nonempty" })).toBe(false);
    expect(matches(rows[0], { field: "phone", op: "in", value: ["8801", "8809"] })).toBe(true);
    expect(matches(rows[0], { field: "eng_notes", op: "contains", value: "wife" })).toBe(true);
    expect(matches(rows[2], { field: "date", op: "empty" })).toBe(true);
  });
  it("groups results and sorts", () => {
    const g = aggregate(rows, { op: "sum", field: "loan_amount", group_by: "farmland" }) as any;
    expect(g.groups.find((x: any) => x.farmland === "own").result).toBe(9500);
    const s = searchCalls(rows, { sort_by: "loan_amount", sort_dir: "desc", fields: ["loan_amount"], limit: 2 });
    expect(s.total_matching).toBe(3);
    expect(s.rows.map((r) => (r as Record<string, unknown>).loan_amount)).toEqual(["50000", "40000"]);
    expect(s.rows[0].call).toBe("8802|2026-11-02");
  });
  it("marks calls with a sequence number and survives bad tool input", () => {
    expect(searchCalls(rows, { fields: ["own"] }).rows[2].call).toBe("8803|none(2)");
    expect(JSON.parse(runTool("search_calls", "{not json", rows)).error).toBeTruthy();
    expect(JSON.parse(runTool("nope", "{}", rows)).error).toBeTruthy();
    expect(JSON.parse(runTool("aggregate", JSON.stringify({ op: "sum", field: "loan_amount" }), rows)).result).toBe(99500);
  });
});

describe("behaviour analysis parsing", () => {
  it("accepts fenced JSON and think blocks", () => {
    expect((parseJson('<think>hmm</think>```json\n{"overall":"ok"}\n```') as any).overall).toBe("ok");
    expect((parseJson('Here you go: {"overall":"x"} thanks') as any).overall).toBe("x");
    expect(() => parseJson("no json here")).toThrow();
  });
  it("fills missing and invalid parts with safe defaults", () => {
    const b = normalizeBehaviour({ overall: "Calm farmer", cooperation: { level: "very high", why: "" }, red_flags: [{ point: "changed answer", time: "00:01:00" }, { nope: 1 }], follow_up_questions: ["a", 3, ""] });
    expect(b.overall).toBe("Calm farmer");
    expect(b.cooperation.level).toBe("medium");
    expect(b.consistency.level).toBe("mostly_consistent");
    expect(b.red_flags).toEqual([{ point: "changed answer", time: "00:01:00" }]);
    expect(b.follow_up_questions).toEqual(["a"]);
    expect(b.positives).toEqual([]);
  });
});

describe("per-call chat context", () => {
  const call = { phone: "8801762709049", call_date: null, call_seq: 1, duration_seconds: 835, file_name: "x.mp3" } as Call;
  const turns = Array.from({ length: 400 }, (_, i) => `CEX: ami ${i} ta proshno korchi ekhon apnake (00:00:${String(i % 60).padStart(2, "0")})`).join("\n");
  const result = {
    fields: { loan_amount: "50000", current_landsize: "486" },
    evidence: { loan_amount: { confidence: "high", evidence: "q", timestamp: "00:02:33" } },
    eng_notes: "Wants 50k.", notes: "n", review: [{ field: "", kind: "warning", detail: "land in bigha" }], transcript_text: turns, behaviour: null,
  } as unknown as CallResult;

  it("puts fields first and keeps the prompt inside the token budget", () => {
    const ctx = buildCallContext(call, result, 3000);
    expect(ctx.indexOf("loan_amount = 50000 [high @00:02:33]")).toBeLessThan(ctx.indexOf("CONVERSATION TRANSCRIPT"));
    expect(estimateTokens(ctx)).toBeLessThanOrEqual(3000 + 80);
    expect(ctx).toContain("[transcript cut here");
    expect(ctx).toContain("land in bigha");
  });
  it("keeps a short transcript whole", () => {
    const ctx = buildCallContext(call, { ...result, transcript_text: "CEX: hello (00:00:01)" } as CallResult);
    expect(ctx).toContain("CEX: hello (00:00:01)");
    expect(ctx).not.toContain("cut here");
  });
});

describe("Groq failover (network mocked)", () => {
  const OLD = process.env;
  afterEach(() => { vi.unstubAllGlobals(); process.env = OLD; });

  const ok = (content: string) => new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content } }] }), { status: 200 });
  const sse = (...pieces: string[]) =>
    new Response(new ReadableStream({ start(c) { pieces.forEach((p) => c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content: p } }] })}\n\n`))); c.enqueue(new TextEncoder().encode("data: [DONE]\n\n")); c.close(); } }), { status: 200 });

  it("moves to the next model on 429 and reports which one answered", async () => {
    process.env = { ...OLD, GROQ_API_KEY: "k", GROQ_MODELS: "m1,m2,m3" };
    const used: string[] = [];
    vi.stubGlobal("fetch", async (_u: string, init: RequestInit) => {
      const model = JSON.parse(init.body as string).model;
      used.push(model);
      return model === "m1" ? new Response("rate limited", { status: 429 }) : ok("hello");
    });
    const r = await chatOnce([{ role: "user", content: "hi" }]);
    expect(used).toEqual(["m1", "m2"]);
    expect(r.model).toBe("m2");
    expect(r.message.content).toBe("hello");
  });
  it("gives a friendly error when every model is busy, and does not retry a too-large request", async () => {
    process.env = { ...OLD, GROQ_API_KEY: "k", GROQ_MODELS: "m1,m2" };
    vi.stubGlobal("fetch", async () => new Response("slow down", { status: 429 }));
    await expect(chatOnce([{ role: "user", content: "hi" }])).rejects.toThrow(/busy or rate-limited/);
    let calls = 0;
    vi.stubGlobal("fetch", async () => { calls++; return new Response("Request too large", { status: 413 }); });
    await expect(chatOnce([{ role: "user", content: "hi" }])).rejects.toThrow(/413/);
    expect(calls).toBe(1);
  });
  it("streams text and hides <think> blocks even when split across chunks", async () => {
    process.env = { ...OLD, GROQ_API_KEY: "k", GROQ_MODELS: "m1" };
    vi.stubGlobal("fetch", async () => sse("<thi", "nk>secret reasoning</th", "ink>Answer ", "part two"));
    let out = "";
    for await (const piece of chatStream([{ role: "user", content: "q" }])) out += piece;
    expect(out).toBe("Answer part two");
    expect(stripThink("<think>x</think>  final")).toBe("final");
  });
  it("sends reasoning_effort only to gpt-oss models", async () => {
    process.env = { ...OLD, GROQ_API_KEY: "k", GROQ_MODELS: "openai/gpt-oss-120b,qwen/qwen3.8-27b" };
    const bodies: any[] = [];
    vi.stubGlobal("fetch", async (_u: string, init: RequestInit) => { bodies.push(JSON.parse(init.body as string)); return bodies.length === 1 ? new Response("x", { status: 503 }) : ok("fine"); });
    await chatOnce([{ role: "user", content: "hi" }]);
    expect(bodies[0].reasoning_effort).toBe("low");
    expect(bodies[1].reasoning_effort).toBeUndefined();
  });
});

describe("ThinkFilter", () => {
  it("handles tags split at every possible position", async () => {
    const { ThinkFilter } = await import("../lib/groq");
    const full = "Hi <think>private</think>there <b>ok</b>";
    for (let cut = 1; cut < full.length; cut++) {
      const f = new ThinkFilter();
      expect(f.push(full.slice(0, cut)) + f.push(full.slice(cut)) + f.flush()).toBe("Hi there <b>ok</b>");
    }
  });
  it("keeps a lone '<' that is not a think tag", async () => {
    const { ThinkFilter } = await import("../lib/groq");
    const f = new ThinkFilter();
    expect(f.push("a < b and <th") + f.push("is> c") + f.flush()).toBe("a < b and <this> c");
  });
});


const row = (p: Partial<KeyModelRow>): KeyModelRow => ({
  provider: "gemini", slot: 1, model: "m", env_name: "GEMINI_API_KEY", key_tail: "abcd", status: "ok", detail: null,
  last_ok_at: null, last_fail_at: null, last_seen_at: "2026-11-24T10:00:00Z", day: "2026-11-24", requests_today: 3, tokens_today: 900, ...p,
});

describe("shownStatus", () => {
  it("is not used yet when nothing was seen", () => {
    expect(shownStatus(undefined).tone).toBe("idle");
    expect(shownStatus(row({ status: "unknown", last_seen_at: null })).label).toBe("Not used yet");
  });
  it("maps outcomes to plain labels", () => {
    expect(shownStatus(row({ status: "ok" })).tone).toBe("good");
    expect(shownStatus(row({ status: "busy" }), "2026-11-24", Date.parse("2026-11-24T10:05:00Z")).tone).toBe("warn");
    expect(shownStatus(row({ status: "key_rejected" })).tone).toBe("bad");
    expect(shownStatus(row({ status: "unavailable" })).label).toBe("Model not available");
  });
  it("a quota from an earlier day is only 'may have reset'", () => {
    expect(shownStatus(row({ status: "quota", day: "2026-11-24" }), "2026-11-24").label).toBe("Daily quota used up");
    expect(shownStatus(row({ status: "quota", day: "2026-11-23" }), "2026-11-24").label).toBe("Quota may have reset");
  });
});

describe("helpers", () => {
  it("counts usage only for today's quota day", () => {
    expect(usedToday(row({}), "2026-11-24")).toEqual({ requests: 3, tokens: 900 });
    expect(usedToday(row({}), "2026-11-25")).toEqual({ requests: 0, tokens: 0 });
  });
  it("quota day follows Pacific time", () => {
    expect(quotaDay(new Date("2026-11-24T03:00:00Z"))).toBe("2026-11-23");
    expect(quotaDay(new Date("2026-11-24T12:00:00Z"))).toBe("2026-11-24");
  });
  it("formats time since", () => {
    const now = Date.parse("2026-11-24T12:00:00Z");
    expect(ago("2026-11-24T11:58:00Z", now)).toBe("2 min ago");
    expect(ago(null, now)).toBe("never");
  });
  it("estimates the cost of one call, or says it cannot", () => {
    const m = { input_per_m: 1, audio_per_m: 1, output_per_m: 1 } as ModelInfo;
    expect(typicalCallCost(m, 100, 1000, 1000)).toBeCloseTo((3200 + 1000 + 1000) / 1e6);
    expect(typicalCallCost({ ...m, audio_per_m: null })).toBeNull();
  });
});

describe("stale busy and reset time", () => {
  it("a busy status from long ago is not shown as busy now", () => {
    const r = row({ status: "busy", last_seen_at: "2026-11-24T07:41:00Z" });
    expect(shownStatus(r, "2026-11-24", Date.parse("2026-11-24T07:45:00Z")).label).toBe("Busy");
    expect(shownStatus(r, "2026-11-24", Date.parse("2026-11-24T12:00:00Z")).label).toBe("Was busy earlier");
  });
  it("tells how long until the Pacific-time reset, with the Bangladesh clock time", () => {
    expect(resetInfo(new Date("2026-11-24T07:46:00Z"))).toBe("in 0 h 14 min (2:00 pm Bangladesh time)");
  });
});

describe("progress stage text", () => {
  it("explains what the worker is waiting for", () => {
    expect(stageLabel("trying|2|gemini-3.8-flash|1")).toBe("Waiting for gemini-3.8-flash · api2");
    expect(stageLabel("trying|2|gemini-3.8-flash|2")).toContain("try 2");
    expect(stageLabel("busy|3|gemini-3.6-flash|2")).toBe("Google is busy · retrying api3 (gemini-3.6-flash, try 2)");
    expect(stageLabel("transcribing")).toBe("Writing the conversation");
    expect(stageLabel(null)).toBe("Evaluating");
  });
  it("only the waiting stages have no real percentage", () => {
    expect(isWaitingStage("busy|1|m|1") && isWaitingStage("trying|1|m|1") && isWaitingStage("thinking") && isWaitingStage(null)).toBe(true);
    expect(isWaitingStage("transcribing") || isWaitingStage("extracting")).toBe(false);
  });
});

describe("check now requests", () => {
  const now = Date.parse("2026-11-24T12:00:00Z");
  const req = (p: object) => ({ id: "1", slot: 2, model: "m", status: "pending", result: null, detail: null, created_at: "2026-11-24T11:59:30Z", ...p }) as never;
  it("is pending for that key and model only, until done or lost", () => {
    expect(checkPending([req({})], 2, "m", now)).toBe(true);
    expect(checkPending([req({})], 3, "m", now)).toBe(false);
    expect(checkPending([req({ status: "done" })], 2, "m", now)).toBe(false);
    expect(checkPending([req({ created_at: "2026-11-24T11:50:00Z" })], 2, "m", now)).toBe(false);
  });
  it("warns when the worker has not started a check for over 90 s", () => {
    expect(checkStuck([req({ created_at: "2026-11-24T11:59:00Z" })], now)).toBe(false);
    expect(checkStuck([req({ created_at: "2026-11-24T11:58:00Z" })], now)).toBe(true);
    expect(checkStuck([req({ created_at: "2026-11-24T11:58:00Z", status: "running" })], now)).toBe(false);
  });
});

describe("key facts helpers", () => {
  it("shows the split in words", () => {
    expect(countsText({ found: 11, verify: 2 })).toBe("11 found · 2 to verify");
  });
  it("groups facts in the order they arrive", () => {
    const f = (key: string, group: string) => ({ key, group }) as KeyFact;
    expect(groupFacts([f("a", "Loan"), f("b", "Land"), f("c", "Loan")]).map(([g, x]) => [g, x.length])).toEqual([["Loan", 2], ["Land", 1]]);
  });
});

describe("loans", () => {
  const loan = (o: Partial<Loan>): Loan => ({
    fund_id: "1", group_id: 233, farmer_id: "F1", farmer_name: "Rana", phone: "1745139322", portfolio: "Cow", fund_status: "Pending",
    approval_status: null, requested_amount: 20000, approved_amount: 0, repayment_history: null, mf_name: "MF, One", district: null,
    upazila: null, call_status: [], connected: false, cex_note: null, call_date: null, agent: null, group_created: null, sheet_row: 1,
    decision: "pending", decision_at: null, decision_by: null, ...o,
  });
  const call = (phone: string, status: string, created: string) => ({ id: phone + created, phone, status, created_at: created, finished_at: null }) as never;

  it("matches the sheet's 10 digits to the 880... phone of a call", () => {
    expect(last10("8801745139322")).toBe("1745139322");
    expect(last10("01745139322")).toBe("1745139322");
    expect(last10("1745139322")).toBe("1745139322");
    expect(last10(null)).toBe("");
  });

  it("shows the three recording states", () => {
    const idx = indexCalls([
      call("8801745139322", "uploaded", "2026-12-01"), call("8801745139322", "done", "2026-12-02"),
      call("8801700000001", "uploaded", "2026-12-03"), call("8801700000002", "failed", "2026-12-03"),
    ]);
    expect(recordingFor(loan({}), idx).state).toBe("evaluated");
    expect(recordingFor(loan({}), idx).call?.status).toBe("done");
    expect(recordingFor(loan({ phone: "1700000001" }), idx).state).toBe("uploaded");
    expect(recordingFor(loan({ phone: "1700000002" }), idx).detail).toBe("last evaluation failed");
    expect(recordingFor(loan({ phone: "1999999999" }), idx).state).toBe("not_uploaded");
    expect(recordingFor(loan({ phone: null }), idx).state).toBe("not_uploaded");
  });

  it("uses the newest evaluated call when a farmer has several", () => {
    const idx = indexCalls([call("8801745139322", "done", "2026-12-01"), call("8801745139322", "done", "2026-12-05")]);
    expect(recordingFor(loan({}), idx).call?.created_at).toBe("2026-12-05");
  });

  it("sorts by loan id as numbers, group, phone and sheet order", () => {
    const l = [loan({ fund_id: "100", group_id: 234, phone: "1900000000", sheet_row: 1 }), loan({ fund_id: "20", group_id: 233, phone: "1700000000", sheet_row: 2 })];
    expect(sortLoans(l, "fund").map((x) => x.fund_id)).toEqual(["20", "100"]);
    expect(sortLoans(l, "group").map((x) => x.group_id)).toEqual([233, 234]);
    expect(sortLoans(l, "phone").map((x) => x.phone)).toEqual(["1700000000", "1900000000"]);
    expect(sortLoans(l, "sheet").map((x) => x.fund_id)).toEqual(["100", "20"]);
    expect(sortLoans(l, "fund", true).map((x) => x.fund_id)).toEqual(["100", "20"]);
  });

  it("searches name, phone, loan id and group", () => {
    expect(matchesSearch(loan({}), "rana")).toBe(true);
    expect(matchesSearch(loan({}), "17451")).toBe(true);
    expect(matchesSearch(loan({}), "233")).toBe(true);
    expect(matchesSearch(loan({}), "zzz")).toBe(false);
    expect(matchesSearch(loan({}), "")).toBe(true);
  });

  it("can search in just one field", () => {
    const l = loan({ farmer_name: "Rana", fund_id: "78280", group_id: 233, phone: "1745139322", mf_name: "Karim" });
    expect(matchesSearch(l, "233", "group")).toBe(true);
    expect(matchesSearch(l, "233", "loan")).toBe(false);
    expect(matchesSearch(l, "78280", "loan")).toBe(true);
    expect(matchesSearch(l, "78280", "phone")).toBe(false);
    expect(matchesSearch(l, "01745", "phone")).toBe(true);
    expect(matchesSearch(l, "karim", "mf")).toBe(true);
    expect(matchesSearch(l, "karim", "name")).toBe(false);
  });

  it("exports every loan with the six fields, pending ones too", () => {
    const l = [loan({}), loan({ fund_id: "2", decision: "approved" })];
    expect(Object.keys(exportRows(l)[0])).toEqual(["farmer_id", "loan_id", "group_number", "phone", "mf_name", "decision"]);
    expect(JSON.parse(exportJson(l)).map((r: { decision: string }) => r.decision)).toEqual(["pending", "approved"]);
    const csv = exportCsv(l);
    expect(csv.startsWith("\ufefffarmer_id,loan_id")).toBe(true);
    expect(csv).toContain('"MF, One"');
    expect(csv.trim().split("\r\n")).toHaveLength(3);
  });
});

describe("loan scores", () => {
  const maize = { Tier: "T3", Total_Generic_Score: 190.22, Total_crop_Farming_Score: 466, Total_Score: 656, Prev_Loan_Count: 1, Prev_Total_Disbursed: 50000, Loan_Gap_Days: 143, Final_Score: 708, Personal: 10 };

  it("shows generic, farming, total and final first, plus the previous loans only when there were some", () => {
    expect(headlineRows(maize).map((r) => r.key)).toEqual(["Total_Generic_Score", "Total_crop_Farming_Score", "Total_Score", "Prev_Loan_Count", "Prev_Total_Disbursed", "Loan_Gap_Days", "Final_Score"]);
    const none = { ...maize, Prev_Loan_Count: 0 };
    expect(headlineRows(none).map((r) => r.key)).toEqual(["Total_Generic_Score", "Total_crop_Farming_Score", "Total_Score", "Final_Score"]);
    expect(headlineRows({ Final_Score: 5 }).map((r) => r.key)).toEqual(["Final_Score"]);
  });

  it("finds the portfolio's own farming total", () => {
    expect(farmingTotalKey({ Total_cow_Farming_Score: 3 })).toBe("Total_cow_Farming_Score");
    expect(headlineRows({ Total_cow_Farming_Score: 3, Final_Score: 9 })[0].label).toBe("Total cow farming score");
    expect(farmingTotalKey({ Final_Score: 1 })).toBeNull();
  });

  it("formats values and lists everything in sections", () => {
    expect(fmtScore("Prev_Total_Disbursed", 50000)).toBe("৳ 50,000");
    expect(fmtScore("Final_Score", 708.456)).toBe("708.46");
    expect(fmtScore("Tier", "T3")).toBe("T3");
    expect(fmtScore("Final_Score", undefined)).toBe("—");
    const s = fullSections(maize);
    expect(s.map((x) => x.title)).toEqual(["Generic score", "Farming score", "Totals and previous loans"]);
    expect(s[1].rows.map((r) => r.key)).toEqual(["Total_crop_Farming_Score"]);
    expect(s[0].rows[0].key).toBe("Personal");
  });
});

describe("remembered loan filters", () => {
  it("round-trips what the page saves", () => {
    const f = { search: "rana", field: "name", sort: "group", desc: true, rec: "uploaded", dec: "pending", groups: [233, 240], format: "json" };
    expect(parseFilters(JSON.stringify(f))).toEqual(f);
  });
  it("falls back to the defaults for nothing, junk or unknown values", () => {
    expect(parseFilters(null)).toEqual(DEFAULT_FILTERS);
    expect(parseFilters("not json")).toEqual(DEFAULT_FILTERS);
    expect(parseFilters('{"field":"bogus","sort":"x","rec":"y","dec":"z","groups":["a",5],"format":"xml","desc":"yes"}')).toEqual({ ...DEFAULT_FILTERS, groups: [5] });
  });
  it("knows when something is filtered", () => {
    expect(isFiltered(DEFAULT_FILTERS)).toBe(false);
    expect(isFiltered({ ...DEFAULT_FILTERS, sort: "phone", desc: true, format: "json" })).toBe(false);
    expect(isFiltered({ ...DEFAULT_FILTERS, search: " x " })).toBe(true);
    expect(isFiltered({ ...DEFAULT_FILTERS, groups: [233] })).toBe(true);
    expect(isFiltered({ ...DEFAULT_FILTERS, dec: "approved" })).toBe(true);
  });
});