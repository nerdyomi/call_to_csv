"""Key facts: the second listen, reconciliation, totals."""
import pytest

from call_pipeline import keyfacts as kf
from call_pipeline.config import load_settings
from call_pipeline.schema import load_schema


@pytest.fixture(scope="module")
def s():
    st = load_settings(require_key=False)
    return st, load_schema(st.schema_path), kf.load_config(st.root / "config" / "key_facts.yaml")


def item(key, state="found", value="", asked=True, ev="said so", ts="00:01:00"):
    return {"key": key, "state": state, "value": value, "asked": asked, "evidence": ev, "timestamp": ts}


def run(s, facts, values, items, evidence=None, second="ok"):
    st, schema, cfg = s
    return kf.reconcile(cfg, schema, facts, values, evidence or {}, items, second)


def by_key(res):
    return {d["key"]: d for d in res["facts"]}


def test_every_fact_of_every_loan_type_is_a_real_question(s):
    st, schema, cfg = s
    for code in cfg["loan_types"]:
        facts = kf.facts_for(cfg, schema, code)
        keys = [f.key for f in facts]
        assert len(keys) == len(set(keys)), f"duplicate fact in {code}"
        for f in facts:
            assert f.kind != "form" or f.key in schema.by_name
    fish = [f.key for f in kf.facts_for(cfg, schema, "Fish-5")]
    assert {"fingerling_quantity_kg", "feed_cost", "item_name_fish", "prev_season_fish_selling_price"} <= set(fish)
    assert "feed_cost" not in [f.key for f in kf.facts_for(cfg, schema, "Crop-6")]
    assert "yield" in [f.key for f in kf.facts_for(cfg, schema, "Crop-6")]
    assert "item_name_fish" not in [f.key for f in kf.facts_for(cfg, schema, "Others")]


def test_prompt_lists_questions_and_response_schema_only_the_asked_keys(s):
    st, schema, cfg = s
    facts = kf.facts_for(cfg, schema, "Fish-5")
    prompt = kf.build_prompt((st.root / "prompts" / "key_facts_prompt.md").read_text(encoding="utf-8"), cfg, schema, facts)
    assert "`loan_amount`" in prompt and "`farmer_income_yearly`" in prompt and "total_income_yearly" not in prompt
    enum = kf.build_response_schema(facts)["properties"]["facts"]["items"]["properties"]["key"]["enum"]
    assert "loan_amount" in enum and "total_income_yearly" not in enum


def test_both_listens_agree_is_found(s):
    st, schema, cfg = s
    facts = kf.facts_for(cfg, schema, "Crop-6")
    r = by_key(run(s, facts, {"project_sub_type": "Crop-6", "loan_amount": "40000"}, [item("loan_amount", value="40000"), item("project_sub_type", value="Crop-6")]))
    assert r["loan_amount"]["state"] == "found" and r["loan_amount"]["value"] == "40000"


def test_disagreement_is_verify_and_shows_both(s):
    st, schema, cfg = s
    facts = kf.facts_for(cfg, schema, "Crop-6")
    r = by_key(run(s, facts, {"project_sub_type": "Crop-6", "loan_amount": "15000"}, [item("loan_amount", value="50000")]))
    d = r["loan_amount"]
    assert d["state"] == "verify" and d["value"] == "50000" and "15000" in d["note"] and d["first"] == "15000"


def test_unclear_answer_is_verify_but_only_if_it_was_asked(s):
    st, schema, cfg = s
    facts = kf.facts_for(cfg, schema, "Crop-6")
    r = by_key(run(s, facts, {"project_sub_type": "Crop-6"}, [item("loan_amount", "verify", "40000", asked=True),
                                                             item("invest", "verify", "9000", asked=False)]))
    assert r["loan_amount"]["state"] == "verify" and r["loan_amount"]["value"] == "40000"
    assert r["invest"]["state"] == "not_found"                      # nobody asked: a guess is never shown


def test_second_listen_misses_what_the_first_found_is_verify(s):
    st, schema, cfg = s
    facts = kf.facts_for(cfg, schema, "Crop-6")
    r = by_key(run(s, facts, {"project_sub_type": "Crop-6", "yield": "30"}, [item("yield", "not_found")], {"yield": {"evidence": "tirish mon", "timestamp": "00:04:00", "confidence": "high"}}))
    assert r["yield"]["state"] == "verify" and r["yield"]["value"] == "30" and "could not confirm" in r["yield"]["note"]
    assert r["unit_price"]["state"] == "not_found"


def test_nothing_anywhere_is_not_found_and_invalid_numbers_are_verify(s):
    st, schema, cfg = s
    facts = kf.facts_for(cfg, schema, "Crop-6")
    r = by_key(run(s, facts, {"project_sub_type": "Crop-6"}, [item("loan_amount", "found", "about forty")]))
    assert r["loan_amount"]["state"] == "verify" and "not a number" in r["loan_amount"]["note"]
    assert r["monthly_expenses"]["state"] == "not_found"


def test_questions_the_form_would_not_ask_are_not_counted(s):
    st, schema, cfg = s
    facts = kf.facts_for(cfg, schema, "Crop-6")
    res = run(s, facts, {"project_sub_type": "Crop-6", "current_loan_count": "0", "current_spouse_loan_count": "0"}, [])
    keys = by_key(res)
    assert "current_loan_amount" not in keys and "spouse_loan_reason" not in keys     # no loan, so no follow-ups
    assert "current_loan_count" in keys
    assert "maize_land_size" not in keys                                                # that crop was not named
    c = res["counts"]
    assert c["total"] == c["found"] + c["verify"] + c["not_found"]


def test_yearly_total_is_summed_by_code_and_states_its_basis(s):
    st, schema, cfg = s
    facts = kf.facts_for(cfg, schema, "Crop-6")
    items = [item("farmer_income_yearly", value="120000"), item("spouse_income_yearly", value="30000"),
             item("monthly_expenses", value="8000")]
    r = by_key(run(s, facts, {"project_sub_type": "Crop-6"}, items))
    assert r["total_income_yearly"]["value"] == "150000" and r["total_income_yearly"]["state"] == "found"
    assert "120000 + 30000 = 150000" in r["total_income_yearly"]["evidence"]
    assert r["income_minus_expenses_yearly"]["value"] == "54000"                     # 150000 - 12 x 8000


def test_total_from_sources_when_no_owner_is_given_and_an_unverified_part_taints_it(s):
    st, schema, cfg = s
    facts = kf.facts_for(cfg, schema, "Crop-6")
    items = [item("income_from_business", value="100000"), item("income_from_labor", "verify", "20000")]
    r = by_key(run(s, facts, {"project_sub_type": "Crop-6", "individual_income_sources": "business, labor"}, items))
    t = r["total_income_yearly"]
    assert t["value"] == "120000" and t["state"] == "verify" and "unverified" in t["note"]


def test_land_in_decimals_is_calculated_and_takes_the_worst_input_state(s):
    st, schema, cfg = s
    facts = kf.facts_for(cfg, schema, "Crop-6", "bigha")
    items = [item("farmland", value="bigha"), item("decimals_per_bigha", value="33"), item("bigha_own", "verify", "2")]
    r = by_key(run(s, facts, {"project_sub_type": "Crop-6"}, items))
    assert r["calc_land_own_decimals"]["value"] == "66" and r["calc_land_own_decimals"]["state"] == "verify"
    assert "decimals_per_bigha" not in r                                            # inputs are never listed


def test_extras_and_second_listen_only_answers_join_the_fields(s):
    st, schema, cfg = s
    facts = kf.facts_for(cfg, schema, "Crop-6")
    res = run(s, facts, {"project_sub_type": "Crop-6"}, [item("spouse_income_yearly", value="30000"), item("loan_amount", value="40000")])
    patch = res["fields_patch"]
    assert patch["spouse_income_yearly"]["value"] == "30000" and patch["loan_amount"]["value"] == "40000"
    assert "project_sub_type" not in patch                                            # the first listen already had it


def test_without_a_second_listen_the_first_stands_but_low_confidence_needs_a_look(s):
    st, schema, cfg = s
    facts = kf.facts_for(cfg, schema, "Crop-6")
    res = run(s, facts, {"project_sub_type": "Crop-6", "loan_amount": "40000", "invest": "9000"}, None,
              {"loan_amount": {"confidence": "high", "evidence": "x", "timestamp": "00:00:10"},
               "invest": {"confidence": "low", "evidence": "noisy", "timestamp": "00:02:00"}}, second="failed")
    r = by_key(res)
    assert res["second_check"] == "failed"
    assert r["loan_amount"]["state"] == "found" and r["invest"]["state"] == "verify"


def test_check_never_fails_the_call_when_gemini_does(s):
    st, schema, cfg = s

    class Broken:
        def extract(self, *a, **k):
            raise RuntimeError("503 overloaded")

    out = kf.check(Broken(), type("R", (), {"name": "a.mp3"})(), cfg, schema, "base", {"project_sub_type": "Crop-6", "loan_amount": "40000"}, {}, None)
    assert out["second_check"] == "failed" and "overloaded" in out["error"] and out["counts"]["found"] >= 1


def test_check_passes_a_stop_through(s):
    from call_pipeline.gemini_client import Cancelled
    st, schema, cfg = s

    class Stopped:
        def extract(self, *a, **k):
            raise Cancelled("stopped")

    with pytest.raises(Cancelled):
        kf.check(Stopped(), type("R", (), {"name": "a.mp3"})(), cfg, schema, "base", {}, {}, None)


def test_unknown_loan_type_checks_only_the_shared_facts(s):
    st, schema, cfg = s

    class Ex:
        def extract(self, *a, **k):
            from call_pipeline.gemini_client import GeminiResult
            return GeminiResult({"facts": []}, {}, "m")

    out = kf.check(Ex(), type("R", (), {"name": "a.mp3"})(), cfg, schema, "base", {}, {}, None)
    assert out["loan_type"] is None and "could not be made out" in out["note"]


def test_loan_type_found_only_by_the_second_listen_selects_the_right_facts(s):
    st, schema, cfg = s

    class Ex:
        def extract(self, *a, **k):
            from call_pipeline.gemini_client import GeminiResult
            return GeminiResult({"facts": [item("project_sub_type", value="Fish-5"), item("feed_cost", value="9000"),
                                           item("fish_farming_cost", value="feed"), item("yield", "found", "30")]}, {}, "m")

    out = kf.check(Ex(), type("R", (), {"name": "a.mp3"})(), cfg, schema, "base", {}, {}, None)
    keys = {d["key"] for d in out["facts"]}
    assert out["loan_type"] == "Fish-5" and out["loan_type_name"] == "Fish"
    assert "feed_cost" in keys and "item_name_fish" in keys
    assert "yield" not in keys and "item_name_crops" not in keys     # a crop question for a fish loan: hidden by the form


def test_skip_makes_no_second_request_and_the_first_listen_stands(s):
    st, schema, cfg = s

    class MustNotBeCalled:
        def extract(self, *a, **k):
            raise AssertionError("the second listen must not run when it is switched off")

    out = kf.check(MustNotBeCalled(), type("R", (), {"name": "a.mp3"})(), cfg, schema, "base",
                   {"project_sub_type": "Crop-6", "loan_amount": "40000"}, {}, None, skip=True)
    assert out["second_check"] == "skipped" and out["usage"] is None and out["counts"]["found"] >= 1
