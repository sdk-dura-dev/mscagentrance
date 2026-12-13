-- Run once in Supabase > SQL Editor.
-- Replace YOUR_EMAIL@gmail.com (bottom line) with the Google account you will sign in with.

create table if not exists allowed_users (email text primary key);

create table if not exists user_state (
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  key text not null,
  data jsonb not null,
  updated_at bigint not null,
  primary key (user_id, key)
);

create table if not exists attempts (
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  id text not null,
  data jsonb not null,
  primary key (user_id, id)
);

grant select on allowed_users to authenticated;
grant select, insert, update on user_state, attempts to authenticated;

alter table allowed_users enable row level security;
alter table user_state enable row level security;
alter table attempts enable row level security;

create policy "see own allow entry" on allowed_users for select to authenticated
  using (lower(email) = lower(auth.jwt() ->> 'email'));

create policy "own state" on user_state for all to authenticated
  using (user_id = auth.uid() and exists (select 1 from allowed_users))
  with check (user_id = auth.uid() and exists (select 1 from allowed_users));

create policy "own attempts" on attempts for all to authenticated
  using (user_id = auth.uid() and exists (select 1 from allowed_users))
  with check (user_id = auth.uid() and exists (select 1 from allowed_users));

insert into allowed_users (email) values ('YOUR_EMAIL@gmail.com') on conflict do nothing;
