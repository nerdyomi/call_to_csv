-- Migration 006: key facts (the loan-decision fields, double-checked) and their counts for the Calls list.
-- Run once in Supabase -> SQL Editor. Safe to run again.
alter table public.call_results add column if not exists key_facts jsonb;

alter table public.calls
  add column if not exists key_found   int,
  add column if not exists key_verify  int,
  add column if not exists key_missing int,
  add column if not exists key_total   int;
