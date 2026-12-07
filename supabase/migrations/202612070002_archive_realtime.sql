-- Publish changes to the existing owner-scoped archive table.
do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'quokka_user_archives'
  ) then
    alter publication supabase_realtime add table public.quokka_user_archives;
  end if;
end
$$;
