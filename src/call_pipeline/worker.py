"""Background worker: takes queued calls from Supabase, analyses the audio with Gemini, stores the result.

    python -m call_pipeline worker            # keep running (Ctrl+C to stop)
    python -m call_pipeline worker --once     # process everything queued, then exit

Flow per call:  claim (status queued -> processing) -> download audio -> Gemini -> normalise ->
save call_results -> status done.  Any error -> status failed + the reason in calls.error.
When every Gemini key/model is out of quota the call goes back to 'queued' and the worker waits.
"""
from __future__ import annotations

import logging
import re
import tempfile
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable

from . import audio, keyfacts
from .config import Settings
from .gemini_client import Cancelled, QuotaExhausted
from .normalize import build_row
from .rules import derive_land
from .supa import SupabaseError
from .prompting import USER_INSTRUCTION
from .schema import Schema
from .writer import format_transcript

log = logging.getLogger(__name__)

NOT_A_FIELD = ("Notes", "eng_notes")
_TIME_RE = re.compile(r'"time"\s*:\s*"(\d{1,2}(?::\d{2}){1,2})"')


def _secs(hms: str) -> int:
    parts = [int(x) for x in hms.split(":")]
    while len(parts) < 3:
        parts.insert(0, 0)
    return parts[0] * 3600 + parts[1] * 60 + parts[2]


class Progress:
    """Writes stage + percentage to the calls row so the website can show a live bar.

    The percentage is real while the transcript streams in (last timestamp written / audio length);
    before that Gemini is 'thinking' and no number exists, so the stage name says so.
    Never raises; switches itself off if the database has no progress columns (migration 002 not run).
    """

    def __init__(self, db, call_id: str, duration: float | None, min_interval: float = 2.0):
        self.db, self.id, self.duration = db, call_id, duration
        self.min_interval, self.enabled = min_interval, True
        self.pct, self.stage, self._last_write = 0, None, 0.0

    def set(self, stage: str, pct: int, force: bool = False) -> None:
        pct = max(self.pct, min(int(pct), 99))     # never goes backwards, 100 is reserved for 'done'
        changed = stage != self.stage
        if not self.enabled or (pct == self.pct and not changed):
            return
        now = time.monotonic()
        if not (force or changed or (pct > self.pct and now - self._last_write >= self.min_interval)):
            return
        self.pct, self.stage, self._last_write = pct, stage, now
        try:
            self.db.update_call(self.id, {"stage": stage, "progress": pct})
        except Exception as exc:
            self.enabled = False
            log.warning("progress updates disabled (run supabase/migrations/002 ?): %s", str(exc)[:160])

    def on_text(self, text: str) -> None:
        """Called with the growing JSON answer from Gemini."""
        if '"notes"' in text:
            self.set("checking", 93)
        elif '"fields"' in text:
            self.set("extracting", 86 + min(6, text.count('"confidence"') // 8))
        elif '"call_assessment"' in text:
            self.set("extracting", 85)
        else:
            times = _TIME_RE.findall(text)
            if times and self.duration:
                frac = min(max(_secs(x) for x in times) / self.duration, 1.0)
                self.set("transcribing", 12 + frac * 72)
            else:
                self.set("transcribing", 12)

    def on_status(self, kind: str, slot: int, model: str, attempt: int) -> None:
        """What the worker is doing right now: asking a key/model, or waiting because Google is busy.
        The website turns 'busy|2|gemini-3.8-flash|2' into readable text."""
        self.set(f"{kind}|{slot}|{model}|{attempt}", max(self.pct, 8))

    def done_patch(self) -> dict:
        return {"stage": None, "progress": 100} if self.enabled else {}


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


class Worker:
    def __init__(self, db, extractor_factory: Callable[[], object], schema: Schema, settings: Settings):
        """`db`: a Supa-like object. `extractor_factory`: builds a GeminiExtractor (rebuilt after a quota pause)."""
        self.db, self.schema, self.s = db, schema, settings
        self._factory = extractor_factory
        self._extractor = None
        self._lock = threading.Lock()
        self._pause_until = 0.0
        self._stop = threading.Event()
        self.kf_cfg, self.kf_prompt = None, ""
        try:   # key facts (the loan-decision fields, double-checked); optional: no files, no second check
            cfg_path = settings.root / "config" / "key_facts.yaml"
            prompt_path = settings.root / "prompts" / "key_facts_prompt.md"
            if cfg_path.exists() and prompt_path.exists():
                self.kf_cfg = keyfacts.load_config(cfg_path)
                self.kf_prompt = prompt_path.read_text(encoding="utf-8")
        except Exception as exc:
            log.warning("key facts are switched off: %s", str(exc)[:200])
        self._warned_kf_columns = False

    # ---- one call -------------------------------------------------------------------------------
    def _get_extractor(self):
        with self._lock:
            if self._extractor is None:
                self._extractor = self._factory()
            return self._extractor

    def _stop_checker(self, call: dict, every: float = 5.0):
        """True once the call is no longer ours: the user pressed Stop (status changed) or it was re-queued and
        claimed again (attempts changed). Looks at the database at most every `every` seconds."""
        cid, mine = call["id"], call.get("attempts")
        state = {"at": 0.0, "stop": False}

        def should_stop() -> bool:
            if state["stop"]:
                return True
            now = time.monotonic()
            if now - state["at"] < every:
                return False
            state["at"] = now
            try:
                rows = self.db.select("calls", f"id=eq.{cid}&select=status,attempts")
            except Exception:
                return False   # cannot check right now: keep going
            row = rows[0] if rows else None
            state["stop"] = row is None or row.get("status") != "processing" or row.get("attempts") != mine
            return state["stop"]

        def force() -> bool:
            state["at"] = 0.0
            return should_stop()
        should_stop.force = force
        return should_stop

    def process(self, call: dict) -> str:
        """Runs one claimed call. Returns 'done', 'failed', 'requeued' or 'stopped'."""
        cid, name = call["id"], call["file_name"]
        stopped = self._stop_checker(call)
        prog = Progress(self.db, cid, call.get("duration_seconds"))
        prog.set("downloading", 3, force=True)
        try:
            data = self.db.download(call["storage_path"])
            with tempfile.TemporaryDirectory() as tmp:
                path = Path(tmp) / (Path(name).name or "call.mp3")
                path.write_bytes(data)
                rec = audio.Recording(path)
                duration = audio.duration_seconds(path)
                prog.duration = duration
                prog.set("thinking", 8)
                pick = (call.get("requested_model") or "").strip()   # model chosen on the website ("" = Auto)
                extra = {"models": [pick]} if pick else {}
                extractor = self._get_extractor()
                res = extractor.extract(rec, USER_INSTRUCTION, on_progress=prog.on_text, on_status=prog.on_status,
                                        should_stop=stopped, **extra)
                row = build_row(res.data, self.schema)
                kf = None
                if self.kf_cfg:   # second, independent listen for the loan-decision fields
                    skip = bool(call.get("skip_second_listen"))   # switched off on the website: saves one Gemini request
                    if not skip:
                        prog.set("keyfacts", 94, force=True)
                    kf = keyfacts.check(extractor, rec, self.kf_cfg, self.schema, self.kf_prompt, row.values, row.evidence,
                                        models=extra.get("models"), should_stop=stopped, skip=skip)
                    self._apply_patch(row, kf.pop("fields_patch", {}))
        except Cancelled:
            log.info("%s: stopped from the website; nothing saved", name)
            return "stopped"
        except QuotaExhausted as exc:
            # not the call's fault: keep it in the queue and wait for the quota to come back
            self.db.update_call(cid, {"status": "queued", "queued_at": _now(), "error": str(exc)[:500],
                                      **({"stage": None, "progress": 0} if prog.enabled else {})})
            with self._lock:
                self._pause_until = time.monotonic() + self.s.quota_pause_minutes * 60
                self._extractor = None   # fresh key/model bookkeeping after the pause
            log.warning("%s: all Gemini keys/models are out of quota; call re-queued, pausing %.0f min",
                        name, self.s.quota_pause_minutes)
            return "requeued"
        except Exception as exc:
            log.error("%s: FAILED: %s", name, str(exc)[:300])
            self._mark_failed(cid, exc)
            return "failed"

        if stopped.force():   # Stop pressed while the answer was being finished: do not save it
            log.info("%s: stopped from the website; result discarded", name)
            return "stopped"
        try:
            prog.set("saving", 96, force=True)
            payload = {
                "call_id": cid,
                "transcript": row.transcript,
                "transcript_text": format_transcript(row.transcript),
                "fields": {k: v for k, v in row.values.items() if k not in NOT_A_FIELD},
                "evidence": row.evidence,
                "review": [{"field": i.field, "kind": i.kind, "detail": i.detail} for i in row.issues],
                "notes": row.values.get("Notes", ""),
                "eng_notes": row.values.get("eng_notes", ""),
                "assessment": res.data.get("call_assessment"),
                "usage": {**res.usage, "key": res.key_tail, **({"key_facts": kf.get("usage")} if kf and kf.get("usage") else {})},
                "raw": res.data,
                "model": res.model,
                "updated_at": _now(),
            }
            patch = {"status": "done", "finished_at": _now(), "model": res.model, "error": None,
                     **prog.done_patch()}
            if duration:
                patch["duration_seconds"] = round(duration, 1)
            if kf is not None:
                c = kf["counts"]
                payload["key_facts"] = kf
                patch.update({"key_found": c["found"], "key_verify": c["verify"], "key_missing": c["not_found"], "key_total": c["total"]})
            self._save(payload, patch, cid)
        except Exception as exc:   # saving failed after a paid Gemini call: say so clearly
            log.error("%s: analysis ok but saving failed: %s", name, str(exc)[:300])
            self._mark_failed(cid, RuntimeError(f"analysis finished but saving failed: {exc}"))
            return "failed"
        log.info("%s: done (%s, key ...%s, %d fields, %d transcript turns)", name, res.model, res.key_tail,
                 len(row.evidence), len(row.transcript))
        return "done"

    @staticmethod
    def _apply_patch(row, patch: dict) -> None:
        """Answers that only the second listen found (and the extra income fields) join the normal fields."""
        if not patch:
            return
        for key, item in patch.items():
            row.values[key] = item["value"]
            row.evidence[key] = item["evidence"]
        calc, why = derive_land({k: v for k, v in row.values.items() if v})
        for key, value in calc.items():
            row.values[key] = value
            row.evidence[key] = {"value": value, "confidence": "calculated", "evidence": why[key], "timestamp": ""}

    def _save(self, payload: dict, patch: dict, cid: str) -> None:
        """Save the result. If the database has no key-fact columns yet (migration 006 not run) save without them."""
        try:
            self.db.save_result(payload)
        except SupabaseError as exc:
            if "key_facts" not in str(exc):
                raise
            if not self._warned_kf_columns:
                self._warned_kf_columns = True
                log.warning("run supabase/migrations/006_key_facts.sql to store key facts; saving without them for now")
            self.db.save_result({k: v for k, v in payload.items() if k != "key_facts"})
        try:
            self.db.update_call(cid, patch)
        except SupabaseError as exc:
            if "key_" not in str(exc):
                raise
            self.db.update_call(cid, {k: v for k, v in patch.items() if not k.startswith("key_")})

    def _mark_failed(self, call_id: str, exc: Exception) -> None:
        try:
            self.db.update_call(call_id, {"status": "failed", "finished_at": _now(), "error": str(exc)[:1000]})
        except Exception:
            log.exception("could not record the failure for call %s", call_id)

    # ---- loops ----------------------------------------------------------------------------------
    def _loop(self, once: bool) -> None:
        while not self._stop.is_set():
            if time.monotonic() < self._pause_until:
                if once:
                    return
                self._stop.wait(1)
                continue
            try:
                call = self.db.claim_next()
            except Exception as exc:
                log.error("cannot reach Supabase: %s", str(exc)[:200])
                if once:
                    raise
                self._stop.wait(self.s.poll_seconds * 3)
                continue
            if call is None:
                if once:
                    return
                self._stop.wait(self.s.poll_seconds)
                continue
            log.info("picked up %s (attempt %s)", call["file_name"], call.get("attempts"))
            self.process(call)

    def run(self, once: bool = False) -> None:
        try:
            n = self.db.requeue_stale(self.s.stale_minutes)
            if n:
                log.warning("%d call(s) stuck in 'processing' were put back in the queue", n)
        except Exception as exc:
            log.error("could not requeue stale calls: %s", str(exc)[:200])
        threads = [threading.Thread(target=self._loop, args=(once,), daemon=True, name=f"worker-{i}")
                   for i in range(max(self.s.workers, 1))]
        for t in threads:
            t.start()
        try:
            last_stale = time.monotonic()
            while any(t.is_alive() for t in threads):
                for t in threads:
                    t.join(timeout=1)
                if not once and time.monotonic() - last_stale > 300:
                    last_stale = time.monotonic()
                    try:
                        self.db.requeue_stale(self.s.stale_minutes)
                    except Exception as exc:
                        log.error("could not requeue stale calls: %s", str(exc)[:200])
        except KeyboardInterrupt:
            log.info("stopping: finishing the calls in progress (Ctrl+C again to force)")
            self._stop.set()
            for t in threads:
                t.join()
