-- Migration 008: credit scores per loan (shown on the loan page in the Loans tab).
-- Run once in Supabase -> SQL Editor. Safe to run again. Only adds a table; nothing existing is changed.
-- Filled by `python -m call_pipeline import-scores <xlsx>` (later this can be fed by the live scoring API).

create table if not exists public.loan_scores (
  fund_id      text primary key references public.loans(fund_id) on delete cascade,
  source_sheet text,                          -- the sheet of the workbook the scores came from, e.g. Maize_scores
  scores       jsonb not null default '{}',   -- column name -> value (Tier, Total_Score, Final_Score, ...)
  imported_at  timestamptz not null default now()
);

alter table public.loan_scores enable row level security;

drop policy if exists loan_scores_read on public.loan_scores;
create policy loan_scores_read on public.loan_scores for select to authenticated using (public.is_allowed());
