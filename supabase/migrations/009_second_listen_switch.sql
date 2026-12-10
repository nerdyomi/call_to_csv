-- Migration 009: switch the second listen (key-facts check) off for a call, to save its extra Gemini request.
-- Run once in Supabase -> SQL Editor. Safe to run again.
-- false / null = second listen on (the default, as before). true = skip it for this evaluation.
alter table public.calls add column if not exists skip_second_listen boolean not null default false;
