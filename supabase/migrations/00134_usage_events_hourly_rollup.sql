-- 00134 — bound `usage_events` with an hourly rollup: keep 7 days of raw rows, keep
-- the history as one row per distinct (hour, user, tool, outcome, scope, client,
-- kind, host, correlation) tuple, and read the two as one.
--
-- THE BUG. The hosted project is on the free tier, which caps the database at
-- 500 MB (278 MB today). `usage_events` is the biggest traffic-driven table:
-- 202,699 rows, 102 MB (35 MB heap + 67 MB of indexes, ~0.5 KB a row), purged only
-- after 90 days. Its size follows CALL VOLUME. One client pushed it to 17.5k rows
-- a day (the history average is 2.1k), and 90 days of that is ~1.58M rows, ~775 MB:
-- more than the whole cap. 00132 could not fix it by retention alone, because the
-- longest reader window is 180 days (Insights' 90d preset plus its equal-length
-- comparison window) and the Explorer's custom range has no ceiling. The lever is
-- not how long a row is kept but how many rows one hour of traffic leaves behind.
--
-- MEASURED (production, read-only):
--   * 26,933 hourly rollup rows hold all 90 days (202k events): 7.5x fewer rows.
--   * The last four full days: 63,597 events became 968 rollup rows (66x). The
--     heavy client's 59,259 events became 470 rows. A rollup row exists per
--     DISTINCT TUPLE per hour, so a busier client adds counts, not rows.
--   * At most 19 distinct correlation ids in any (user, hour); 1,258 in 90 days.
--
-- EVERY READER (SQL function, REST route, dashboard hook, CLI, MCP tool). All five
-- read through ONE view now, `usage_events_all`, and none needs a per-event row:
--   lorekit_usage_stats             GET /memories/usage (Insights, Explorer, the
--                                   per-run drill-down with a correlation filter)
--   lorekit_read_activity           GET /memories/read-activity, hour OR day buckets
--   lorekit_usage_memory_count_peak the plan page's "how full was it"
--   lorekit_usage_runs              GET /memories/usage/runs (Settings > Runs, the
--                                   Insights rhythm grid)
--   lorekit_memory_neighbours       the run's session_kind in the memory graph
-- Nothing else reads the table (scripts/seed and scripts/telemetry only write).
-- Every aggregate they compute is additive (counts, sums, min/max, a distinct
-- count over a key the rollup keeps), so a rollup row answers exactly what its
-- events would have. Correlation ids stay in the key for that reason: runs and
-- their drill-down are group-bys over them, not per-event reads.
--
-- THE FIX.
--   1. `usage_events_hourly`: the rollup. One row per (UTC hour, user, tool_name,
--      outcome, scope_type, scope, client, kind, host, correlation_id) with
--      event_count, result_count, duration_ms (sums), memory_count_max,
--      session_kind (max), first_seen and last_seen. No unique index on that
--      11-column nullable key: the watermark below makes every raw row land in
--      the rollup exactly once, and each extra index is a write on every build.
--   2. `usage_rollup_state`: one row, two watermarks. Rollup rows with
--      bucket < purged_through and raw rows with created_at >= purged_through are
--      authoritative; the rest is ignored. A half-finished build therefore never
--      double counts, and the migration itself changes no reader output
--      (purged_through starts at -infinity, so every reader still reads raw).
--   3. `usage_events_all`: the view the readers use. UNION ALL of the raw tail and
--      the rollup, one shape (event_count, result_count, duration_ms, memory_count_max,
--      first_seen, last_seen, `at`). A rollup bucket belongs to the window that
--      contains its START, so a window and its equal-length comparison window
--      partition exactly. The ONLY approximation: for a window that reaches back
--      past the raw tail (older than 7 days), the hour straddling the window's old
--      edge is attributed whole to the older side. At most one hour, never a double
--      count, and windows inside the last 7 days stay exact to the second.
--   4. The five readers, same signatures and return shapes, now reading the view.
--   5. `lorekit_usage_rollup_verify(from, to)`: the equality check. Raw vs rollup
--      for a range, by (bucket, user, tool_name, outcome, scope_type, scope,
--      client, kind, host): events, records, duration and peak memory_count must
--      match exactly. Returns the groups that do not (none = equal).
--   6. `lorekit_usage_rollup_run(keep, rollup_keep, max_hours)`: build the rollup
--      for raw rows older than `keep` (7 days), VERIFY it, and only then delete
--      those raw rows. A mismatch raises, so nothing is deleted and
--      cron.job_run_details shows the failure. It also keeps the rollup to
--      `rollup_keep` (200 days = the readers' longest default window).
--      Per user and hour only the 50 busiest correlation ids keep their id (the
--      rest fold into "no correlation"; every event still counts), so a client
--      that mints a unique id per call cannot make the rollup grow with its calls.
--   7. `lorekit_schedule_maintenance()` schedules the job every six hours. The
--      90-day `lorekit_purge_old_usage_events` job stays as the backstop.
--
-- BACKFILL (nothing is deleted until the rollup is verified equal). This file
-- only creates structure; it moves no data and deletes nothing, per
-- REVIEW.md invariants 1-2 (no insert..select / delete over `usage_events` in a
-- migration). The BACKLOG is cleared by the job itself in chunks of at most
-- `p_max_hours` (168 = 7 days) per call: build that chunk, run
-- `lorekit_usage_rollup_verify` over it, delete exactly that chunk's raw rows if
-- the check is clean, advance the watermark. The ~83-day backlog is about twelve
-- calls, a few days at six hours apart; an operator can run
-- `select lorekit_usage_rollup_run();` by hand to go faster, and
-- `select * from lorekit_usage_rollup_verify(<from>, <to>)` at any time to see
-- the check on its own. Both are service-role only.
--
-- SPACE. Deleting rows frees pages for reuse, so the table stops growing at once,
-- but the file is only returned to the 500 MB gauge by a rewrite, and a rewrite of
-- `usage_events` is not allowed in a migration (REVIEW.md invariant 1). After the
-- backlog is gone a person runs `vacuum full usage_events;` once (ACCESS EXCLUSIVE
-- for about a second on ~90k live rows). docs/limits.md carries the numbers.
--
-- IRREVERSIBLE (once the job has run): raw rows older than 7 days are deleted for
-- good. What survives is every aggregate a reader computes, at hour grain, for 200
-- days. A reader never needs an individual event beyond 7 days; an operator's
-- ad-hoc per-event query does.
--
-- LATE ROWS. A raw row whose created_at is older than purged_through is invisible to
-- every reader and never rolled up. Production writers stamp now(), so they cannot
-- produce one; a backdated writer (the preview seed) must not write behind the
-- watermark. Inside one job chunk this cannot happen either: the job takes SHARE ROW
-- EXCLUSIVE on usage_events (blocks inserts, not reads) before it builds, so every
-- row of the chunk is committed and visible to build, verify and delete alike.
--
-- LOCK WINDOW. The migration creates new tables, one view and replaces functions only;
-- it takes no lock on `usage_events` and touches no row. The JOB holds SHARE ROW
-- EXCLUSIVE on it for one chunk (about 100 ms for a 7-day backlog chunk, milliseconds
-- once caught up), under a 5 s lock_timeout so a stuck writer fails the run, not the app. `create or replace function` does
-- not change a grant, so every reader keeps the grants it had.
--
-- UNDO: `select cron.unschedule('lorekit-rollup-usage-events')` stops the job; the
-- readers keep working. Deleted raw rows cannot be restored.

set local lock_timeout = '5s';

-- ── 1. the rollup ────────────────────────────────────────────────────────
create table if not exists usage_events_hourly (
  bucket           timestamptz not null,   -- UTC hour start
  user_id          uuid references auth.users on delete set null,   -- like usage_events (00034): history survives an account delete, anonymised
  tool_name        text not null,
  outcome          text not null,
  scope_type       text,
  scope            text,
  client           text,
  kind             text,
  host             text,
  correlation_id   text,
  session_kind     text,                   -- max over the rows it summarises
  event_count      bigint  not null,
  result_count     bigint  not null default 0,
  duration_ms      bigint  not null default 0,
  memory_count_max integer,
  first_seen       timestamptz not null,
  last_seen        timestamptz not null
);

-- No policies, like `memory_read_daily` (00084): only SECURITY DEFINER functions
-- and the service role read it, and the API roles must not see aggregated usage.
alter table usage_events_hourly enable row level security;
revoke all on usage_events_hourly from public, anon, authenticated;

-- Per-user window scans (stats, read activity, peak) and the cascade on user delete.
create index if not exists usage_events_hourly_user_bucket_idx
  on usage_events_hourly (user_id, bucket desc);
comment on index usage_events_hourly_user_bucket_idx is
  '00134: serves usage_events_all''s per-user bucket range scans and the auth.users on-delete cascade.';

-- The run list and the run drill-down filter on (user, correlation_id).
create index if not exists usage_events_hourly_user_corr_idx
  on usage_events_hourly (user_id, correlation_id, bucket)
  where correlation_id is not null;
comment on index usage_events_hourly_user_corr_idx is
  '00134: serves lorekit_usage_runs and lorekit_usage_stats(p_correlation_id) over the rollup.';

comment on table usage_events_hourly is
  '00134: hourly rollup of usage_events, one row per distinct (hour, user, tool, outcome, scope, client, kind, host, correlation_id). Authoritative for buckets older than usage_rollup_state.purged_through.';

-- ── 2. the watermarks ────────────────────────────────────────────────────
create table if not exists usage_rollup_state (
  id             boolean primary key default true check (id),
  rolled_through timestamptz not null default '-infinity',
  purged_through timestamptz not null default '-infinity'
);
insert into usage_rollup_state (id) values (true) on conflict do nothing;
alter table usage_rollup_state enable row level security;
revoke all on usage_rollup_state from public, anon, authenticated;

comment on table usage_rollup_state is
  '00134: single row. Rollup rows below purged_through and raw rows at or above it are authoritative; everything else is ignored by usage_events_all.';

-- ── 3. the one view every reader uses ────────────────────────────────────
create or replace view usage_events_all as
  select e.created_at                       as at,
         e.user_id, e.tool_name, e.outcome, e.scope_type, e.scope, e.client, e.kind, e.host,
         e.correlation_id, e.session_kind,
         1::bigint                          as event_count,
         coalesce(e.result_count, 0)::bigint as result_count,
         coalesce(e.duration_ms, 0)::bigint  as duration_ms,
         e.memory_count                     as memory_count_max,
         e.created_at                       as first_seen,
         e.created_at                       as last_seen
    from usage_events e
   where e.created_at >= (select s.purged_through from usage_rollup_state s)
  union all
  select h.bucket,
         h.user_id, h.tool_name, h.outcome, h.scope_type, h.scope, h.client, h.kind, h.host,
         h.correlation_id, h.session_kind,
         h.event_count, h.result_count, h.duration_ms, h.memory_count_max,
         h.first_seen, h.last_seen
    from usage_events_hourly h
   where h.bucket < (select s.purged_through from usage_rollup_state s);

revoke all on usage_events_all from public, anon, authenticated;

comment on view usage_events_all is
  '00134: raw usage_events at or after usage_rollup_state.purged_through UNION ALL the hourly rollup before it, in one shape. Owner-only; the readers are SECURITY DEFINER and apply their own user filter.';

-- ── 4. the five readers, same signatures, reading the view ──────────────
-- Each body is the one that is live today (00079, 00080, 00081, 00083, 00122)
-- with exactly two kinds of change: `usage_events` becomes `usage_events_all`
-- (and `created_at` its `at`), and a per-event `count(*)` / `min` / `max` becomes
-- the sum / min / max of the rollup columns that carry the same fact. Return
-- types are unchanged, so `create or replace` keeps every grant and comment.

-- lorekit_usage_stats (00079)
create or replace function lorekit_usage_stats(
  p_user_id        uuid,
  p_since          timestamptz default null,
  p_until          timestamptz default null,
  p_correlation_id text        default null
)
returns table (
  tool_name         text,
  outcome           text,
  scope_type        text,
  client            text,
  kind              text,
  host              text,
  event_count       bigint,
  record_count      bigint,
  total_duration_ms bigint
)
language plpgsql
stable
security definer
set search_path = public
as $$
#variable_conflict use_column
begin
  return query
    with visible as (
      select e.*
        from usage_events_all e
       where (
               (p_user_id is null and auth.role() = 'service_role')
               or e.user_id = p_user_id
             )
         and (p_since is null or e.at >= p_since)
         and (p_until is null or e.at <  p_until)
         and (p_correlation_id is null or e.correlation_id = p_correlation_id)
    ),
    top_hosts as (
      select v.host
        from visible v
       where v.host is not null
       group by v.host
       order by sum(v.event_count) desc, v.host asc
       limit 20
    )
    select
        v.tool_name,
        v.outcome,
        v.scope_type,
        v.client,
        v.kind,
        case
          when v.host is null then null
          when v.host in (select th.host from top_hosts th) then v.host
          else 'other'
        end as host,
        sum(v.event_count)::bigint        as event_count,
        coalesce(sum(v.result_count), 0)::bigint as record_count,
        coalesce(sum(v.duration_ms), 0)::bigint  as total_duration_ms
      from visible v
     group by v.tool_name, v.outcome, v.scope_type, v.client, v.kind,
       case
         when v.host is null then null
         when v.host in (select th.host from top_hosts th) then v.host
         else 'other'
       end
     order by event_count desc, v.tool_name asc;
end;
$$;

-- lorekit_read_activity (00080)
create or replace function lorekit_read_activity(
  p_user_id uuid,
  p_bucket  text        default 'day',
  p_since   timestamptz default null,
  p_until   timestamptz default null,
  p_scope   text        default null,
  -- The CALLING KEY's scope allowlist (00068). No org parameters: `usage_events`
  -- is a per-user ledger with no org_id, so there is no tenancy axis to narrow.
  p_key_scopes text[] default '{}'
)
returns table (bucket timestamptz, scope text, read_kind text, count bigint)
language plpgsql
stable
security definer
set search_path = public
as $$
#variable_conflict use_column
declare
  v_actor uuid := case
    when auth.role() = 'service_role' then coalesce(p_user_id, auth.uid())
    else auth.uid()
  end;
begin
  if p_bucket is null or p_bucket not in ('hour', 'day') then
    raise exception 'invalid bucket %, expected hour or day', p_bucket
      using errcode = '22023';
  end if;

  return query
    select date_trunc(p_bucket, ue.at at time zone 'UTC') at time zone 'UTC' as bucket,
           ue.scope as scope,
           case when ue.tool_name = 'memory.read' then 'targeted' else 'bulk' end as read_kind,
           sum(ue.result_count)::bigint as count
      from usage_events_all ue
     where (
             (v_actor is null and auth.role() = 'service_role')
             or ue.user_id = v_actor
           )
       and ue.tool_name in ('memory.read', 'memory.list', 'memory.search',
                            'memory.list_archived')
       -- The dashboard reading lore in order to DRAW this chart is not a read
       -- the chart should report. `is distinct from` (not `<>`) because the
       -- column is nullable and `null <> 'dashboard'` is null, which would
       -- silently drop every unattributed event — including every row written
       -- before this migration.
       and ue.client is distinct from 'dashboard'
       -- The calling key's scope allowlist (00068). A NULL scope is an
       -- unattributable read: it names nothing, so it leaks nothing, and it is
       -- passed through rather than dropped.
       and (ue.scope is null or lorekit_api_token_scope_allowed(p_key_scopes, ue.scope))
       -- The optional per-scope filter. `=`, not `is not distinct from`: a
       -- caller asking for a named scope wants events attributed to it, never
       -- the unattributable NULL-scope remainder.
       and (p_scope is null or ue.scope = p_scope)
       and (p_since is null or ue.at >= p_since)
       and (p_until is null or ue.at <  p_until)
     group by 1, ue.scope,
       case when ue.tool_name = 'memory.read' then 'targeted' else 'bulk' end
    having sum(ue.result_count) > 0
     -- Bucket, scope, THEN read_kind: extends 00051/00069's tiebreak with the
     -- new dimension rather than replacing it, so intra-bucket row order
     -- stays a total order now that a (bucket, scope) pair can hold two rows.
     order by 1 asc, ue.scope asc, read_kind asc;
end;
$$;

-- lorekit_usage_memory_count_peak (00081)
create or replace function lorekit_usage_memory_count_peak(
  p_user_id uuid,
  p_since   timestamptz default null,
  p_until   timestamptz default null
)
returns integer
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_actor uuid := case
    when auth.role() = 'service_role' then p_user_id
    else auth.uid()
  end;
  v_peak integer;
begin
  -- No specific account to report on — service-role with no target user.
  if v_actor is null then
    return null;
  end if;

  select max(e.memory_count_max) into v_peak
    from usage_events_all e
   where e.user_id = v_actor
     and e.memory_count_max is not null
     and (p_since is null or e.at >= p_since)
     and (p_until is null or e.at <  p_until);

  return v_peak;
end;
$$;

-- lorekit_usage_runs (00083)
create or replace function lorekit_usage_runs(
  p_user_id             uuid,
  p_since               timestamptz default null,
  p_until               timestamptz default null,
  p_cursor_last_seen    timestamptz default null,
  p_cursor_correlation_id text      default null,
  p_limit               integer     default 20
)
returns table (
  correlation_id  text,
  session_kind    text,
  first_seen      timestamptz,
  last_seen       timestamptz,
  read_events     bigint,
  records_read    bigint,
  write_events    bigint,
  distinct_scopes bigint,
  total_duration_ms bigint
)
language plpgsql
stable
security definer
set search_path = public
as $$
#variable_conflict use_column
declare
  v_actor uuid := case
    when auth.role() = 'service_role' then coalesce(p_user_id, auth.uid())
    else auth.uid()
  end;
  v_limit integer := least(greatest(coalesce(p_limit, 20), 1), 100);
  -- usage-stats.ts's READ_TOOL_NAMES / WRITE_TOOL_NAMES, spelled out here
  -- since SQL cannot import the TypeScript source of truth. Keep in step by
  -- hand if that list ever changes.
  v_read_tools  text[] := array['memory.read', 'memory.list', 'memory.search',
                                 'memory.scopes', 'memory.list_archived',
                                 'memory.usage', 'org.list', 'org.get',
                                 'member.list', 'member.invite_list'];
  v_write_tools text[] := array['memory.write', 'memory.delete', 'memory.archive',
                                 'memory.restore', 'memory.purge', 'memory.purge_expired',
                                 'org.create', 'org.rename', 'org.delete',
                                 'member.role_change', 'member.remove',
                                 'member.invite', 'member.revoke'];
begin
  return query
    with runs as (
      select
          ue.correlation_id,
          -- A run is assumed internally consistent (one CLI invocation's
          -- environment does not change mid-run); max() is a simplification
          -- for the rare case a correlation id is reused across differing
          -- session_kind values, not a claim that every event agreed.
          max(ue.session_kind) as session_kind,
          min(ue.first_seen) as first_seen,
          max(ue.last_seen) as last_seen,
          coalesce(sum(ue.event_count) filter (where ue.tool_name = any(v_read_tools)), 0)::bigint as read_events,
          coalesce(sum(ue.result_count) filter (where ue.tool_name = any(v_read_tools)), 0)::bigint as records_read,
          coalesce(sum(ue.event_count) filter (where ue.tool_name = any(v_write_tools)), 0)::bigint as write_events,
          count(distinct ue.scope) filter (where ue.scope is not null) as distinct_scopes,
          coalesce(sum(ue.duration_ms), 0)::bigint as total_duration_ms
        from usage_events_all ue
       where (
               (v_actor is null and auth.role() = 'service_role')
               or ue.user_id = v_actor
             )
         and ue.correlation_id is not null
         and (p_since is null or ue.at >= p_since)
         and (p_until is null or ue.at <  p_until)
       group by ue.correlation_id
    )
    select r.correlation_id, r.session_kind, r.first_seen, r.last_seen,
           r.read_events, r.records_read, r.write_events, r.distinct_scopes,
           r.total_duration_ms
      from runs r
     where p_cursor_last_seen is null
        or (r.last_seen, r.correlation_id) < (p_cursor_last_seen, p_cursor_correlation_id)
     order by r.last_seen desc, r.correlation_id desc
     limit v_limit;
end;
$$;

-- lorekit_memory_neighbours (00122): only the run's session_kind reads the table
create or replace function lorekit_memory_neighbours(
  p_user_id    uuid,
  p_memory_id  uuid,
  p_limit      integer default 20,
  p_key_scopes text[]  default '{}'
)
returns table (
  kind           text,         -- co_cited | cited_by | cites | supersedes | superseded_by | run
  memory_id      uuid,         -- null for kind = 'run'
  scope          text,
  key            text,
  weight         integer,      -- shared runs (co_cited) / citations; 1 for lineage
  last_at        timestamptz,
  correlation_id text,         -- kind = 'run' only
  session_kind   text          -- kind = 'run' only
)
language plpgsql
stable
security definer
set search_path = public
as $$
#variable_conflict use_column
declare
  v_actor uuid := case
    when auth.role() = 'service_role' then coalesce(p_user_id, auth.uid())
    else auth.uid()
  end;
  v_limit integer := least(greatest(coalesce(p_limit, 20), 1), 50);
  v_super uuid;
begin
  -- The focus memory must itself be visible to the caller. A memory the caller
  -- cannot see yields NO rows — indistinguishable from "no connections", so the
  -- route is not an existence oracle for someone else's id.
  if not exists (
    select 1 from memories f
     where f.id = p_memory_id
       and (
             (v_actor is null and auth.role() = 'service_role')
             or (f.user_id = v_actor and f.org_id is null)
           )
       and lorekit_api_token_scope_allowed(p_key_scopes, f.scope)
  ) then
    return;
  end if;

  select f.supersedes into v_super from memories f where f.id = p_memory_id;

  return query
  with visible as (
    select m.id, m.scope, m.key
      from memories m
     where (
             (v_actor is null and auth.role() = 'service_role')
             or (m.user_id = v_actor and m.org_id is null)
           )
       and m.archived_at is null
       and (m.expires_at is null or m.expires_at > now())
       and lorekit_api_token_scope_allowed(p_key_scopes, m.scope)
  ),
  -- lessons cited in the same run as the focus memory
  co as (
    select b.cited_memory_id as other_id,
           count(distinct a.correlation_id)::integer as w,
           max(a.created_at) as last_at
      from memory_citations a
      join memory_citations b
        on b.user_id = a.user_id
       and b.correlation_id = a.correlation_id
       and b.cited_memory_id <> a.cited_memory_id
     where a.cited_memory_id = p_memory_id
       and a.correlation_id is not null
       and (v_actor is null or a.user_id = v_actor)
     group by b.cited_memory_id
  ),
  -- retrospectives that credited the focus memory
  cby as (
    select c.citing_memory_id as other_id, count(*)::integer as w, max(c.created_at) as last_at
      from memory_citations c
     where c.cited_memory_id = p_memory_id
       and c.citing_memory_id is not null
       and (v_actor is null or c.user_id = v_actor)
     group by c.citing_memory_id
  ),
  -- lessons the focus memory (as a retrospective) credited
  cts as (
    select c.cited_memory_id as other_id, count(*)::integer as w, max(c.created_at) as last_at
      from memory_citations c
     where c.citing_memory_id = p_memory_id
       and (v_actor is null or c.user_id = v_actor)
     group by c.cited_memory_id
  ),
  edges as (
    select 'co_cited'::text as kind, co.other_id, co.w, co.last_at from co
    union all select 'cited_by',  cby.other_id, cby.w, cby.last_at from cby
    union all select 'cites',     cts.other_id, cts.w, cts.last_at from cts
    union all select 'supersedes', v_super, 1, null::timestamptz where v_super is not null
    union all select 'superseded_by', s.id, 1, s.updated_at
      from memories s where s.supersedes = p_memory_id
  ),
  ranked as (
    select e.kind, v.id as memory_id, v.scope, v.key, e.w as weight, e.last_at,
           row_number() over (partition by e.kind order by e.w desc, e.last_at desc nulls last, v.id) as rn
      from edges e
      join visible v on v.id = e.other_id
  ),
  runs as (
    select c.correlation_id,
           max(c.created_at) as last_at,
           count(*)::integer as cited_count
      from memory_citations c
     where c.cited_memory_id = p_memory_id
       and c.correlation_id is not null
       and (v_actor is null or c.user_id = v_actor)
     group by c.correlation_id
     order by max(c.created_at) desc
     limit v_limit
  )
  select r.kind, r.memory_id, r.scope, r.key, r.weight, r.last_at,
         null::text, null::text
    from ranked r
   where r.rn <= v_limit
  union all
  select 'run'::text, null::uuid, null::text, null::text, rn.cited_count, rn.last_at,
         rn.correlation_id,
         (select max(u.session_kind) from usage_events_all u
           where u.correlation_id = rn.correlation_id
             and (v_actor is null or u.user_id = v_actor))
    from runs rn;
end;
$$;


-- ── 5. the equality check ────────────────────────────────────────────────
-- Raw `usage_events` vs the rollup for [p_from, p_to), grouped by every
-- dimension the readers filter or group on EXCEPT correlation_id (the job may fold
-- an over-cap correlation id into NULL, which moves rows between correlation
-- groups but never changes a total). The two sides are aggregated separately
-- and compared by summing them in one UNION ALL group-by, which hashes NULLs as
-- equal; a join on nullable columns would need IS NOT DISTINCT FROM and degrade
-- to a nested loop over ~100k groups.
create or replace function lorekit_usage_rollup_verify(
  p_from timestamptz,
  p_to   timestamptz
)
returns table (
  bucket          timestamptz,
  user_id         uuid,
  tool_name       text,
  outcome         text,
  scope_type      text,
  scope           text,
  client          text,
  kind            text,
  host            text,
  raw_events      bigint,
  rollup_events   bigint,
  raw_records     bigint,
  rollup_records  bigint,
  raw_duration_ms bigint,
  rollup_duration_ms bigint,
  raw_peak        integer,
  rollup_peak     integer
)
language plpgsql
stable
security definer
set search_path = public
as $$
#variable_conflict use_column
begin
  return query
    with sides as (
      select date_trunc('hour', e.created_at, 'UTC') as bucket,
             e.user_id, e.tool_name, e.outcome, e.scope_type, e.scope, e.client, e.kind, e.host,
             count(*)::bigint                       as raw_events,
             0::bigint                              as rollup_events,
             coalesce(sum(e.result_count), 0)::bigint as raw_records,
             0::bigint                              as rollup_records,
             coalesce(sum(e.duration_ms), 0)::bigint  as raw_duration_ms,
             0::bigint                              as rollup_duration_ms,
             max(e.memory_count)                    as raw_peak,
             null::integer                          as rollup_peak
        from usage_events e
       where e.created_at >= p_from and e.created_at < p_to
       group by 1, 2, 3, 4, 5, 6, 7, 8, 9
      union all
      select h.bucket,
             h.user_id, h.tool_name, h.outcome, h.scope_type, h.scope, h.client, h.kind, h.host,
             0::bigint, sum(h.event_count)::bigint,
             0::bigint, sum(h.result_count)::bigint,
             0::bigint, sum(h.duration_ms)::bigint,
             null::integer, max(h.memory_count_max)
        from usage_events_hourly h
       where h.bucket >= p_from and h.bucket < p_to
       group by 1, 2, 3, 4, 5, 6, 7, 8, 9
    )
    select s.bucket, s.user_id, s.tool_name, s.outcome, s.scope_type, s.scope, s.client, s.kind, s.host,
           sum(s.raw_events)::bigint, sum(s.rollup_events)::bigint,
           sum(s.raw_records)::bigint, sum(s.rollup_records)::bigint,
           sum(s.raw_duration_ms)::bigint, sum(s.rollup_duration_ms)::bigint,
           max(s.raw_peak), max(s.rollup_peak)
      from sides s
     group by s.bucket, s.user_id, s.tool_name, s.outcome, s.scope_type, s.scope, s.client, s.kind, s.host
    having sum(s.raw_events)      <> sum(s.rollup_events)
        or sum(s.raw_records)     <> sum(s.rollup_records)
        or sum(s.raw_duration_ms) <> sum(s.rollup_duration_ms)
        or max(s.raw_peak) is distinct from max(s.rollup_peak)
     order by s.bucket, s.user_id, s.tool_name;
end;
$$;

revoke execute on function lorekit_usage_rollup_verify(timestamptz, timestamptz) from public, anon, authenticated;
grant  execute on function lorekit_usage_rollup_verify(timestamptz, timestamptz) to service_role;

comment on function lorekit_usage_rollup_verify(timestamptz, timestamptz) is
  'Rows where usage_events and usage_events_hourly disagree over [p_from, p_to), by (hour, user, tool, outcome, scope_type, scope, client, kind, host): events, records, duration, peak memory_count. No rows = equal. Service role only; read-only.';

-- ── 6. build, verify, then delete ────────────────────────────────────────
create or replace function lorekit_usage_rollup_run(
  p_keep        interval default interval '7 days',
  p_rollup_keep interval default interval '200 days',
  p_max_hours   integer  default 168
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_state    usage_rollup_state%rowtype;
  v_from     timestamptz;
  v_to       timestamptz;
  v_horizon  timestamptz := date_trunc('hour', now() - p_keep, 'UTC');
  v_built    bigint := 0;
  v_deleted  bigint := 0;
  v_expired  bigint := 0;
  v_bad      bigint;
begin
  -- Writers (ROW EXCLUSIVE) wait here, so every row of the chunk is committed before
  -- the build reads it and none can commit between build, verify and delete. A stuck
  -- writer fails this run after 5 s and the next run retries.
  set local lock_timeout = '5s';
  lock table usage_events in share row exclusive mode;
  -- One run at a time: a second caller waits here and then finds an empty range.
  select * into v_state from usage_rollup_state where id for update;

  v_from := v_state.rolled_through;
  if v_from = '-infinity' then
    -- First run: start at the hour of the oldest raw row (a one-off sequential scan).
    v_from := date_trunc('hour', (select min(created_at) from usage_events), 'UTC');
  end if;

  if v_from is not null and v_from < v_horizon then
    v_to := least(v_horizon, v_from + make_interval(hours => greatest(p_max_hours, 1)));

    -- (a) BUILD. A correlation id outside a (user, hour)'s 50 busiest folds into
    -- NULL, so unique-id-per-call traffic cannot grow the rollup with its calls.
    with raw as (
      select date_trunc('hour', e.created_at, 'UTC') as bucket, e.*
        from usage_events e
       where e.created_at >= v_from and e.created_at < v_to
    ),
    ranked as (
      select r.bucket, r.user_id, r.correlation_id,
             row_number() over (partition by r.bucket, r.user_id
                                order by count(*) desc, r.correlation_id) as rn
        from raw r
       where r.correlation_id is not null
       group by r.bucket, r.user_id, r.correlation_id
    ),
    keyed as (
      select r.*,
             case when r.correlation_id is null then null
                  when k.rn <= 50 then r.correlation_id
                  else null end as eff_correlation_id
        from raw r
        left join ranked k
          on k.bucket = r.bucket
         and k.user_id is not distinct from r.user_id
         and k.correlation_id = r.correlation_id
    )
    insert into usage_events_hourly (
      bucket, user_id, tool_name, outcome, scope_type, scope, client, kind, host,
      correlation_id, session_kind, event_count, result_count, duration_ms,
      memory_count_max, first_seen, last_seen)
    select k.bucket, k.user_id, k.tool_name, k.outcome, k.scope_type, k.scope, k.client, k.kind, k.host,
           k.eff_correlation_id, max(k.session_kind), count(*),
           coalesce(sum(k.result_count), 0), coalesce(sum(k.duration_ms), 0),
           max(k.memory_count), min(k.created_at), max(k.created_at)
      from keyed k
     group by k.bucket, k.user_id, k.tool_name, k.outcome, k.scope_type, k.scope, k.client, k.kind, k.host,
              k.eff_correlation_id;
    get diagnostics v_built = row_count;

    -- (b) VERIFY. Any disagreement aborts the whole call: the build above rolls
    -- back, no raw row is deleted, and the failure shows in cron.job_run_details.
    select count(*) into v_bad from lorekit_usage_rollup_verify(v_from, v_to);
    if v_bad > 0 then
      raise exception 'usage rollup verification failed: % group(s) differ between usage_events and usage_events_hourly in [%, %); nothing was deleted',
        v_bad, v_from, v_to;
    end if;

    -- (c) DELETE exactly the verified chunk, then move both watermarks.
    delete from usage_events where created_at >= v_from and created_at < v_to;
    get diagnostics v_deleted = row_count;
    update usage_rollup_state set rolled_through = v_to, purged_through = v_to where id;
  end if;

  -- (d) The rollup itself is bounded: nothing reads further back than this.
  delete from usage_events_hourly where bucket < now() - p_rollup_keep;
  get diagnostics v_expired = row_count;

  select * into v_state from usage_rollup_state where id;
  return jsonb_build_object(
    'built_rows',     v_built,
    'raw_deleted',    v_deleted,
    'rollup_expired', v_expired,
    'rolled_through', v_state.rolled_through,
    'purged_through', v_state.purged_through);
end;
$$;

revoke execute on function lorekit_usage_rollup_run(interval, interval, integer) from public, anon, authenticated;
grant  execute on function lorekit_usage_rollup_run(interval, interval, integer) to service_role;

comment on function lorekit_usage_rollup_run(interval, interval, integer) is
  'Rolls usage_events rows older than p_keep (7 days) into usage_events_hourly in chunks of at most p_max_hours, verifies the chunk with lorekit_usage_rollup_verify, and only then deletes its raw rows and advances the watermarks; a mismatch raises and deletes nothing. Also deletes rollup rows older than p_rollup_keep (200 days). Per user and hour, only the 50 busiest correlation ids keep their id. Service role only.';

-- ── 7. the schedule ──────────────────────────────────────────────────────
-- Same body as 00132 plus the rollup job. The usage_events purge (90 days) stays as
-- the backstop: it only ever deletes what the rollup run has not got to yet.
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
  perform cron.schedule(
    'lorekit-rollup-usage-events',
    '5 */6 * * *',
    $cron$select lorekit_usage_rollup_run()$cron$
  );
  return 'scheduled: lorekit-purge-old-usage-events (daily 02:00 UTC), lorekit-purge-old-memory-read-daily (daily 02:15 UTC), lorekit-purge-rate-limit-counters (every 15 min), lorekit-rollup-usage-events (every 6 hours at :05)';
end;
$$;

revoke execute on function lorekit_schedule_maintenance() from public, anon, authenticated;
grant execute on function lorekit_schedule_maintenance() to service_role;

select lorekit_schedule_maintenance();
