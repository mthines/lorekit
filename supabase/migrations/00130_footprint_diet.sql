-- 00130 — shrink the database's footprint: drop five never-scanned indexes and
-- give the retention purges a way to actually run.
--
-- WHY. The hosted project is a Nano instance (~512 MB RAM, 224 MB of
-- `shared_buffers`) and stalled on 2026-12-18 with `Memory commitment: SEVERE`,
-- swap in use and Postgres timing out. Average CPU was 26% and the load was
-- ~0.5 queries/s, so the instance is short on memory, not compute. The database
-- is 353 MB, i.e. it does not fit in the cache that fronts it, and most of the
-- excess is index data nothing reads:
--
--   index                                  size    idx_scan (lifetime; stats never reset)
--   usage_events_user_client_idx          17 MB    0
--   usage_events_tool_outcome_idx         15 MB    0
--   usage_events_plan_outcome_idx         11 MB    0
--   usage_events_user_kind_idx           3.2 MB    0
--   audit_log_target_trgm_idx            7.1 MB    0
--
-- `usage_events` is the highest-volume table (every hook and agent call inserts
-- a row), so each index there taxes every write: it carried 102 MB of index
-- data for 34 MB of rows. The stats RPCs that filter on client, kind, tool or
-- plan all lead with `user_id` and are served by `usage_events_user_created_at_idx`
-- (1,023 scans), `_user_tool_created_idx` (107) and `_user_scope_created_idx`
-- (18), which stay. `audit_log_target_trgm_idx` backs an `ilike` search over
-- ~27k rows (9 MB of heap); a sequential scan of that is cheap and the index was
-- never chosen. The `memories` indexes are small apart from the two in use
-- (`memories_fts_idx`, `memories_key_trgm_idx`), so they are untouched.
--
-- RETENTION NEVER RAN. Every purge in the migrations (00004 rate-limit
-- counters, 00034 usage events, 00033 expired memories, 00088/00095 the groom
-- sweep) is scheduled inside `if exists (select 1 from pg_extension where
-- extname = 'pg_cron')`, and production has no `pg_cron`: `usage_events` has
-- been growing since July. Enabling the extension later does not retro-schedule
-- anything, because those blocks only run when their migration does.
-- `lorekit_schedule_maintenance()` below is the idempotent, re-runnable
-- version: an operator enables `pg_cron` (Dashboard -> Database -> Extensions)
-- and runs `select lorekit_schedule_maintenance();`. This migration also calls
-- it once, which schedules the jobs when `pg_cron` is already there and does
-- nothing otherwise. It never creates the extension, so self-hosted (BYOD)
-- databases are not changed behind their owner's back.
--
-- ONLY the two data-hygiene purges are scheduled: `usage_events` (the existing
-- 90-day retention, now daily instead of weekly so each run deletes a day, not
-- a week) and the 15-minute rate-limit counter reaper. The groom sweep (it
-- archives memories according to retention policies), the expired-memory purge
-- (it deletes user data) and the stats export (needs vault secrets) change
-- behaviour or data and stay a deliberate, separate decision.
--
-- BACKLOG FIRST. `usage_events` holds rows older than 90 days that the first
-- scheduled purge would delete in one statement. Delete the backlog in
-- batches by hand before relying on the schedule:
--   delete from usage_events where id in (
--     select id from usage_events where created_at < now() - interval '90 days' limit 5000);
-- repeated until it deletes 0, then `vacuum (analyze) usage_events;`.
-- `memory_read_daily` (261k rows, 112 days old) and `audit_log` have no
-- retention defined and are left alone: pruning them needs a product decision.
--
-- LOCKS. `drop index` takes ACCESS EXCLUSIVE on a table that is being written
-- constantly. lock_timeout is 1 s per attempt and the drop is retried every 3 s
-- up to 20 times (~80 s) per index, like 00129, before the migration fails and
-- the deploy stops. No rewrite, no backfill.
--
-- UNDO. Recreate with the definitions from 00034 (tool_outcome, plan_outcome),
-- 00054 (user_client), 00056 (user_kind) and 00012 (audit_log_target_trgm_idx).

set local lock_timeout = '1s';

do $$
declare
  v_index   text;
  v_attempt integer;
  v_done    boolean;
begin
  foreach v_index in array array[
    'usage_events_user_client_idx',
    'usage_events_tool_outcome_idx',
    'usage_events_plan_outcome_idx',
    'usage_events_user_kind_idx',
    'audit_log_target_trgm_idx'
  ] loop
    v_done := false;
    for v_attempt in 1 .. 20 loop
      begin
        execute format('drop index if exists public.%I', v_index);
        v_done := true;
        exit;
      exception when lock_not_available then
        perform pg_sleep(3);
      end;
    end loop;

    if not v_done then
      raise exception 'could not drop %: its table stayed locked for ~80 s', v_index;
    end if;
  end loop;
end;
$$;

-- Schedule the data-hygiene purges. Idempotent: cron.schedule() upserts by job
-- name, so re-running it (or running it after pg_cron is enabled) is safe.
-- Returns what it did so an operator sees the result.
create or replace function lorekit_schedule_maintenance()
returns text
language plpgsql
security definer
set search_path = public
as $$
begin
  if not exists (select 1 from pg_extension where extname = 'pg_cron') then
    return 'pg_cron is not enabled; nothing scheduled';
  end if;

  perform cron.schedule(
    'lorekit-purge-old-usage-events',
    '0 2 * * *',
    $cron$select lorekit_purge_old_usage_events()$cron$
  );
  perform cron.schedule(
    'lorekit-purge-rate-limit-counters',
    '*/15 * * * *',
    $cron$select lorekit_purge_rate_limit_counters()$cron$
  );
  return 'scheduled: lorekit-purge-old-usage-events (daily 02:00 UTC), lorekit-purge-rate-limit-counters (every 15 min)';
end;
$$;

revoke execute on function lorekit_schedule_maintenance() from public, anon, authenticated;
grant execute on function lorekit_schedule_maintenance() to service_role;

select lorekit_schedule_maintenance();
