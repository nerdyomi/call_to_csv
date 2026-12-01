"""Spreading calls over keys, Stop, and time limits."""
import threading
from dataclasses import replace

import httpx
import pytest

from call_pipeline import audio
from call_pipeline.config import load_settings
from call_pipeline.gemini_client import CallTimedOut, Cancelled, GeminiExtractor, classify


class _Resp:
    usage_metadata = None
    text = '{"fields": [], "call_assessment": {}, "notes": "", "eng_notes": "", "warnings": []}'


class Client:
    def __init__(self, fn):
        outer = self
        self.calls = []

        class Models:
            def generate_content(self, model, contents, config):
                outer.calls.append(model)
                return fn(model)
        self.models = Models()


def _ex(tmp_path, clients, **kw):
    f = tmp_path / "a.mp3"
    f.write_bytes(b"x")
    s = replace(load_settings(require_key=False), requests_per_minute=60000, retry_base_seconds=0, max_retries=0,
                api_keys=tuple(f"key-{i}" for i in range(len(clients))), model="m1", fallback_models=(), **kw)
    return GeminiExtractor(s, "sys", {"type": "object"}, clients=clients), audio.Recording(f)


def test_two_calls_at_the_same_time_start_on_different_keys(tmp_path):
    gate, started = threading.Event(), threading.Barrier(2, timeout=5)

    def slow(model):
        started.wait()          # both requests are running at once
        gate.wait(5)
        return _Resp()
    c1, c2 = Client(slow), Client(slow)
    ex, rec = _ex(tmp_path, [c1, c2])
    out = []
    threads = [threading.Thread(target=lambda: out.append(ex.extract(rec, "go").key_tail)) for _ in range(2)]
    for t in threads:
        t.start()
    gate.set()
    for t in threads:
        t.join(10)
    assert sorted(out) == ["ey-0", "ey-1"] and len(c1.calls) == len(c2.calls) == 1


def test_a_free_key_is_preferred_and_released_afterwards(tmp_path):
    c1, c2 = Client(lambda m: _Resp()), Client(lambda m: _Resp())
    ex, rec = _ex(tmp_path, [c1, c2])
    assert ex.extract(rec, "go").key_tail == "ey-0"
    assert ex.extract(rec, "go").key_tail == "ey-0"      # nothing running: lowest number again
    assert ex._inflight == [0, 0]


def test_stop_ends_the_call_without_trying_more_keys(tmp_path):
    from google.genai import errors
    busy = errors.ServerError(503, {"error": {"code": 503, "message": "overloaded", "status": "UNAVAILABLE"}})

    def fail(m):
        raise busy
    c1, c2 = Client(fail), Client(fail)
    ex, rec = _ex(tmp_path, [c1, c2])
    asked = {"n": 0}

    def should_stop():
        asked["n"] += 1
        return asked["n"] > 2      # the user presses Stop after the first key failed
    with pytest.raises(Cancelled):
        ex.extract(rec, "go", should_stop=should_stop)
    assert len(c1.calls) == 1 and len(c2.calls) == 0
    assert ex._inflight == [0, 0]


def test_call_time_limit_gives_up_with_a_clear_reason(tmp_path):
    from google.genai import errors
    busy = errors.ServerError(503, {"error": {"code": 503, "message": "overloaded", "status": "UNAVAILABLE"}})

    def slow_fail(m):
        import time
        time.sleep(0.05)       # longer than the limit below
        raise busy
    c2 = Client(slow_fail)
    ex, rec = _ex(tmp_path, [Client(slow_fail), c2], call_time_limit_minutes=0.0005)   # 30 ms
    with pytest.raises(CallTimedOut, match="Gave up after .* minutes.*overloaded"):
        ex.extract(rec, "go")
    assert c2.calls == []      # gave up instead of trying the next key


def test_a_request_timeout_moves_on_to_the_next_key():
    assert classify(httpx.ReadTimeout("no data"), 1)[0] == "retry"
    assert classify(httpx.ConnectError("reset"), 1)[0] == "retry"


def test_worker_discards_a_result_when_stop_was_pressed(tmp_path):
    from call_pipeline.worker import Worker

    class Db:
        def __init__(self):
            self.saved, self.updates = [], []

        def download(self, path):
            return b"ID3fake"

        def update_call(self, cid, patch):
            self.updates.append(patch)

        def save_result(self, payload):
            self.saved.append(payload)

        def select(self, table, query):
            return [{"status": "uploaded", "attempts": 1}]   # the user pressed Stop

    class Ex:
        def extract(self, rec, instruction, **kw):
            from call_pipeline.gemini_client import GeminiResult
            return GeminiResult({"fields": [], "transcript": [], "call_assessment": {}, "notes": "", "eng_notes": "", "warnings": []})

    s = load_settings(require_key=False)
    from call_pipeline.schema import load_schema
    db = Db()
    w = Worker(db, lambda: Ex(), load_schema(s.schema_path), s)
    call = {"id": "c1", "file_name": "a.mp3", "storage_path": "x/a.mp3", "attempts": 1, "duration_seconds": 10}
    assert w.process(call) == "stopped"
    assert db.saved == [] and not any(u.get("status") == "done" for u in db.updates)
