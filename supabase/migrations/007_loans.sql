-- Migration 007: the Loans tab (loan requests from the group KYC sheet + the supervisor's decision).
-- Run once in Supabase -> SQL Editor. Safe to run again. Only adds a table; nothing existing is changed.
-- The sheet's columns are loaded by `python -m call_pipeline import-loans`; the decision is set from the website
-- and is never overwritten by an import.

create table if not exists public.loans (
  fund_id          text primary key,            -- loan id
  group_id         int,
  farmer_id        text,
  farmer_name      text,
  phone            text,                        -- last 10 digits, e.g. 1745139322 (calls store 8801745139322)
  portfolio        text,
  fund_status      text,
  approval_status  text,
  requested_amount numeric,
  approved_amount  numeric,
  repayment_history text,
  mf_name          text,
  district         text,
  upazila          text,
  call_status      text[] not null default '{}', -- Call Status 1..4, in order, blanks left out
  connected        boolean not null default false, -- any attempt was "Connected"
  cex_note         text,                        -- the CEX agent's own note
  call_date        date,
  agent            text,                        -- "Name" column: who made the call
  group_created    date,
  sheet_row        int,                         -- position in the sheet (the default order)
  imported_at      timestamptz not null default now(),
  decision         text not null default 'pending'
                   check (decision in ('pending', 'approved', 'rejected', 'verification')),
  decision_at      timestamptz,
  decision_by      text
);

create index if not exists loans_group_idx on public.loans (group_id);
create index if not exists loans_phone_idx on public.loans (phone);

alter table public.loans enable row level security;

drop policy if exists loans_read on public.loans;
create policy loans_read on public.loans for select to authenticated using (public.is_allowed());

-- the website may change only the decision (column-level grant below); the import uses the service role
drop policy if exists loans_decide on public.loans;
create policy loans_decide on public.loans for update to authenticated
  using (public.is_allowed()) with check (public.is_allowed());

revoke update on public.loans from authenticated;
grant update (decision, decision_at, decision_by) on public.loans to authenticated;
