-- Migration 010: live Google Sheets sync status (shown on the Loans page).
-- Run once in Supabase -> SQL Editor. Safe to run again. Only adds a table; nothing existing is changed.
-- The website server (Vercel) reads the two Google Sheets every few minutes and writes one row here.

create table if not exists public.sheet_sync (
  id        int primary key default 1 check (id = 1),   -- always one row
  last_run  timestamptz not null default now(),
  ok        boolean not null default true,
  message   text,
  report    jsonb
);

alter table public.sheet_sync enable row level security;

drop policy if exists sheet_sync_read on public.sheet_sync;
create policy sheet_sync_read on public.sheet_sync for select to authenticated using (public.is_allowed());
