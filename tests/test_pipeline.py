import csv
import json
import shutil
from dataclasses import replace
from pathlib import Path

import pytest

from call_pipeline import audio, pipeline
from call_pipeline.config import PROJECT_ROOT, load_settings
from call_pipeline.gemini_client import GeminiResult
from call_pipeline.normalize import build_row, parse_number
from call_pipeline.prompting import build_response_schema, build_system_prompt
from call_pipeline.schema import load_schema

SAMPLE = PROJECT_ROOT / "reference" / "call record" / "20261025-114133_IFARMERR__4004_01745196254-all.mp3"
REF_HEADER = PROJECT_ROOT / "reference" / "CEX data" / "CEX.csv"


@pytest.fixture(scope="module")
def schema():
    return load_schema(PROJECT_ROOT / "config" / "schema.yaml")


def test_schema_is_built_from_the_real_form(schema):
    q = {f.name: f for f in schema.question_fields}
    assert schema.form_version == "66" and len(q) == 171 and "loan_id" not in q      # loan_id comes from the system
    assert schema.by_name["loan_id"].source == "manifest"
    cols = schema.columns
    assert cols[0] == "Call ID" and cols.index("Notes") < cols.index("project_sub_type") < cols.index("how_do_you_know_the_mf")
    assert cols[-1] == "eng_notes" and "calc_land_total_decimals" in cols and cols.index("calc_land_total_decimals") > cols.index("monthly_expenses")
    assert q["yield"].type == "number" and q["decimals_per_bigha"].type == "number" and q["bigha_own"].type == "number"
    assert q["income_from_stipend"].type == "number"                  # typed 'text' in the form, forced by overrides
    assert q["farmland"].type == "enum" and ("bigha", "বিঘা") in q["farmland"].options
    assert q["ownership"].type == "multi" and q["loan_access"].type == "enum"
    assert q["vegetable_name"].type == "text" and q["how_do_you_know_the_mf"].type == "text"
    assert q["cow_breed"].visible_when["all"][0] == {"op": "eq", "key": "project_sub_type", "value": "Livestock", "source": "answer"}
    assert q["yield"].description.startswith("Total harvest") and "MAUND" in q["yield"].description


def test_every_dependency_points_at_a_real_question(schema):
    for f in schema.question_fields:
        for mode in ("all", "any"):
            for c in (f.visible_when or {}).get(mode, []):
                assert c["key"] in schema.by_name, f"{f.name} depends on unknown {c['key']}"


def test_response_schema_lists_only_form_questions(schema):
    enum = build_response_schema(schema)["properties"]["fields"]["items"]["properties"]["field"]["enum"]
    assert len(enum) == 171 and "current_landsize" in enum and "decimals_per_bigha" in enum
    assert not {"Call ID", "Notes", "eng_notes", "loan_id", "calc_land_total_decimals"} & set(enum)


def test_system_prompt_carries_the_form(schema):
    p = build_system_prompt(load_settings(require_key=False), schema)
    assert "`farmland` [enum, required] কৃষকের কৃষি জমির পরিমাণ:" in p
    assert "bigha=বিঘা" in p and "ask only if: farmland = bigha" in p
    assert "`decimals_per_bigha`" in p and "ask only if: project_sub_type = Livestock AND item_name_livestock = Cow" in p
    assert "Yield and price are in MAUND" in p and "yield fields are in **kg**" not in p
    assert "Answer with the option **code**" in p and "Follow the form's logic" in p
    assert "Completeness on the questions that matter" in p and "marked `required`" in p


@pytest.mark.parametrize("text,expected", [("40,000", "40000"), ("৫০,০০০", "50000"), ("16.50", "16.5"),
                                           ("40 hajar", None), ("", None)])
def test_parse_number(text, expected):
    assert parse_number(text) == expected


def item(field, value, conf="high"):
    return {"field": field, "value": value, "confidence": conf, "evidence": "q", "timestamp": "00:01"}


def test_build_row_maps_options_applies_rules_and_calculates_land(schema):
    raw = {
        "call_assessment": {"audio_quality": "poor", "is_kyc_call": True, "respondent_is_farmer": "yes", "language_note": ""},
        "fields": [
            item("project_sub_type", "crop-6"), item("item_name_crops", "maize/corn"),
            item("loan_amount", "40,000"), item("loan_amount", "45000"),
            item("farmland", "বিঘা"), item("ownership", "own, লিজ/বর্গা/পত্তন/কর্ড/বন্ধক"),
            item("bigha_own", "4"), item("bigha_lease_mortgage", "২"), item("decimals_per_bigha", "27"),
            item("yield", "lots"), item("agri_machineries", "tractor, spray"),
            item("smartphone_ownership", "both", "low"),
            item("cow_breed", "local"),                       # a cow question on a crop loan: the form would not ask it
            item("Call ID", "x"),
        ],
        "notes": " n ", "eng_notes": "e", "warnings": ["land in bigha"],
    }
    row = build_row(raw, schema)
    v = row.values
    assert v["project_sub_type"] == "Crop-6" and v["item_name_crops"] == "Maize/Corn"        # any casing -> the option code
    assert v["loan_amount"] == "45000"                                                        # last answer wins
    assert v["farmland"] == "bigha" and v["ownership"] == "own, lease_mortgage"               # Bangla label -> code
    assert v["bigha_lease_mortgage"] == "2"                                                   # Bangla digits
    assert "yield" not in v and v["agri_machineries"] == "spray"
    assert "cow_breed" not in v and "cow_breed" not in row.evidence
    assert (v["calc_land_own_decimals"], v["calc_land_lease_decimals"], v["calc_land_total_decimals"]) == ("108", "54", "162")
    assert row.evidence["calc_land_own_decimals"]["confidence"] == "calculated"
    assert "4 bigha x 27" in row.evidence["calc_land_own_decimals"]["evidence"]
    assert v["Notes"] == "n"
    kinds = {(i.field, i.kind) for i in row.issues}
    assert ("loan_amount", "duplicate") in kinds and ("smartphone_ownership", "low_confidence") in kinds
    assert ("yield", "invalid_value") in kinds and ("agri_machineries", "invalid_option") in kinds
    assert ("cow_breed", "not_applicable") in kinds and ("Call ID", "not_in_schema") in kinds
    assert any(i.kind == "missing_required" for i in row.issues)
    assert any(i.detail == "poor audio quality" for i in row.issues)


# ---- the form's "ask only if" rules ----

def _vis(schema, answers):
    from call_pipeline.rules import Visibility, to_answers
    return Visibility(schema, to_answers(answers, schema))


def test_visibility_follows_the_form_conditions(schema):
    v = _vis(schema, {"project_sub_type": "Livestock", "item_name_livestock": "Cow"})
    assert v.visible("cow_breed") is True and v.visible("current_landsize") is False
    v = _vis(schema, {"project_sub_type": "Livestock", "item_name_livestock": "Goat"})
    assert v.visible("cow_breed") is False and v.visible("number_of_selling_goats") is not None
    v = _vis(schema, {"project_sub_type": "Crop-6", "item_name_crops": "Paddy"})
    assert v.visible("current_landsize") is True and v.visible("paddy_variety") is True and v.visible("cow_breed") is False
    # a hidden gate (agri_activity is only asked on non-farming loans) counts as "not no" -> farmland is asked
    assert v.visible("farmland") is True
    # multi-select gates: 'ownership' holds several codes
    v = _vis(schema, {"project_sub_type": "Crop-6", "farmland": "bigha", "ownership": "own, lease_mortgage"})
    assert v.visible("bigha_own") is True and v.visible("bigha_lease_mortgage") is True and v.visible("katha_own") is False
    v = _vis(schema, {"project_sub_type": "Crop-6", "farmland": "bigha", "ownership": "own"})
    assert v.visible("bigha_lease_mortgage") is False


def test_unknown_gate_is_unknown_not_hidden(schema):
    from call_pipeline.rules import apply_rules
    out = apply_rules(schema, {"cow_breed": "local"})               # loan type never extracted
    assert out.dropped == {} and out.unverified["project_sub_type"] == ["cow_breed"]
    out = apply_rules(schema, {"project_sub_type": "Fish-5", "cow_breed": "local"})
    assert out.dropped == {"cow_breed": "local"}


def test_required_questions_that_apply_but_have_no_answer_are_listed(schema):
    from call_pipeline.rules import apply_rules
    out = apply_rules(schema, {"project_sub_type": "Livestock", "item_name_livestock": "Cow"})
    assert "cow_breed" in out.missing_required and "current_landsize" not in out.missing_required and "loan_amount" in out.missing_required


def test_land_calculation_needs_unit_amount_and_conversion():
    from call_pipeline.rules import derive_land
    assert derive_land({"farmland": "bigha", "bigha_own": "3", "decimals_per_bigha": "33"})[0] == {
        "calc_land_own_decimals": "99", "calc_land_total_decimals": "99"}
    assert derive_land({"farmland": "decimal", "decimal_own": "16.5", "decimal_lease_mortgage": "132"})[0] == {
        "calc_land_own_decimals": "16.5", "calc_land_lease_decimals": "132", "calc_land_total_decimals": "148.5"}
    assert derive_land({"farmland": "bigha", "bigha_own": "3"})[0] == {}              # no stated conversion: never guess
    assert derive_land({"bigha_own": "3", "decimals_per_bigha": "33"})[0] == {}       # no unit chosen


@pytest.mark.skipif(not SAMPLE.exists(), reason="reference recording missing")
def test_metadata_from_filename():
    s = load_settings(require_key=False)
    meta = audio.metadata_from_filename(SAMPLE.name, s.filename_regex, s.timezone_offset,
                                        s.phone_country_prefix, 720)
    assert meta["Phone"] == "8801745196254"
    assert meta["Started at"] == "2026-10-25 11:41:33 +0600"
    assert meta["Ended at"] == "2026-10-25 11:53:33 +0600"
    assert meta["Duration (seconds)"] == "720"


@pytest.mark.parametrize("name,phone,started", [
    ("20261107-144819_01817381876.mp3", "8801817381876", "2026-11-07 14:48:19 +0600"),
    ("78068_20261209-124037_01306624091.mp3", "8801306624091", "2026-12-09 12:40:37 +0600"),
    ("20261108-122942_01819703482 (1).mp3", "8801819703482", "2026-11-08 12:29:42 +0600"),
    ("20261019-115827_IFARMERR__4007_01306864545-all.mp3", "8801306864545", "2026-10-19 11:58:27 +0600"),
    ("01762709049.mp3", "8801762709049", None),
])
def test_metadata_from_filename_formats(name, phone, started):
    s = load_settings(require_key=False)
    meta = audio.metadata_from_filename(name, s.filename_regex, s.timezone_offset, s.phone_country_prefix, None)
    assert meta["Phone"] == phone
    assert meta.get("Started at") == started


class FakeExtractor:
    def __init__(self):
        self.calls = 0

    def extract(self, rec, instruction):
        self.calls += 1
        return GeminiResult(
            {"call_assessment": {"audio_quality": "good", "is_kyc_call": True, "respondent_is_farmer": "yes",
                                 "language_note": ""},
             "fields": [item("loan_amount", "40000"), item("farmland", "decimal"), item("decimal_own", "16.5")],
             "notes": "Farmer loan nibe 40 hajar.", "eng_notes": "Farmer wants 40k.", "warnings": []},
            {"prompt_tokens": 100, "audio_prompt_tokens": 80, "output_tokens": 50, "thought_tokens": 0,
             "total_tokens": 150}, "fake-model")


@pytest.mark.skipif(not SAMPLE.exists(), reason="reference recording missing")
def test_end_to_end_with_fake_gemini(tmp_path, schema):
    inp = tmp_path / "in"
    inp.mkdir()
    shutil.copy(SAMPLE, inp / SAMPLE.name)
    (tmp_path / "manifest.csv").write_text(
        f"recording_file,Call ID,loan_id,Agent,Notes\n{SAMPLE.stem},int_X,75482,Agent One,ignored\n", encoding="utf-8")
    s = replace(load_settings(require_key=False), input_dir=inp, output_dir=tmp_path / "out",
                manifest=tmp_path / "manifest.csv")

    fake = FakeExtractor()
    res = pipeline.run(s, extractor=fake)
    assert (res["ok"], res["failed"], res["rows"]) == (1, 0, 1)

    rows = list(csv.DictReader((tmp_path / "out" / "CEX.csv").open(encoding="utf-8-sig")))
    assert len(rows) == 1
    r = rows[0]
    assert list(r.keys()) == schema.columns
    assert (r["Call ID"], r["loan_id"], r["Agent"]) == ("int_X", "75482", "Agent One")
    assert r["Phone"] == "8801745196254" and r["loan_amount"] == "40000"
    assert r["Notes"] == "Farmer loan nibe 40 hajar."      # manifest cannot overwrite audio fields
    assert r["eng_notes"] == "Farmer wants 40k."

    # second run is resumable: cached, no new API call
    res2 = pipeline.run(s, extractor=fake)
    assert fake.calls == 1 and res2["skipped"] == 1
    assert json.loads((tmp_path / "out" / "usage.jsonl").read_text().splitlines()[0])["model"] == "fake-model"


def test_evaluate_statuses_and_phone_matching(schema):
    from call_pipeline.evaluate import compare, phone_key, summarize
    assert phone_key("+8801727641576") == phone_key("01727641576") == "1727641576"
    truth = {"1727641576": {"loan_amount": "20000", "decimal_own": "65", "yield": "80", "ownership": "own, lease_mortgage",
                            "number_of_cows": "2", "business_type": "shop"}}
    pred = [{"Phone": "8801727641576", "Started at": "2026-11-01 18:31:00", "_stem": "x",
             "loan_amount": "20000", "decimal_own": "66", "yield": "80", "ownership": "lease_mortgage, own",
             "number_of_goats": "3", "business_type": "foriya"}]
    cells = {c["field"]: c for c in compare(pred, truth, schema)}
    assert cells["loan_amount"]["status"] == "match" and cells["yield"]["status"] == "match"   # maund on both sides
    assert cells["decimal_own"]["status"] == "mismatch"
    assert cells["ownership"]["status"] == "match"                  # order-insensitive
    assert "number_of_goats" not in cells                           # column absent from that sheet
    assert cells["number_of_cows"]["status"] == "missed" and cells["business_type"]["status"] == "mismatch"
    assert "recall" in summarize(list(cells.values()), 1)


# ---- Phase 1a: transcript in the same pass ----

def test_response_schema_puts_transcript_first_and_can_switch_off(schema):
    on = build_response_schema(schema, include_transcript=True)
    assert list(on["properties"])[0] == "transcript" and "transcript" in on["required"]
    turn = on["properties"]["transcript"]["items"]["properties"]
    assert turn["speaker"]["enum"] == ["CEX", "farmer", "other"]
    off = build_response_schema(schema, include_transcript=False)
    assert "transcript" not in off["properties"] and "transcript" not in off["required"]


def test_system_prompt_includes_transcript_section_only_when_enabled(schema):
    s = load_settings(require_key=False)
    assert "TRANSCRIPT" in build_system_prompt(s, schema)
    assert "TRANSCRIPT" not in build_system_prompt(replace(s, include_transcript=False), schema)


def test_transcript_normalization_and_ordering_warning(schema):
    raw = {"transcript": [{"speaker": "CEX", "time": "7", "text": " as salam oa alaikum. "},
                          {"speaker": "farmer", "time": "00:14", "text": "ji bujhte parsi."},
                          {"speaker": "CEX", "time": "00:00:10", "text": "loan lagbe?"},
                          {"speaker": "farmer", "time": "00:00:20", "text": "  "}],
           "fields": [{"field": "loan_amount", "value": "40000", "confidence": "high", "evidence": "q",
                       "timestamp": "01:48"}]}
    row = build_row(raw, schema)
    assert row.transcript == [{"speaker": "CEX", "time": "00:00:07", "text": "as salam oa alaikum."},
                              {"speaker": "farmer", "time": "00:00:14", "text": "ji bujhte parsi."},
                              {"speaker": "CEX", "time": "00:00:10", "text": "loan lagbe?"}]   # blank turn dropped
    assert row.evidence["loan_amount"]["timestamp"] == "00:01:48"
    assert any("goes backwards at 00:00:10" in i.detail for i in row.issues)


def test_format_transcript_matches_requested_layout():
    from call_pipeline.writer import format_transcript
    out = format_transcript([{"speaker": "CEX", "time": "00:00:07", "text": "as salam oa alaikum."},
                             {"speaker": "farmer", "time": "00:00:14", "text": "ji bujhte parsi."}])
    assert out == "CEX: as salam oa alaikum. (00:00:07)\nfarmer: ji bujhte parsi. (00:00:14)\n"


@pytest.mark.skipif(not SAMPLE.exists(), reason="reference recording missing")
def test_end_to_end_writes_transcript_txt(tmp_path):
    inp = tmp_path / "in"
    inp.mkdir()
    shutil.copy(SAMPLE, inp / SAMPLE.name)

    class WithTranscript(FakeExtractor):
        def extract(self, rec, instruction):
            res = super().extract(rec, instruction)
            res.data["transcript"] = [{"speaker": "CEX", "time": "00:00:07", "text": "as salam oa alaikum."}]
            return res

    s = replace(load_settings(require_key=False), input_dir=inp, output_dir=tmp_path / "out",
                manifest=tmp_path / "none.csv")
    pipeline.run(s, extractor=WithTranscript())
    f = tmp_path / "out" / SAMPLE.stem / "transcript.txt"
    assert f.read_text(encoding="utf-8") == "CEX: as salam oa alaikum. (00:00:07)\n"


# ---- retry behaviour ----

def test_retry_delay_parsing_and_quota_fail_fast():
    from call_pipeline.gemini_client import _retry_delay
    assert _retry_delay(Exception("Please retry in 12.5s."), 99) == 13.5
    assert _retry_delay(Exception("Please retry in 20h23m15.2s."), 99) == 20 * 3600 + 23 * 60 + 16.2
    assert _retry_delay(Exception("boom"), 99) == 99


def test_daily_quota_stops_batch_without_sleeping(tmp_path):
    from google.genai import errors
    from call_pipeline.gemini_client import GeminiExtractor, QuotaExhausted

    class Models:
        calls = 0

        def generate_content(self, **kw):
            Models.calls += 1
            raise errors.ClientError(429, {"error": {"code": 429, "status": "RESOURCE_EXHAUSTED",
                                                     "message": "Quota exceeded, limit: 20. Please retry in 20h23m15.2s."}})

    class Client:
        models = Models()

    rec_file = tmp_path / "a.mp3"
    rec_file.write_bytes(b"x")
    s = replace(load_settings(require_key=False), requests_per_minute=6000, fallback_models=(), api_keys=("k-one",))
    ex = GeminiExtractor(s, "sys", {"type": "object"}, client=Client())
    rec = audio.Recording(rec_file)
    with pytest.raises(QuotaExhausted):
        ex.extract(rec, "go")
    with pytest.raises(QuotaExhausted):          # second recording: no API call at all
        ex.extract(rec, "go")
    assert Models.calls == 1


def test_bangla_script_in_transcript_is_flagged(schema):
    raw = {"transcript": [{"speaker": "CEX", "time": "00:00:01", "text": "7 jon ki ekshathe, \u09a8\u09be\u0995\u09bf alada?"}]}
    assert any("Bangla-script" in i.detail for i in build_row(raw, schema).issues)
    raw["transcript"][0]["text"] = "7 jon ki ekshathe, naki alada?"
    assert not any("Bangla-script" in i.detail for i in build_row(raw, schema).issues)


# ---- key + model failover ----

class _Resp:
    usage_metadata = None
    text = '{"fields": [], "call_assessment": {}, "notes": "", "eng_notes": "", "warnings": []}'


def _err(code, msg=""):
    from google.genai import errors
    cls = errors.ServerError if code >= 500 else errors.ClientError
    return cls(code, {"error": {"code": code, "message": msg or f"http {code}", "status": "X"}})


class FakeClient:
    """behaviour: callable(model) -> None (ok) or an exception to raise."""
    def __init__(self, behaviour):
        self.behaviour, self.calls = behaviour, []
        outer = self

        class Models:
            def generate_content(self, model, contents, config):
                outer.calls.append(model)
                err = outer.behaviour(model)
                if err:
                    raise err
                return _Resp()
        self.models = Models()


def _extractor(tmp_path, clients, models=("m1", "m2")):
    from call_pipeline.gemini_client import GeminiExtractor
    f = tmp_path / "a.mp3"
    f.write_bytes(b"x")
    s = replace(load_settings(require_key=False), requests_per_minute=60000, retry_base_seconds=0,
                max_retries=1, api_keys=tuple(f"key-{i}" for i in range(len(clients))),
                model=models[0], fallback_models=tuple(models[1:]))
    return GeminiExtractor(s, "sys", {"type": "object"}, clients=clients), audio.Recording(f)


DAILY = "Quota exceeded. Please retry in 20h23m15.2s."


def test_failover_to_second_key_when_first_is_out_of_daily_quota(tmp_path):
    c1, c2 = FakeClient(lambda m: _err(429, DAILY)), FakeClient(lambda m: None)
    ex, rec = _extractor(tmp_path, [c1, c2], models=("m1",))
    r = ex.extract(rec, "go")
    assert (r.model, r.key_tail) == ("m1", "ey-1")
    ex.extract(rec, "go")
    assert len(c1.calls) == 1 and len(c2.calls) == 2          # key 1 is skipped after it was dropped


def test_overload_503_tries_next_key_but_does_not_drop_the_first(tmp_path):
    state = {"down": True}
    c1 = FakeClient(lambda m: _err(503) if state["down"] else None)
    c2 = FakeClient(lambda m: None)
    ex, rec = _extractor(tmp_path, [c1, c2], models=("m1",))
    assert ex.extract(rec, "go").key_tail == "ey-1"
    assert len(c1.calls) == 2                                  # 1 try + 1 retry, then moved on
    state["down"] = False
    assert ex.extract(rec, "go").key_tail == "ey-0"       # key 1 was not dropped


def test_busy_model_on_two_keys_moves_on_to_the_next_model_at_once(tmp_path):
    cs = [FakeClient(lambda m: _err(503) if m == "m1" else None) for _ in range(4)]
    ex, rec = _extractor(tmp_path, cs, models=("m1", "m2"))
    r = ex.extract(rec, "go")
    assert r.model == "m2"
    assert sum(c.calls.count("m1") for c in cs) == 4           # 2 keys x (1 try + 1 retry), the other 2 keys were not tried


def test_a_chosen_model_still_tries_every_key_when_busy(tmp_path):
    cs = [FakeClient(lambda m: _err(503)) for _ in range(4)]
    ex, rec = _extractor(tmp_path, cs, models=("m1", "m2"))
    from google.genai import errors
    with pytest.raises(Exception):
        ex.extract(rec, "go", models=["m1"])
    assert all(c.calls for c in cs)


def test_workers_auto_follows_the_number_of_keys_with_a_cap():
    from call_pipeline.config import _workers
    assert _workers("auto", 4, 8) == 4 and _workers("auto", 20, 8) == 8 and _workers("auto", 0, 8) == 1
    assert _workers("3", 10, 8) == 3 and _workers(2, 10, 8) == 2

def test_fallback_model_used_when_main_model_quota_is_gone_on_all_keys(tmp_path):
    c1 = FakeClient(lambda m: _err(429, DAILY) if m == "m1" else None)
    c2 = FakeClient(lambda m: _err(429, DAILY) if m == "m1" else None)
    ex, rec = _extractor(tmp_path, [c1, c2], models=("m1", "m2"))
    r = ex.extract(rec, "go")
    assert r.model == "m2" and r.key_tail == "ey-0"
    assert c1.calls == ["m1", "m2"] and c2.calls == ["m1"]


def test_rejected_key_is_dropped_for_every_model(tmp_path):
    c1, c2 = FakeClient(lambda m: _err(403, "free tier not available")), FakeClient(lambda m: None)
    ex, rec = _extractor(tmp_path, [c1, c2], models=("m1", "m2"))
    ex.extract(rec, "go")
    ex.extract(rec, "go")
    assert c1.calls == ["m1"]                                  # never asked again, not even for m2


def test_everything_exhausted_raises_quota_and_makes_no_more_calls(tmp_path):
    from call_pipeline.gemini_client import QuotaExhausted
    c1, c2 = FakeClient(lambda m: _err(429, DAILY)), FakeClient(lambda m: _err(403))
    ex, rec = _extractor(tmp_path, [c1, c2], models=("m1",))
    with pytest.raises(QuotaExhausted) as e:
        ex.extract(rec, "go")
    assert "no usable Gemini key" in str(e.value)
    n = len(c1.calls) + len(c2.calls)
    with pytest.raises(QuotaExhausted):
        ex.extract(rec, "go")
    assert len(c1.calls) + len(c2.calls) == n


def test_bad_request_is_not_retried_or_failed_over(tmp_path):
    c1, c2 = FakeClient(lambda m: _err(400, "invalid schema")), FakeClient(lambda m: None)
    ex, rec = _extractor(tmp_path, [c1, c2])
    from google.genai import errors
    with pytest.raises(errors.APIError):
        ex.extract(rec, "go")
    assert len(c1.calls) == 1 and c2.calls == []


def test_all_503_fails_the_call_but_not_the_batch(tmp_path):
    from google.genai import errors
    c1, c2 = FakeClient(lambda m: _err(503)), FakeClient(lambda m: _err(503))
    ex, rec = _extractor(tmp_path, [c1, c2], models=("m1",))
    with pytest.raises(errors.ServerError):
        ex.extract(rec, "go")
    assert ex.quota_exhausted is None                          # nothing dropped: next call may succeed


# ---- worker (queue -> Gemini -> database) ----

class FakeDb:
    def __init__(self, calls):
        self.queue, self.updates, self.results, self.requeued = list(calls), [], [], 0

    def claim_next(self):
        return self.queue.pop(0) if self.queue else None

    def requeue_stale(self, minutes):
        self.requeued += 1
        return 0

    def download(self, path):
        return b"fake-audio-bytes"

    def update_call(self, call_id, patch):
        self.updates.append((call_id, patch))

    def save_result(self, payload):
        self.results.append(payload)

    def last_status(self, call_id):
        return [p["status"] for c, p in self.updates if c == call_id and "status" in p][-1]


class StubExtractor:
    def __init__(self, behaviour=None):
        self.behaviour, self.calls = behaviour, 0

    def extract(self, rec, instruction, on_progress=None, on_status=None, models=None, should_stop=None):
        self.calls += 1
        if on_progress:
            on_progress('{"transcript": [{"time": "00:00:07"}')
        if self.behaviour:
            self.behaviour()
        return GeminiResult(
            {"transcript": [{"speaker": "CEX", "time": "00:00:07", "text": "as salam oa alaikum."}],
             "call_assessment": {"audio_quality": "good", "is_kyc_call": True, "respondent_is_farmer": "yes",
                                 "language_note": ""},
             "fields": [item("loan_amount", "40,000"), item("smartphone_ownership", "both", "low")],
             "notes": "Farmer loan nibe.", "eng_notes": "Farmer wants a loan.", "warnings": ["w1"]},
            {"prompt_tokens": 10, "output_tokens": 5}, "m1", "ey-0")


def _call(i, name="a.mp3"):
    return {"id": f"id{i}", "file_name": name, "storage_path": f"p/{i}/{name}", "attempts": 1}


def _worker(db, extractor, schema, **over):
    from call_pipeline.worker import Worker
    s = replace(load_settings(require_key=False), workers=1, poll_seconds=0.01, quota_pause_minutes=30, **over)
    return Worker(db, lambda: extractor, schema, s)


def test_worker_saves_result_and_marks_done(schema):
    db = FakeDb([_call(1)])
    w = _worker(db, StubExtractor(), schema)
    assert w.process(db.claim_next()) == "done"
    r = db.results[0]
    assert r["call_id"] == "id1" and r["model"] == "m1" and r["usage"]["key"] == "ey-0"
    assert r["fields"] == {"loan_amount": "40000", "smartphone_ownership": "both"}   # normalised; notes not in fields
    assert r["transcript_text"] == "CEX: as salam oa alaikum. (00:00:07)\n"
    assert r["notes"] == "Farmer loan nibe." and r["eng_notes"] == "Farmer wants a loan."
    assert {i["kind"] for i in r["review"]} == {"low_confidence", "warning", "missing_required"}
    assert r["evidence"]["smartphone_ownership"]["confidence"] == "low"
    patch = db.updates[-1][1]
    assert patch["status"] == "done" and patch["model"] == "m1" and patch["error"] is None


def test_worker_marks_failed_with_reason(schema):
    def boom():
        raise RuntimeError("gemini exploded")
    db = FakeDb([_call(1)])
    w = _worker(db, StubExtractor(boom), schema)
    assert w.process(db.claim_next()) == "failed"
    assert db.last_status("id1") == "failed" and "gemini exploded" in db.updates[-1][1]["error"]
    assert db.results == []


def test_worker_requeues_and_pauses_when_quota_exhausted(schema):
    from call_pipeline.gemini_client import QuotaExhausted

    def quota():
        raise QuotaExhausted("no usable Gemini key/model left")
    db = FakeDb([_call(1), _call(2)])
    w = _worker(db, StubExtractor(quota), schema)
    assert w.process(db.claim_next()) == "requeued"
    assert db.last_status("id1") == "queued"
    w.run(once=True)                                  # paused: must not touch call 2
    assert [c["id"] for c in db.queue] == ["id2"]


def test_worker_once_processes_whole_queue_and_requeues_stale_first(schema):
    db = FakeDb([_call(1), _call(2), _call(3)])
    ex = StubExtractor()
    _worker(db, ex, schema).run(once=True)
    assert ex.calls == 3 and db.queue == [] and db.requeued == 1
    assert [db.last_status(f"id{i}") for i in (1, 2, 3)] == ["done"] * 3


def test_worker_marks_failed_when_saving_result_fails(schema):
    db = FakeDb([_call(1)])

    def bad_save(payload):
        raise RuntimeError("db down")
    db.save_result = bad_save
    w = _worker(db, StubExtractor(), schema)
    assert w.process(db.claim_next()) == "failed"
    assert "saving failed" in db.updates[-1][1]["error"]


# ---- progress reporting ----

def test_progress_follows_transcript_timestamps_and_never_goes_back():
    from call_pipeline.worker import Progress
    db = FakeDb([])
    p = Progress(db, "c1", duration=100, min_interval=0)
    p.set("thinking", 8)
    p.on_text('{"transcript": [{"speaker": "CEX", "time": "00:00:10", "text": "a"}')
    p.on_text('{"transcript": [{"time": "00:00:50", "text": "a"}, {"time": "00:00:20", "text": "b"}')
    p.on_text('{"transcript": [{"time": "00:01:40"}], "call_assessment": {}, "fields": [{"confidence": "high"}')
    pcts = [u[1]["progress"] for u in db.updates]
    assert pcts == sorted(pcts) and pcts[0] == 8
    assert 12 < pcts[1] < 30 and 45 < pcts[2] < 60     # 10s and 50s of a 100s call
    assert db.updates[-1][1]["stage"] == "extracting" and pcts[-1] >= 86
    p.on_text('..."fields": [], "notes": "x"')
    assert db.updates[-1][1] == {"stage": "checking", "progress": 93}


def test_progress_throttles_writes_and_survives_missing_columns():
    from call_pipeline.worker import Progress
    db = FakeDb([])
    p = Progress(db, "c1", duration=1000, min_interval=3600)       # huge interval: only stage changes write
    p.set("thinking", 8)
    for sec in range(10, 200, 10):
        p.on_text('{"transcript": [{"time": "00:%02d:%02d"}' % (sec // 60, sec % 60))
    assert len(db.updates) == 2                                    # thinking, then the first 'transcribing'

    class NoColumns(FakeDb):
        def update_call(self, call_id, patch):
            raise RuntimeError("column calls.progress does not exist")
    q = Progress(NoColumns([]), "c1", 100)
    q.set("downloading", 3, force=True)
    assert q.enabled is False and q.done_patch() == {}
    q.set("thinking", 8)                                           # no exception after being disabled


def test_worker_done_sets_progress_100(schema):
    db = FakeDb([_call(1)])
    _worker(db, StubExtractor(), schema).process(db.claim_next())
    stages = [p.get("stage") for _, p in db.updates if "stage" in p]
    assert stages[0] == "downloading" and "thinking" in stages and "saving" in stages
    assert db.updates[-1][1]["progress"] == 100 and db.updates[-1][1]["stage"] is None


def test_gemini_streaming_feeds_progress_callback(tmp_path):
    from types import SimpleNamespace

    class Chunk:
        def __init__(self, text, usage=None):
            self.text, self.usage_metadata = text, usage

    class StreamModels:
        def generate_content_stream(self, model, contents, config):
            yield Chunk('{"fields": [], "call_assessment": {}, ')
            yield Chunk('"notes": "", "eng_notes": "", "warnings": []}', SimpleNamespace(
                prompt_token_count=5, response_token_count=7, thoughts_token_count=1, total_token_count=13,
                prompt_tokens_details=None))

    class StreamClient:
        models = StreamModels()

    ex, rec = _extractor(tmp_path, [StreamClient()], models=("m1",))
    seen = []
    r = ex.extract(rec, "go", on_progress=seen.append)
    assert len(seen) == 2 and seen[-1].endswith("[]}") and r.data["notes"] == ""
    assert r.usage["output_tokens"] == 7 and r.usage["total_tokens"] == 13


def test_old_sheets_are_translated_to_the_form_before_comparing(schema):
    from call_pipeline.evaluate import compare, translate_truth
    old = {"farmland": "own, lease_mortgage", "own": "16.5", "lease_mortgage": "132", "smart_phone_ownership": "family",
           "individual_income_sources": "agriculture, business", "loan_amount": "40000"}
    t = translate_truth(old, schema)
    assert t["ownership"] == "own, lease_mortgage" and t["calc_land_own_decimals"] == "16.5"
    assert t["calc_land_lease_decimals"] == "132" and t["smartphone_ownership"] == "family_member"
    assert t["individual_income_sources"] == "business" and t["loan_amount"] == "40000"
    pred = [{"Phone": "8801745196254", "_stem": "x", "ownership": "own, lease_mortgage", "calc_land_own_decimals": "16.5", "calc_land_lease_decimals": "132",
             "smartphone_ownership": "family_member", "individual_income_sources": "business", "loan_amount": "40000"}]
    cells = {c["field"]: c["status"] for c in compare(pred, {"1745196254": old}, schema)}
    assert set(cells.values()) == {"match"} and "calc_land_lease_decimals" in cells
