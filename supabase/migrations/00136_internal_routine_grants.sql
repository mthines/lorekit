-- The groom-sweep Edge Function uses service_role to call the SECURITY
-- DEFINER wrapper lorekit_groom_sweep_and_record() (00095). The wrapper
-- calls lorekit_groom_sweep() as its owner. The rate-limit purge is run by
-- pg_cron as the role that scheduled it via lorekit_schedule_maintenance()
-- (00134), owned by the migration role. Neither is a client-facing RPC.
--
-- Supabase can grant EXECUTE directly to API roles as well as through PUBLIC.
revoke execute on function
  public.lorekit_groom_sweep(),
  public.lorekit_purge_rate_limit_counters(interval)
from public, anon, authenticated;

grant execute on function
  public.lorekit_groom_sweep(),
  public.lorekit_purge_rate_limit_counters(interval)
to service_role;
