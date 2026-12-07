-- Apply together with the account-aware app. Old clients will use local storage.
begin;

-- Preserve the former shared row for manual recovery by the project administrator.
-- No individual account can claim data whose owner was never recorded.
do $$
begin
  if to_regclass('public.quokka_archives') is not null then
    alter table public.quokka_archives enable row level security;
    revoke all privileges on public.quokka_archives from public, anon, authenticated;
    drop policy if exists "Allow full access to quokka_archives" on public.quokka_archives;
  end if;
end
$$;

create table if not exists public.quokka_user_archives (
  owner_id uuid primary key references auth.users (id) on delete cascade,
  revision integer not null default 1 check (revision > 0),
  payload jsonb not null check (jsonb_typeof(payload) = 'object')
);

alter table public.quokka_user_archives enable row level security;
revoke all privileges on public.quokka_user_archives from public, anon, authenticated;
grant select, insert on public.quokka_user_archives to authenticated;
grant update (payload, revision) on public.quokka_user_archives to authenticated;

drop policy if exists "Account reads archive" on public.quokka_user_archives;
create policy "Account reads archive" on public.quokka_user_archives
  for select to authenticated using (owner_id = (select auth.uid()));

drop policy if exists "Account creates archive" on public.quokka_user_archives;
create policy "Account creates archive" on public.quokka_user_archives
  for insert to authenticated with check (owner_id = (select auth.uid()));

drop policy if exists "Account updates archive" on public.quokka_user_archives;
create policy "Account updates archive" on public.quokka_user_archives
  for update to authenticated using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));

commit;
