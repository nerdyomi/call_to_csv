"""Key facts: the fields that matter for the loan decision, checked by a second, independent listen.

Flow for one call:
  1. the normal extraction (worker) fills the whole form;
  2. `check()` listens to the recording AGAIN for only the key facts of this loan type. It does not see the first
     answers, so the two listens are independent;
  3. `reconcile()` compares them. Each fact ends in exactly one state:
       found      - both listens agree (or only one was needed and it is clear)
       verify     - the farmer was asked and answered but the answer is unclear, the two listens disagree, or the
                    second listen could not confirm the first. The best guess is shown, clearly marked.
       not_found  - never discussed
     Facts the form would not have asked for this call (its "ask only if" rules) are not applicable and not counted.
  4. totals (yearly income, income minus expenses, land in decimals) are calculated by code, never by the AI.
"""
from __future__ import annotations

import logging
import re
from dataclasses import dataclass
from pathlib import Path

import yaml

from .normalize import _normalize_value, parse_number
from .rules import Visibility, derive_land, to_answers
from .schema import Field, Schema

log = logging.getLogger(__name__)

FOUND, VERIFY, NOT_FOUND = "found", "verify", "not_found"
_RANK = {FOUND: 0, VERIFY: 1, NOT_FOUND: 2}
UNITS = ("decimal", "katha", "bigha", "acre", "kora", "don", "kani", "gonda")

INSTRUCTION = (
    "Listen to the attached CEX call recording and answer ONLY the key questions listed in the instructions. "
    "Return only the JSON object described by the response schema."
)


@dataclass(frozen=True)
class Fact:
    key: str
    label: str
    group: str
    kind: str = "form"          # form | extra | calc | support (asked and used for calculations, never shown)


# ------------------------------------------------------------------------------------------------ config
def load_config(path: Path) -> dict:
    return yaml.safe_load(Path(path).read_text(encoding="utf-8"))


def loan_type_info(cfg: dict, code: str | None) -> dict | None:
    return (cfg.get("loan_types") or {}).get(code or "")


def facts_for(cfg: dict, schema: Schema, loan_type: str | None, unit: str | None = None) -> list[Fact]:
    """The facts for one loan type, in display order. Support questions are added after them."""
    info = loan_type_info(cfg, loan_type)
    # loan type unknown: ask for every type's questions; the form's own rules hide the ones that do not apply
    items = [info["item"]] if info else [i["item"] for i in cfg["loan_types"].values()]
    extra_sets = [info["extras"]] if info else list(dict.fromkeys(i["extras"] for i in cfg["loan_types"].values()))
    facts: list[Fact] = []
    for group in cfg["groups"]:
        for spec in (cfg["base"].get(group) or []):
            if spec["key"] == "ITEM":
                for key in dict.fromkeys(i for i in items if i):
                    facts.append(Fact(key, spec["label"], group, spec.get("kind", "form")))
                continue
            facts.append(Fact(spec["key"], spec["label"], group, spec.get("kind", "form")))
        if group == "This loan's farming":
            for name in extra_sets:
                for spec in cfg["extras"].get(name, []):
                    facts.append(Fact(spec["key"], spec["label"], group, spec.get("kind", "form")))
        if group == "Other farming":
            for crop in cfg.get("other_crops") or []:
                for q, label in (cfg.get("other_crop_questions") or {}).items():
                    facts.append(Fact(f"{crop}_{q}", f"{crop.capitalize()}: {label}", group))
    keep = [f for f in facts if f.kind != "form" or f.key in schema.by_name]
    for f in facts:
        if f not in keep:
            log.warning("key fact %s is not a question of form version %s; skipped", f.key, schema.form_version)
    # inputs of the land calculation: the conversion and the amounts of the unit(s) in question
    units = [unit] if unit in UNITS else list(UNITS)
    support = []
    for u in units:
        for k in ([] if u == "decimal" else [f"decimals_per_{u}"]) + [f"{u}_own", f"{u}_lease_mortgage"]:
            if k in schema.by_name:
                support.append(Fact(k, k, "Land", "support"))
    return keep + support


# ------------------------------------------------------------------------------------------------ prompt
def build_prompt(base_text: str, cfg: dict, schema: Schema, facts: list[Fact]) -> str:
    lines: list[str] = []
    group = None
    for f in facts:
        if f.kind == "calc":
            continue                      # calculated by code, not asked
        if f.group != group:
            group = f.group
            lines.append(f"\n## {group}")
        if f.kind == "extra":
            lines.append(f"- `{f.key}` [number] {cfg['extra_questions'][f.key].strip()}")
            continue
        q: Field = schema.by_name[f.key]
        bits = [f"`{q.name}` [{q.type}] {q.label}".rstrip()]
        if q.options:
            bits.append("options: " + ", ".join(f"{c}={l}" for c, l in q.options))
        from .schema import describe_condition
        cond = describe_condition(q.visible_when)
        if cond:
            bits.append(f"ask only if: {cond}")
        if q.description:
            bits.append(f"note: {q.description}")
        lines.append("- " + " | ".join(bits))
    return f"{base_text.strip()}\n\n# THE KEY QUESTIONS (version {schema.form_version})\n" + "\n".join(lines).strip() + "\n"


def build_response_schema(facts: list[Fact]) -> dict:
    keys = [f.key for f in facts if f.kind != "calc"]
    return {
        "type": "object",
        "properties": {
            "facts": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "key": {"type": "string", "enum": keys},
                        "asked": {"type": "boolean"},
                        "state": {"type": "string", "enum": [FOUND, VERIFY, NOT_FOUND]},
                        "value": {"type": "string"},
                        "evidence": {"type": "string"},
                        "timestamp": {"type": "string"},
                    },
                    "required": ["key", "asked", "state", "value", "evidence", "timestamp"],
                },
            },
        },
        "required": ["facts"],
    }


# ------------------------------------------------------------------------------------------------ compare
def _tokens(s: str) -> set[str]:
    return set(re.findall(r"\w+", s.lower()))


def _same(f: Field | None, a: str, b: str) -> bool:
    if f is None or f.type == "text":
        return a.strip().lower() == b.strip().lower() or bool(_tokens(a) & _tokens(b))
    if f.type == "number":
        try:
            return abs(float(a) - float(b)) < 1e-9
        except ValueError:
            return a == b
    if f.type == "multi":
        return {x.strip() for x in a.split(",") if x.strip()} == {x.strip() for x in b.split(",") if x.strip()}
    return a.strip() == b.strip()


def _norm2(f: Field | None, key: str, raw: str) -> tuple[str | None, str]:
    """(clean value or None, problem). Extras are plain yearly BDT numbers."""
    raw = (raw or "").strip()
    if not raw:
        return None, ""
    if f is None:
        n = parse_number(raw)
        return (n, "") if n is not None else (None, f"not a number: {raw!r}")
    v, problem = _normalize_value(f, raw, True)
    return v, problem or ""


def _worst(states: list[str]) -> str:
    return max(states, key=lambda s: _RANK[s]) if states else NOT_FOUND


def _fmt_ts(ts: str) -> str:
    from .normalize import format_ts
    return format_ts(ts or "")


def reconcile(cfg: dict, schema: Schema, facts: list[Fact], values: dict[str, str], evidence: dict[str, dict],
              items: list[dict] | None, second_check: str = "ok") -> dict:
    """Combine the first extraction (`values`, `evidence`) with the second listen (`items`) into key-fact states.

    Returns {"facts": [...], "counts": {...}, "second_check": ..., "fields_patch": {key: {"value", "evidence"}}}.
    `second_check` is "ok", "failed" or "skipped"; when it is not "ok" the first extraction stands alone.
    """
    second = {}
    for it in items or []:
        second[it.get("key", "")] = it          # a repeated key: the last one wins
    out: dict[str, dict] = {}
    for f in facts:
        if f.kind == "calc":
            continue
        q = schema.by_name.get(f.key) if f.kind != "extra" else None
        p1 = values.get(f.key) if f.kind in ("form", "support") else None
        ev1 = evidence.get(f.key) or {}
        it = second.get(f.key) if second_check == "ok" else None
        state, value, note, ev, ts = NOT_FOUND, "", "", "", ""
        first_val = p1
        if second_check != "ok":
            if p1:
                state, value, ev, ts = FOUND, p1, ev1.get("evidence", ""), ev1.get("timestamp", "")
                if ev1.get("confidence") == "low":
                    state, note = VERIFY, "the AI itself was unsure"
        else:
            st = (it or {}).get("state", NOT_FOUND)
            v2, problem = _norm2(q, f.key, (it or {}).get("value", ""))
            asked = bool((it or {}).get("asked"))
            ev2, ts2 = (it or {}).get("evidence", ""), _fmt_ts((it or {}).get("timestamp", ""))
            if st == FOUND and v2:
                if p1 is None or _same(q, p1, v2):
                    state, value, ev, ts = FOUND, v2, ev2, ts2
                else:
                    state, value, ev, ts = VERIFY, v2, ev2, ts2
                    note = f"the first listen heard {p1!r}, the second heard {v2!r}"
            elif st == FOUND:                               # said "found" but gave nothing usable
                state, value, ev, ts, note = VERIFY, (it or {}).get("value", ""), ev2, ts2, problem or "answer could not be read"
            elif st == VERIFY and asked:
                guess = v2 or p1 or (it or {}).get("value", "")
                state, value, ev, ts = VERIFY, guess, ev2 or ev1.get("evidence", ""), ts2 or ev1.get("timestamp", "")
                note = "asked and answered, but the answer is not clear"
            elif p1:                                        # second listen found nothing, first listen had an answer
                state, value, ev, ts = VERIFY, p1, ev1.get("evidence", ""), ev1.get("timestamp", "")
                note = "the second listen could not confirm this"
            # else: not found
        out[f.key] = {"key": f.key, "label": f.label, "group": f.group, "kind": f.kind, "state": state,
                      "value": value, "evidence": ev, "timestamp": ts, "note": note,
                      "first": first_val if first_val and first_val != value else None}

    merged = dict(values)
    for k, d in out.items():
        if d["value"] and d["state"] in (FOUND, VERIFY):
            merged[k] = d["value"]

    # ---- calculated facts (never the AI)
    def state_of(k: str) -> str:
        return out[k]["state"] if k in out else (FOUND if values.get(k) else NOT_FOUND)

    calc: dict[str, dict] = {}
    land, why = derive_land({k: v for k, v in merged.items() if v})
    unit = (merged.get("farmland") or "").strip()
    for key, kind in (("calc_land_own_decimals", "own"), ("calc_land_lease_decimals", "lease_mortgage")):
        if key in land:
            used = ["farmland", f"{unit}_{kind}"] + ([] if unit == "decimal" else [f"decimals_per_{unit}"])
            calc[key] = {"state": _worst([state_of(k) for k in used]), "value": land[key], "evidence": why[key]}
    inc = {k: out[k] for k in ("farmer_income_yearly", "spouse_income_yearly", "family_income_yearly") if k in out and out[k]["value"]}
    by_source = {k: d for k, d in out.items() if k.startswith("income_from_") and d["value"] and parse_number(d["value"])}
    total = None
    if inc:
        used, label = inc, "farmer + spouse + family"
    elif by_source:
        used, label = by_source, "sum of the income sources"
    else:
        used, label = {}, ""
    if used:
        nums = [float(parse_number(d["value"])) for d in used.values() if parse_number(d["value"])]
        total = sum(nums)
        parts = " + ".join(f"{float(parse_number(d['value'])):g}" for d in used.values() if parse_number(d["value"]))
        extra = ""
        if inc and by_source:
            extra = f" (income by source was also stated, {sum(float(parse_number(d['value'])) for d in by_source.values()):g}; not added, to avoid counting twice)"
        calc["total_income_yearly"] = {
            "state": _worst([d["state"] for d in used.values()]), "value": f"{total:g}",
            "evidence": f"{label}: {parts} = {total:g}{extra}",
        }
    exp = out.get("monthly_expenses")
    if total is not None and exp and exp["value"] and parse_number(exp["value"]):
        net = total - 12 * float(parse_number(exp["value"]))
        calc["income_minus_expenses_yearly"] = {
            "state": _worst([calc["total_income_yearly"]["state"], exp["state"]]), "value": f"{net:g}",
            "evidence": f"{total:g} - 12 x {float(parse_number(exp['value'])):g} = {net:g}",
        }
    for f in facts:
        if f.kind == "calc":
            c = calc.get(f.key)
            out[f.key] = {"key": f.key, "label": f.label, "group": f.group, "kind": "calc",
                          "state": c["state"] if c else NOT_FOUND, "value": c["value"] if c else "",
                          "evidence": c["evidence"] if c else "", "timestamp": "",
                          "note": "includes an unverified amount" if c and c["state"] == VERIFY else "", "first": None}

    # ---- which facts would the form have asked? (not applicable ones are removed, not counted)
    vis = Visibility(schema, to_answers({k: v for k, v in merged.items() if v}, schema))
    shown: list[dict] = []
    for f in facts:
        d = out.get(f.key)
        if d is None or f.kind == "support":
            continue
        if f.kind == "form":
            v = vis.visible(f.key)
            # hidden by the form's rules; or its gate question was never answered and it has no answer of its own
            # (the gate itself is counted as missing, so its dependants are not counted again)
            if v is False or (v is None and d["state"] == NOT_FOUND):
                continue
        shown.append(d)
    counts = {s: sum(1 for d in shown if d["state"] == s) for s in (FOUND, VERIFY, NOT_FOUND)}
    counts["total"] = len(shown)

    # ---- fill-ins for the Fields tab: extras, and answers only the second listen found
    patch: dict[str, dict] = {}
    for f in facts:
        d = out.get(f.key)
        if not d or d["state"] != FOUND or not d["value"]:
            continue
        if f.kind == "extra" or (f.kind in ("form", "support") and not values.get(f.key) and vis.visible(f.key) is not False):
            patch[f.key] = {"value": d["value"], "evidence": {"value": d["value"], "confidence": "medium",
                            "evidence": (d["evidence"] or "") + " (second listen)", "timestamp": d["timestamp"]}}
    return {"facts": shown, "counts": counts, "second_check": second_check, "fields_patch": patch}


# ------------------------------------------------------------------------------------------------ run
def check(extractor, rec, cfg: dict, schema: Schema, base_prompt: str, values: dict[str, str], evidence: dict[str, dict],
          models: list[str] | None = None, should_stop=None, on_status=None, skip: bool = False) -> dict:
    """Second, independent listen for the key facts of this call's loan type, then reconcile.

    Never raises for a Gemini problem (the call still finishes; the result says the second check did not run).
    A user's Stop (Cancelled) is passed on.
    """
    from .gemini_client import Cancelled

    loan_type = values.get("project_sub_type")
    info = loan_type_info(cfg, loan_type)
    unit = (values.get("farmland") or "").strip() or None
    facts = facts_for(cfg, schema, loan_type if info else None, unit)
    try:
        if skip:   # switched off: no second request, the first listen stands alone
            out = reconcile(cfg, schema, facts, values, evidence, None, "skipped")
            out["usage"] = None
        else:
            res = extractor.extract(rec, INSTRUCTION, models=models, should_stop=should_stop, on_status=on_status,
                                    system_prompt=build_prompt(base_prompt, cfg, schema, facts),
                                    response_schema=build_response_schema(facts))
            items = (res.data or {}).get("facts") or []
            out = reconcile(cfg, schema, facts, values, evidence, items, "ok")
            out["model"], out["usage"] = res.model, res.usage
    except Cancelled:
        raise
    except Exception as exc:
        log.warning("%s: second check of the key facts did not run: %s", getattr(rec, "name", "?"), str(exc)[:200])
        out = reconcile(cfg, schema, facts, values, evidence, None, "failed")
        out["error"] = str(exc)[:300]
    if not info:   # the first listen did not settle it: take it from the check
        got = next((d["value"] for d in out["facts"] if d["key"] == "project_sub_type" and d["state"] != NOT_FOUND), None)
        loan_type, info = (got, loan_type_info(cfg, got)) if loan_type_info(cfg, got) else (None, None)
    out["loan_type"] = loan_type if info else None
    out["loan_type_name"] = info["name"] if info else None
    out["note"] = "" if info else "The loan type could not be made out from the call, so facts for every loan type were checked and only those that apply are shown."
    return out
