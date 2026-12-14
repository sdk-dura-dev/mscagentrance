-- Run this once in the Supabase SQL editor.
-- BEFORE running: replace you@example.com (at the bottom) with your Google email.

create table if not exists public.allowed_users (
  email text primary key check (email = lower(email)),
  role  text not null default 'learner' check (role in ('learner', 'admin'))
);

-- Only Google sign-ins whose email is on the list get any access.
create or replace function public.my_role() returns text
language sql stable security definer set search_path = '' as $$
  select a.role from public.allowed_users a
  where a.email = lower(auth.jwt() ->> 'email')
    and auth.jwt() -> 'app_metadata' ->> 'provider' = 'google'
$$;

create table if not exists public.attempts (
  id           uuid primary key,
  user_id      uuid not null default auth.uid() references auth.users (id) on delete cascade,
  email        text default (auth.jwt() ->> 'email'),
  set_key      text not null,
  set_title    text not null,
  kind         text not null,
  submitted_at bigint not null,
  elapsed      integer not null default 0,
  total        integer not null,
  scored       integer not null,
  correct      integer not null,
  incorrect    integer not null,
  skipped      integer not null,
  items        jsonb not null default '[]'
);
create index if not exists attempts_user_time on public.attempts (user_id, submitted_at);

-- In-progress answers, generated sets and used-question list, one row per item.
create table if not exists public.app_state (
  user_id    uuid not null default auth.uid() references auth.users (id) on delete cascade,
  key        text not null,
  value      jsonb not null,
  updated_at bigint not null,
  primary key (user_id, key)
);

alter table public.allowed_users enable row level security;
alter table public.attempts      enable row level security;
alter table public.app_state     enable row level security;

revoke all on public.allowed_users, public.attempts, public.app_state from anon, authenticated;
grant select on public.allowed_users to authenticated;
grant select, insert, delete on public.attempts to authenticated;
grant select, insert, update, delete on public.app_state to authenticated;

drop policy if exists "see own entry" on public.allowed_users;
create policy "see own entry" on public.allowed_users for select to authenticated
  using (email = lower(auth.jwt() ->> 'email') and public.my_role() is not null);

drop policy if exists "read attempts" on public.attempts;
create policy "read attempts" on public.attempts for select to authenticated
  using ((user_id = auth.uid() and public.my_role() is not null) or public.my_role() = 'admin');

drop policy if exists "add own attempts" on public.attempts;
create policy "add own attempts" on public.attempts for insert to authenticated
  with check (user_id = auth.uid() and public.my_role() is not null);

drop policy if exists "delete attempts" on public.attempts;
create policy "delete attempts" on public.attempts for delete to authenticated
  using (public.my_role() = 'admin');

drop policy if exists "own state" on public.app_state;
create policy "own state" on public.app_state for all to authenticated
  using (user_id = auth.uid() and public.my_role() is not null)
  with check (user_id = auth.uid() and public.my_role() is not null);

insert into public.allowed_users (email, role) values (lower('you@example.com'), 'admin')
on conflict (email) do update set role = excluded.role;
