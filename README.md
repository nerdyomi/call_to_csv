# Call → CEX CSV pipeline

Turns CEX KYC call recordings (Bangla) into a CSV with the **same 198 columns as `reference/CEX data/CEX.csv`**, using Gemini. Comparison with iCore data comes later and will be a separate module that reads `output/CEX.csv`.

## Setup

```powershell
pip install -r requirements.txt
pip install -e .
copy .env.example .env      # then put GEMINI_API_KEY in .env
```

## Use

```powershell
# put .mp3 files in input/recordings/
python -m call_pipeline run --file "C:\path	o\call.mp3"   # one specific call, from anywhere
python -m call_pipeline run --file call.mp3 --force --model gemini-3.6-flash   # redo it, other model
python -m call_pipeline run --limit 1      # first test on one call
python -m call_pipeline run                # everything new; already-done calls are skipped
python -m call_pipeline run --force --only 01745196254   # redo specific calls
python -m call_pipeline rebuild            # rewrite CSVs from cached results, no API calls
python -m call_pipeline evaluate --truth "reference/CEX data/CEX.csv" "reference/test_four_datas/CEX datas/CEX_datas.csv"
                                           # score output/ against hand-filled CEX sheets (matched by phone number)
python scripts/estimate_cost.py            # forecast tokens/cost (add --exact for API counts)
python scripts/estimate_cost.py --report   # real usage so far
pytest
```

## What you get in `output/`

Each recording gets its own folder, `output/<recording name>/`, with `CEX.csv` (one row), `evidence.csv`, `review.csv` and `raw.json`. The files below in `output/` itself combine all calls. `output/evaluation/` (summary.md, cells.csv) is written by `evaluate`.


| file | content |
|---|---|
| `CEX.csv` | one row per call, columns identical to the CEX form (+ `eng_notes` at the end) |
| `evidence.csv` | every filled value with confidence, a quote from the call, and the `mm:ss` timestamp |
| `review.csv` | what a human should look at: low-confidence values, warnings (self-contradiction, noisy audio, unit conversions, new codes…) |
| `raw/<recording>.json` | the model's raw answer + token usage (this is the resume cache) |
| `usage.jsonl`, `errors.jsonl` | token usage per call; failures |

Blank cell = not said / not clear in the call. Nothing is guessed.

## Where each column comes from

- **Audio** (167 columns): the form answers, `Notes` (romanized Bangla), `eng_notes` (English).
- **Filename** (fallback): `Started at`, `Ended at`, `Duration (seconds)`, `Phone`, parsed from names like `20261025-114133_IFARMERR__4004_01745196254-all.mp3`. Pattern is in `config/settings.yaml`.
- **`input/manifest.csv`** (optional, overrides the filename values): call-system / loan-app columns such as `Call ID, Customer ID, Customer, loan_id, Agent, Portfolio, project_sub_type, item_name_crops, call_form_version…`. First column must be `recording_file`; other columns are any CEX column names.

## Project layout

```
config/schema.yaml       the form: column order, type, meaning, known values  <- edit this as the form is finalised
config/settings.yaml     paths, filename pattern, rate limits, output encoding
config/pricing.yaml      model prices for the cost script (verify!)
prompts/system_prompt.md instructions to the model; the field catalog is appended from schema.yaml
src/call_pipeline/       audio, gemini_client, normalize, manifest, writer, pipeline, cost, cli
scripts/                 estimate_cost.py, generate_schema.py (one-off bootstrap from a CEX header)
tests/                   unit tests + end-to-end test with a fake Gemini client
```

## When the allowed values get finalised

Edit `config/schema.yaml`: put the values under `known_values` for a field. They appear in the prompt so the model uses exactly those codes. With `closed_enums: false` (current) a value outside the list is kept but listed in `review.csv` as `unknown_code`; set `closed_enums: true` to drop such values instead. Then `python -m call_pipeline run --force` (or `rebuild` if only the validation rules changed).

## Notes and assumptions

- **Free tier**: Google may use free-tier prompts/audio to improve its products. These calls contain NID/loan/personal data, so move to a paid key before using real data in production. Free quotas (requests/minute and per day) are also well below 200 calls/day; the throttle in `settings.yaml` (`requests_per_minute`, `workers`) keeps you under per-minute limits, and a quota failure is logged and retried on the next run.
- Yield is in **kg** (maund answers are converted at 40 kg). Unit price is assumed to be BDT per **maund**, and income fields yearly BDT: confirm the price unit.
- Model prices in `pricing.yaml` were typed by hand; check Google's pricing page.
- Scale path: the cache-per-recording design lets you run the same command on a schedule; moving to a queue/cloud storage would only change `audio.discover` and the writer.

## Web app (`web/`)

Next.js app: login, drag-and-drop upload, Evaluate / Re-evaluate with live progress, call details (summary, fields, conversation with audio, behaviour analysis, per-call AI chat), all-calls sheet with filters and Excel export, and a global AI chat.

```powershell
cd web
npm install
copy .env.example .env.local     # fill in the Supabase + Groq values
npm run dev                      # http://localhost:3000
npm test                         # unit tests
npx tsx --env-file=.env.local scripts/live_ai_check.ts   # live Groq check on a real evaluated call
```

Evaluation itself is done by the Python worker, which must be running (`python -m call_pipeline worker`). Database changes live in `supabase/` (`schema.sql`, then `migrations/`).

## How extraction is controlled (form-driven)

The AI works from the real KYC form export, not from a hand-written field list.

| What | Where |
|---|---|
| Questions, Bangla wording, answer options, required flags, "ask only if" rules | `config/form/kyc_verification_v65_published.json` (replace with a newer export to upgrade) |
| Which form file is used, metadata columns, per-question hints and type overrides, old-sheet mapping for `evaluate` | `config/schema.yaml` |
| General rules (units, land, yield in maund, whose data, confidence) | `prompts/system_prompt.md` |
| Transcript rules | `prompts/transcript_section.md` |
| Rules applied after the AI answers (drop answers the form would not ask, option codes, land calculation) | `src/call_pipeline/rules.py`, `normalize.py` |

After editing the form, hints or prompts: restart the worker, then re-evaluate a call. When a new form export arrives run `python scripts/export_form_labels.py` so the website shows the new Bangla questions.

## API status page

`/apis` on the website lists every key in `.env` (`GEMINI_API_KEY`, `GEMINI_API_KEY_2`, `_3`, ... any number) as api1, api2, ..., with a model toggle that shows each model's price and free-tier facts and each key's status for it. Status is "last seen": the worker records the outcome of its real calls (working, busy, quota used up, key rejected), so no quota is spent on checks. Run `supabase/migrations/003_api_status.sql` once, restart the worker after changing keys. Prices and free-tier limits come from `config/pricing.yaml` (verify them). Keys are never sent anywhere; only the last 4 characters.

On the API status page, **Check now** (per key) and **Check all keys** send one tiny request to that key and model and show the result; each counts as 1 of the daily requests. It needs `supabase/migrations/005_api_checks.sql` and a running worker. Model choice per evaluation needs `004_requested_model.sql`. While a call is evaluated the progress bar says what it is waiting for (for example *Google is busy · retrying api2*) instead of a fixed percentage.

## Key facts (the loan-decision fields)

`config/key_facts.yaml` lists the fields that matter for the loan decision: shared by every loan type, plus extras for crop/vegetable/fruit, livestock and fish loans. After the normal extraction the worker listens to the call a second time for only these fields (it does not see the first answers), using `prompts/key_facts_prompt.md`, and compares the two. Each fact ends as **found**, **verify** (asked and answered but unclear, or the two listens disagree: shown as a best guess) or **not found**; questions the form would not have asked are not counted. Totals (yearly income, income minus expenses, land in decimals) are calculated by code. Shown at the top of the Summary tab; the Calls list shows the percentage found. Needs `supabase/migrations/006_key_facts.sql`; the second check costs one extra Gemini request per call. The form is now version 66 (fish questions added).


## Loans tab (group KYC sheet + decisions)
The **Loans** tab lists loan requests from the group KYC sheet as cards, each marked *Not uploaded yet*, *Uploaded, not evaluated* or *Uploaded and evaluated* (matched by the last 10 digits of the phone). Opening a card shows the CEX agent's note beside the AI's summary, the sheet's loan details, the AI's key facts, and Approve / Reject / Needs verification buttons (changeable any time, stored with who and when). **Decision export** downloads all loans as JSON or CSV (farmer id, loan id, group number, phone, MF name, decision).

One-time setup, and again whenever the sheet changes:
1. Run `supabase/migrations/007_loans.sql` in Supabase (only adds a table).
2. Export the sheet as CSV into `ref/` (that folder is git-ignored: it holds real farmer data), then: `python -m call_pipeline import-loans "ref/<sheet>.csv" --groups 233-253` (leave out `--groups` for every row). Importing again updates the sheet columns by Fund ID and **keeps every decision**.

### Credit scores on the loan page
Each loan's page has a **Score from iScore** card (headline scores, with a "Full score list" that expands). Setup: run `supabase/migrations/008_loan_scores.sql`, put the scoring workbook in `credit_scores/` (git-ignored: real farmer data), then `python -m call_pipeline import-scores "credit_scores/<workbook>.xlsx"`. It reads the `<Portfolio>_scores` sheets and matches `Loan_Request_ID` to the loan's Fund ID, for the loans already in the Loans tab. Run it again to refresh. (Later, the live scoring API can fill the same `loan_scores` table.)
