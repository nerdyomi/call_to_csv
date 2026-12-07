"""Thin wrapper around google-genai: upload/inline audio, throttle, retry, parse JSON.

Failover: every (model, API key) pair is tried in order - first the main model on each key,
then each fallback model on each key. A pair is dropped for the rest of the run when its daily
quota is used up, its key is rejected, or the model is unavailable. Overload errors (503) are
retried briefly and then the next pair is tried, without dropping anything.
"""
from __future__ import annotations

import json
import logging
import re
import threading
import time
from types import SimpleNamespace
from dataclasses import dataclass, field

import httpx
from google import genai
from google.genai import errors, types

from .audio import Recording
from .config import Settings

log = logging.getLogger(__name__)

MAX_RETRY_WAIT = 120  # seconds; a longer server-side wait means a daily quota, which retrying cannot fix


class RateLimiter:
    """Spaces calls so that at most `rpm` start per minute, across all threads."""

    def __init__(self, rpm: int):
        self.interval = 60.0 / max(rpm, 1)
        self._next = 0.0
        self._lock = threading.Lock()

    def wait(self) -> None:
        with self._lock:
            now = time.monotonic()
            start = max(now, self._next)
            self._next = start + self.interval
        if start > now:
            time.sleep(start - now)


@dataclass
class GeminiResult:
    data: dict
    usage: dict = field(default_factory=dict)
    model: str = ""
    key_tail: str = ""   # last 4 characters of the API key that served the call (never the whole key)


class QuotaExhausted(RuntimeError):
    """Every key/model combination is unusable for now (daily quota, rejected key, model gone)."""


class Cancelled(RuntimeError):
    """The user pressed Stop on the website (or the call was otherwise taken away from this worker)."""


class CallTimedOut(RuntimeError):
    """The call went over its overall time limit while Google kept failing."""


def _retry_delay(exc: Exception, default: float) -> float:
    """Honour 'retry in 12.3s' hints from 429 responses ('1h2m3.4s' forms are converted too)."""
    m = re.search(r"retry in\s+((?:\d+(?:\.\d+)?[hms])+)", str(exc), re.I)
    if not m:
        m = re.search(r"retryDelay\D{0,6}((?:\d+(?:\.\d+)?[hms])+)", str(exc), re.I)
    if not m:
        return default
    secs = sum(float(n) * {"h": 3600, "m": 60, "s": 1}[u.lower()] for n, u in re.findall(r"(\d+(?:\.\d+)?)([hms])", m.group(1)))
    return secs + 1


def classify(exc: Exception, default_delay: float) -> tuple[str, float]:
    """What to do after an error.

    retry  - temporary; try the same key+model again after the returned delay
    quota  - this key+model has no allowance left for hours: drop the pair
    key    - this API key is rejected / not allowed: drop the key (all models)
    model  - model not available to this key: drop the pair
    fatal  - our request is wrong: do not retry anywhere
    """
    if isinstance(exc, errors.APIError):
        code, text = exc.code, str(exc)
        if code == 429:
            delay = _retry_delay(exc, default_delay)
            return ("quota", delay) if delay > MAX_RETRY_WAIT else ("retry", delay)
        if code in (408, 500, 502, 503, 504):
            return "retry", default_delay
        if code in (401, 403) or (code == 400 and re.search(r"API[_ ]KEY", text, re.I)):
            return "key", 0
        if code == 404:
            return "model", 0
        return "fatal", 0
    if isinstance(exc, (ConnectionError, TimeoutError, json.JSONDecodeError, httpx.TransportError)):
        return "retry", default_delay   # includes our own request time limit (httpx timeouts) and dropped connections
    return "fatal", 0


def _usage_dict(resp) -> dict:
    """Token counts for cost tracking. Field names differ between SDK versions, so be defensive:
    a usage-parsing problem must never lose an extraction."""
    try:
        u = resp.usage_metadata
        if u is None:
            return {}
        g = lambda *names: next((getattr(u, n) for n in names if getattr(u, n, None) is not None), 0)
        audio = 0
        for d in getattr(u, "prompt_tokens_details", None) or []:
            if str(getattr(d, "modality", "")).upper().endswith("AUDIO"):
                audio += d.token_count or 0
        return {
            "prompt_tokens": g("prompt_token_count"),
            "audio_prompt_tokens": audio,
            "output_tokens": g("response_token_count", "candidates_token_count"),
            "thought_tokens": g("thoughts_token_count"),
            "total_tokens": g("total_token_count"),
        }
    except Exception:
        log.warning("could not read usage metadata", exc_info=True)
        return {}


class GeminiExtractor:
    def __init__(self, settings: Settings, system_prompt: str, response_schema: dict,
                 clients: list | None = None, client=None, on_event=None):
        """`clients` (one per API key, same order) lets tests inject fakes; normally built from settings.
        `on_event(key_index, model, kind, detail, tokens)` reports every outcome (used by the API status page)."""
        self.s = settings
        self.on_event = on_event
        self.system_prompt = system_prompt
        self.response_schema = response_schema
        provided = clients if clients is not None else ([client] if client is not None else None)
        if provided is not None:
            self.clients = list(provided)
            keys = list(settings.api_keys)
            self.tails = [keys[i][-4:] if i < len(keys) else f"fake{i}" for i in range(len(provided))]
        else:
            # a request that receives nothing for this long is abandoned and the next key is tried
            opts = types.HttpOptions(timeout=int(settings.request_timeout_seconds * 1000))
            self.clients = [genai.Client(api_key=k, http_options=opts) for k in settings.api_keys]
            self.tails = [k[-4:] for k in settings.api_keys]
        self.limiters = [RateLimiter(settings.requests_per_minute) for _ in self.clients]
        self.models = list(settings.models)
        self._dead_pairs: dict[tuple[str, int], str] = {}
        self._dead_keys: dict[int, str] = {}
        self._lock = threading.Lock()
        self._uploads: dict = {}
        self._inflight = [0] * len(self.clients)   # requests running right now, per key (spreads parallel calls)

    # ---- availability bookkeeping ------------------------------------------------------------
    def _available(self, models: list[str] | None = None) -> list[tuple[str, int]]:
        with self._lock:
            return [(m, k) for m in (models or self.models) for k in range(len(self.clients))
                    if k not in self._dead_keys and (m, k) not in self._dead_pairs]

    def _pick_key(self, model: str, tried: set[int]) -> int | None:
        """The usable key with the fewest requests running right now (ties: lowest number), reserved for the caller.
        Two calls evaluated at the same time therefore start on different keys."""
        with self._lock:
            free = [k for k in range(len(self.clients))
                    if k not in tried and k not in self._dead_keys and (model, k) not in self._dead_pairs]
            if not free:
                return None
            k = min(free, key=lambda i: (self._inflight[i], i))
            self._inflight[k] += 1
            return k

    def _release(self, k: int) -> None:
        with self._lock:
            self._inflight[k] -= 1

    @property
    def quota_exhausted(self) -> str | None:
        """Non-empty text once nothing is usable any more (stops the rest of the batch)."""
        if self._available():
            return None
        with self._lock:
            why = [f"key ...{self.tails[k]}: {r}" for k, r in self._dead_keys.items()]
            why += [f"{m} on key ...{self.tails[k]}: {r}" for (m, k), r in self._dead_pairs.items()]
        return "no usable Gemini key/model left - " + "; ".join(why)

    _STATUS = {"retry": "busy", "quota": "quota", "key": "key_rejected", "model": "unavailable"}

    def _emit(self, k: int, model: str, kind: str, exc: Exception | None = None, tokens: int = 0) -> None:
        """Tell the status page what happened; reporting must never break an extraction."""
        if not self.on_event:
            return
        try:
            self.on_event(k, "*" if kind == "key" else model, self._STATUS.get(kind, kind),
                          str(exc)[:160].strip() if exc else "", tokens)
        except Exception:
            log.debug("status event failed", exc_info=True)

    @staticmethod
    def _status(cb, kind: str, k: int, model: str, attempt: int) -> None:
        if cb:
            try:
                cb(kind, k + 1, model, attempt + 1)
            except Exception:   # a status display must never break an extraction
                log.debug("status callback failed", exc_info=True)

    def _drop(self, kind: str, model: str, k: int, exc: Exception) -> None:
        reason = f"{kind} ({str(exc)[:110].strip()})"
        with self._lock:
            if kind == "key":
                self._dead_keys[k] = reason
            else:
                self._dead_pairs[(model, k)] = reason
        log.warning("dropping %s on key ...%s for this run: %s",
                    "key" if kind == "key" else model, self.tails[k], reason)

    # ---- request building --------------------------------------------------------------------
    def _config(self, system_prompt: str | None = None, response_schema: dict | None = None) -> types.GenerateContentConfig:
        kwargs = dict(
            system_instruction=system_prompt or self.system_prompt,
            temperature=self.s.temperature,
            response_mime_type="application/json",
            response_json_schema=response_schema or self.response_schema,
        )
        if self.s.thinking_budget is not None:
            kwargs["thinking_config"] = types.ThinkingConfig(thinking_budget=int(self.s.thinking_budget))
        return types.GenerateContentConfig(**kwargs)

    def _audio_part(self, rec: Recording, k: int, uploads: dict):
        """Inline bytes for normal files; big files are uploaded once per key (uploads belong to one key)."""
        if rec.size <= self.s.inline_limit_bytes:
            return types.Part.from_bytes(data=rec.path.read_bytes(), mime_type=rec.mime_type)
        if k not in uploads:
            client = self.clients[k]
            up = client.files.upload(file=str(rec.path), config=types.UploadFileConfig(mime_type=rec.mime_type))
            while up.state and up.state.name == "PROCESSING":
                time.sleep(2)
                up = client.files.get(name=up.name)
            if up.state and up.state.name == "FAILED":
                raise RuntimeError(f"Gemini failed to process uploaded audio {rec.name}")
            uploads[k] = up
        up = uploads[k]
        return types.Part.from_uri(file_uri=up.uri, mime_type=rec.mime_type)

    # ---- the call ----------------------------------------------------------------------------
    def _generate(self, k: int, model: str, part, instruction: str, on_progress, stop_check, cfg=None):
        client, cfg = self.clients[k], cfg or self._config()
        if on_progress is None:
            return client.models.generate_content(model=model, contents=[part, instruction], config=cfg)
        text, usage = "", None
        for chunk in client.models.generate_content_stream(model=model, contents=[part, instruction], config=cfg):
            stop_check()
            piece = chunk.text
            if piece:
                text += piece
                try:
                    on_progress(text)
                except Exception:  # progress display must never break an extraction
                    log.debug("progress callback failed", exc_info=True)
            if getattr(chunk, "usage_metadata", None):
                usage = chunk.usage_metadata
        return SimpleNamespace(text=text, usage_metadata=usage)

    def extract(self, rec: Recording, instruction: str, on_progress=None, models: list[str] | None = None,
                on_status=None, should_stop=None, system_prompt: str | None = None,
                response_schema: dict | None = None) -> GeminiResult:
        """`on_progress(text_so_far)`: when given, the answer is streamed and the callback sees the growing JSON text.
        `models`: use only these models (a model picked on the website) instead of the main model + backups.
        `on_status(kind, slot, model, attempt)`: kind is 'trying' (request sent) or 'busy' (Google overloaded, will retry).
        `should_stop()`: returns True when the user pressed Stop; raises Cancelled at the next check.
        `system_prompt` / `response_schema`: use these instead of the form extraction's (the key-facts check).
        The whole call gives up (CallTimedOut) after settings.call_time_limit_minutes."""
        uploads: dict[int, object] = {}
        last: Exception | None = None
        cfg = self._config(system_prompt, response_schema)
        limit = self.s.call_time_limit_minutes * 60
        deadline = time.monotonic() + limit if limit > 0 else None

        def stop_check() -> None:
            if should_stop is not None:
                try:
                    stop = should_stop()
                except Exception:   # a failed check never stops a call
                    stop = False
                if stop:
                    raise Cancelled(f"{rec.name}: stopped")
            if deadline is not None and time.monotonic() > deadline:
                why = f" Last error: {str(last)[:200]}" if last else ""
                raise CallTimedOut(f"Gave up after {self.s.call_time_limit_minutes:g} minutes: Google did not "
                                   f"answer in time on any key/model.{why}")

        def pause(seconds: float) -> None:
            end = time.monotonic() + seconds
            while time.monotonic() < end:
                stop_check()
                time.sleep(min(1.0, max(0.0, end - time.monotonic())))

        try:
            model_list = list(models or self.models)
            for model in model_list:
                tried: set[int] = set()
                overloaded = 0   # keys that stayed "busy" on this model: Google is overloaded, not this key
                while True:
                    stop_check()
                    if overloaded >= 2 and len(model_list) > 1:
                        log.warning("%s: %s is busy on %d keys; moving on to the next model", rec.name, model, overloaded)
                        break
                    k = self._pick_key(model, tried)
                    if k is None:
                        break
                    tried.add(k)
                    try:
                        try:
                            part = self._audio_part(rec, k, uploads)
                        except Exception as exc:
                            kind, _ = classify(exc, 0)
                            if kind == "fatal":
                                raise
                            last = exc
                            self._emit(k, model, kind, exc)
                            if kind != "retry":
                                self._drop(kind, model, k, exc)
                            continue
                        for attempt in range(self.s.max_retries + 1):
                            stop_check()
                            self.limiters[k].wait()
                            self._status(on_status, "trying", k, model, attempt)
                            try:
                                resp = self._generate(k, model, part, instruction, on_progress, stop_check, cfg)
                                text = resp.text
                                if not text:
                                    raise json.JSONDecodeError("empty response (blocked or truncated)", "", 0)
                                usage = _usage_dict(resp)
                                result = GeminiResult(json.loads(text), usage, model, self.tails[k])
                                self._emit(k, model, "ok", tokens=usage.get("total_tokens") or 0)
                                return result
                            except (Cancelled, CallTimedOut):
                                raise
                            except Exception as exc:
                                last = exc
                                kind, delay = classify(exc, self.s.retry_base_seconds * 2 ** attempt)
                                if kind == "fatal":
                                    raise
                                self._emit(k, model, kind, exc)
                                if kind == "retry":
                                    self._status(on_status, "busy", k, model, attempt)
                                if kind != "retry":
                                    self._drop(kind, model, k, exc)
                                    break
                                if attempt == self.s.max_retries:
                                    overloaded += 1
                                    log.warning("%s: %s on key ...%s still failing (%s); trying next",
                                                rec.name, model, self.tails[k], str(exc)[:100])
                                    break
                                log.warning("%s: %s key ...%s attempt %d failed (%s); retrying in %.0fs",
                                            rec.name, model, self.tails[k], attempt + 1, str(exc)[:100], delay)
                                pause(delay)
                    finally:
                        self._release(k)
        finally:
            for k, up in uploads.items():
                try:
                    self.clients[k].files.delete(name=up.name)
                except Exception:  # best effort; files expire on their own after 48h
                    log.warning("could not delete uploaded file for %s", rec.name)
        if models:   # the user picked this model: say so instead of quietly using another one
            why = f": {str(last)[:200]}" if last else ""
            raise RuntimeError(f"The chosen model ({', '.join(models)}) could not be used on any API key{why}. Try Auto or another model.")
        stop = self.quota_exhausted
        if stop:
            raise QuotaExhausted(stop)
        raise last if last else RuntimeError("no Gemini key configured")
