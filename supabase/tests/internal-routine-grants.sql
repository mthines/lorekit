-- 00136: only internal callers can execute maintenance routines directly.
do $$
declare routine regprocedure;
begin
  foreach routine in array array[
    'public.lorekit_groom_sweep()'::regprocedure,
    'public.lorekit_purge_rate_limit_counters(interval)'::regprocedure
  ] loop
    assert not has_function_privilege('anon', routine, 'execute'), format('anon can execute %s', routine);
    assert not has_function_privilege('authenticated', routine, 'execute'), format('authenticated can execute %s', routine);
    assert has_function_privilege('service_role', routine, 'execute'), format('service_role cannot execute %s', routine);
  end loop;
  assert has_function_privilege('anon', 'public.lorekit_blog_like(text,integer)', 'execute'),
    'anonymous blog likes must keep EXECUTE';
end;
$$;

-- The sealed witness always supplies this flag and loads real pg_cron.
-- The Supabase CLI integration stack does not install pg_cron.
\if :{?check_scheduled_role}
do $$ begin
  assert exists (
    select 1 from cron.job
    where jobname = 'lorekit-purge-rate-limit-counters'
      and has_function_privilege(username, 'public.lorekit_purge_rate_limit_counters(interval)', 'execute')
  ), 'the scheduled purge must keep EXECUTE';
end $$;
\endif

-- Exercise the real service-role caller with disposable data, then undo it.
savepoint internal_routine_grants_fixture;
insert into rate_limit_counters (user_id, window_start, window_seconds, count)
values ('00000000-0000-0000-0000-000000013601', now() - interval '3 hours', 60, 1);

set local role service_role;
do $$
begin
  assert (select count(*) from public.lorekit_groom_sweep_and_record()) = 1,
    'the service-role grooming wrapper must return its stats';
  assert public.lorekit_purge_rate_limit_counters() >= 1,
    'the service-role purge must remove an expired counter';
end;
$$;
reset role;
do $$ begin
  assert not exists (
    select 1 from rate_limit_counters
    where user_id = '00000000-0000-0000-0000-000000013601'
  ), 'the seeded expired counter must be gone';
end $$;
rollback to internal_routine_grants_fixture;
