-- 00132 — give `memory_read_daily` a retention (35 days) and a daily purge job,
-- delete its backlog, and record why `usage_events` and `audit_log` keep theirs.
--
-- WHY. The hosted project is on the free tier, which caps the database at
-- 500 MB; production is at 317 MB. Three tables hold 168 MB of it:
--
--   table                rows     size    retention before this migration
--   usage_events        195k     96 MB    90 days (00034, scheduled daily by 00130)
--   memory_read_daily   261k     49 MB    NONE — 00084 "deferred" it; 00130 left it alone
--   audit_log            31k     24 MB    NONE
--
-- The retention is the longest window a shipped reader actually queries, never
-- shorter. Every reader was enumerated end to end (SQL function, REST route,
-- dashboard hook, CLI command, MCP tool):
--
--   memory_read_daily — ONE reader, `lorekit_memory_delivery_cost` (00128),
--     behind `GET /memories/utility`. The dashboard sends `since = now - 30
--     days` (`COST_WINDOW_DAYS`, packages/web/src/lib/lore-cost.ts), floored to
--     the UTC hour, and the comparison is at DAY grain
--     (`d.day >= p_since::date`), so the oldest day it can read is today - 31.
--     Nothing else reads the table: the lore-utility census and every
--     per-lesson chip read the LIFETIME counters on `memories` (`read_count`,
--     `opened_count`), which this migration does not touch.
--     Retention = 35 days: the 31 days the window needs plus four days of
--     slack, so a clock or timezone edge never clips the window.
--
--   usage_events — UNCHANGED at 90 days. Insights' longest preset is 90d and
--     the delta against the prior period reads the equal-length window before
--     it (`priorWindow` / `comparisonWindow`), so shipped readers reach back
--     180 days, and the Explorer's custom range has no ceiling. Retention
--     cannot go below 90 days without emptying a preset a reader can pick
--     today, and it is deliberately NOT raised to 180: that doubles the table,
--     the opposite of the goal. The prior-period half of the 90d delta is
--     therefore already empty at a retention of 90 days: a pre-existing limit,
--     not a regression here.
--
--   audit_log — UNCHANGED, no purge. Its default dashboard view is "All time"
--     and the product copy calls it "an append-only record of security-affecting
--     actions" (docs/architecture.md; 00010_audit_log.sql: not changeable "via
--     the API surface"). No documented requirement permits deleting it.
--
-- WHAT THIS MIGRATION DOES
--   1. `lorekit_purge_old_memory_read_daily(p_older_than interval default 35
--      days)` deletes rows whose `day` is older than the interval and returns
--      the count. service_role only, like `lorekit_purge_old_usage_events`.
--   2. `lorekit_schedule_maintenance()` (00130) also schedules
--      `lorekit-purge-old-memory-read-daily` daily at 02:15 UTC, after the
--      usage_events purge so the two never overlap. Idempotent; a no-op
--      without pg_cron, like the other jobs.
--   3. Deletes the backlog once by REWRITING the table (keep the recent rows,
--      TRUNCATE, re-insert), so the freed space is RETURNED to the database
--      size. A plain DELETE leaves dead tuples behind, and the free-tier cap
--      counts `pg_database_size`, so without the rewrite the 500 MB gauge would
--      not move. It holds ACCESS EXCLUSIVE for a ~64k-row copy (about a second)
--      and shares 00130's lock_timeout + retry loop, so a busy table makes the
--      deploy retry instead of hang. Writers (`lorekit_record_memory_reads`)
--      wait on the lock, then continue on the rewritten table.
--
-- IRREVERSIBLE: the deleted rows are gone. They are a derived day-rollup of
-- reads older than any window a reader can request; the lifetime counters on
-- `memories` that every other surface reads are unaffected.
--
-- CONSEQUENCE for API callers: `GET /memories/utility` with no `since`, or one
-- older than 35 days, sums only the days the table still holds, so its `cost`
-- figures stop growing past 35 days of history. The dashboard never asks for
-- more than 30 days.
--
-- UNDO: `select cron.unschedule('lorekit-purge-old-memory-read-daily')` and drop
-- the function. Deleted rows cannot be restored.

set local lock_timeout = '1s';

create or replace function lorekit_purge_old_memory_read_daily(
  p_older_than interval default interval '35 days'
)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_count integer;
begin
  -- `day` is a DATE: compare at day grain so the boundary day is kept whole.
  delete from memory_read_daily
   where day < (now() - p_older_than)::date;
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

revoke execute on function lorekit_purge_old_memory_read_daily(interval)
  from public, anon, authenticated;
grant execute on function lorekit_purge_old_memory_read_daily(interval) to service_role;

-- Same body as 00130 plus the new job.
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
    'lorekit-purge-old-memory-read-daily',
    '15 2 * * *',
    $cron$select lorekit_purge_old_memory_read_daily()$cron$
  );
  perform cron.schedule(
    'lorekit-purge-rate-limit-counters',
    '*/15 * * * *',
    $cron$select lorekit_purge_rate_limit_counters()$cron$
  );
  return 'scheduled: lorekit-purge-old-usage-events (daily 02:00 UTC), lorekit-purge-old-memory-read-daily (daily 02:15 UTC), lorekit-purge-rate-limit-counters (every 15 min)';
end;
$$;

revoke execute on function lorekit_schedule_maintenance() from public, anon, authenticated;
grant execute on function lorekit_schedule_maintenance() to service_role;

select lorekit_schedule_maintenance();

-- Delete the backlog and give the space back: copy the rows worth keeping,
-- TRUNCATE (a new, empty file), put them back in key order. Not DELETE +
-- CLUSTER or VACUUM FULL: inside one transaction those still copy the tuples
-- this very transaction just deleted (they count as "recently dead"), so the
-- file would not shrink. The lock is taken first and retried on a lock timeout,
-- like 00130's index drops: 20 attempts, 3 s apart (~80 s), then the deploy fails loudly.
-- A writer (lorekit_record_memory_reads) holds FOR UPDATE on the memories rows it
-- counts and then waits on our lock, while our re-insert's foreign-key check needs
-- FOR KEY SHARE on those same rows: a deadlock, so it is retried like a lock timeout.
-- The 35 days is the function default above; keep the two in step.
do $$
declare
  v_attempt integer;
  v_done    boolean := false;
begin
  for v_attempt in 1 .. 20 loop
    begin
      lock table public.memory_read_daily in access exclusive mode;
      create temp table memory_read_daily_keep on commit drop as
        select * from public.memory_read_daily
         where day >= (now() - interval '35 days')::date;
      truncate public.memory_read_daily;
      insert into public.memory_read_daily
        select * from memory_read_daily_keep order by memory_id, day, read_kind;
      drop table memory_read_daily_keep;
      v_done := true;
      exit;
    exception when lock_not_available or deadlock_detected then
      perform pg_sleep(3);
    end;
  end loop;

  if not v_done then
    raise exception 'could not purge memory_read_daily: the table stayed locked for ~80 s';
  end if;
end;
$$;
