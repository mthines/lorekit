-- 00133 — bound what ONE API token can consume (per-minute AND per-day).
--
-- WHY. The hosted project went over its free-tier edge-invocation quota
-- (~594k/month against 500k) and one API token made ~98% of it: about 18,000
-- `GET /memories` calls a day, roughly 12 a minute. Two things let that happen:
--
--   1. The per-user limit (00004, 120/min) was never in its way. REST reads do
--      not call it at all (only the MCP transport, `POST /memories` and the
--      purge routes do), and one account holds many tokens that share it.
--   2. A per-MINUTE limit could not have stopped it anyway. 12/min is a tenth
--      of 120/min; any per-minute number low enough to catch it would break the
--      legitimate bursts measured over 30 days (a CLI bulk push peaks at 73/min
--      for one account, MCP bursts at 41). What separates the runaway client is
--      its DAILY volume: 18k, against a largest legitimate (user, client) day
--      of 3,732 and a typical one in the hundreds.
--
-- WHAT. A per-token check keyed by `api_tokens.id`, reusing the existing counter
-- table and the existing limit resolver instead of adding machinery:
--
--   * `rate_limit_counters` gains `window_seconds`, and the primary key becomes
--     (user_id, window_start, window_seconds). Without it a daily window and a
--     minute window that start at the same instant (00:00 UTC) are one row. The
--     `user_id` column keeps its name and now holds either a user id (the
--     per-user check) or an `api_tokens.id` (the per-token check). Both are
--     random uuids and the table has no foreign key, so they cannot collide.
--   * `lorekit_purge_rate_limit_counters` now keeps a row until its WINDOW has
--     been over for `p_older_than`, not until it STARTED that long ago. A daily
--     row starts at midnight, so the old rule deleted it at the first purge
--     (every 15 minutes) and a daily cap would have reset itself within the hour.
--   * The limits live where every other limit lives. `plans` carries the free
--     defaults (`token_requests_per_minute`, `token_requests_per_day`),
--     `user_limits` carries a nullable per-user override that applies to each of
--     that user's tokens, and `lorekit_get_limit` / `lorekit_default_limit`
--     resolve them like `requests_per_minute`. No number is in app code.
--   * `lorekit_check_token_rate_limit(token, user)` counts one request against
--     both windows in ONE round trip and says which window refused it.
--
-- THE DEFAULTS (free plan), grounded in usage_events over the last 30 days:
--   per minute 240 — above every measured legitimate per-account burst except
--     one owner-CLI bulk run (475/min, which the CLI paces and retries on
--     Retry-After); it is a runaway-loop guard, not the lever against polling.
--   per day 5,000 — 1.3x the largest legitimate account-day (3,732), a quarter
--     of the runaway token's 18-19k, and ~150k invocations a month per token at
--     worst, so the project fits its quota with the heavy token capped.
-- Raise either for one user with `user_limits`, or for everyone on the plan
-- with `plans`. A refused request is still an edge invocation: this bounds
-- database work and gives a well-behaved client a Retry-After to back off on.
--
-- NOT CHANGED. `lorekit_check_rate_limit`'s signature and result, every caller
-- of it, and the per-user 120/min default. Service-role, JWT and BYOD callers
-- carry no token id and are never checked.

-- LOCK WINDOW. One transaction, so every lock is held until it ends. The
-- primary-key swap takes ACCESS EXCLUSIVE on `rate_limit_counters`, which every
-- authenticated request writes; it is UNLOGGED and holds only recent windows
-- (a few thousand rows at most), so the rebuild takes milliseconds. Fail the
-- push fast rather than queueing every request behind a stuck lock.
set local lock_timeout = '5s';

-- 1. Limit config: plan defaults + per-user override (both nullable-safe).
alter table plans
  add column if not exists token_requests_per_minute integer not null default 240,
  add column if not exists token_requests_per_day    integer not null default 5000;

alter table user_limits
  add column if not exists token_requests_per_minute integer,
  add column if not exists token_requests_per_day    integer;

-- 2. Counter windows: the window length is part of a row's identity.
alter table rate_limit_counters
  add column if not exists window_seconds integer not null default 60;

alter table rate_limit_counters drop constraint rate_limit_counters_pkey;
alter table rate_limit_counters add primary key (user_id, window_start, window_seconds);

-- 3. The per-user check, unchanged in behaviour: it writes the new key column.
create or replace function lorekit_check_rate_limit(
  p_user_id        uuid,
  p_window_seconds integer default 60
)
returns table(
  allowed             boolean,
  current_count       integer,
  limit_value         integer,
  retry_after_seconds integer
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_window_start timestamptz;
  v_limit        integer;
  v_count        integer;
  v_retry_after  integer;
begin
  v_window_start := to_timestamp(floor(extract(epoch from now()) / p_window_seconds) * p_window_seconds);
  v_limit := lorekit_get_limit(p_user_id, 'requests_per_minute');

  insert into rate_limit_counters (user_id, window_start, window_seconds, count)
  values (p_user_id, v_window_start, p_window_seconds, 1)
  on conflict (user_id, window_start, window_seconds)
  do update set count = rate_limit_counters.count + 1
  returning rate_limit_counters.count into v_count;

  v_retry_after := ceil(extract(epoch from (v_window_start + (p_window_seconds || ' seconds')::interval - now())))::integer;
  if v_retry_after < 0 then
    v_retry_after := 0;
  end if;

  return query select (v_count <= v_limit), v_count, v_limit, v_retry_after;
end;
$$;

-- 4. Reaper: a row is dead once its window has been over for `p_older_than`.
--    The `window_start <` predicate is the index-friendly pre-filter; the
--    second predicate is the real rule and spares an open daily window.
create or replace function lorekit_purge_rate_limit_counters(
  p_older_than interval default interval '1 hour'
)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_count integer;
begin
  delete from rate_limit_counters
   where window_start < now() - p_older_than
     and window_start + make_interval(secs => window_seconds) < now() - p_older_than;
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

-- 5. Config resolution: two new keys, same precedence as the others
--    (user_limits override > plan > free default).
create or replace function lorekit_default_limit(p_key text)
returns integer
language sql
stable
security definer
set search_path = public
as $$
  select case p_key
    when 'max_memories'               then (select max_memories               from plans where name = 'free')
    when 'requests_per_minute'        then (select requests_per_minute        from plans where name = 'free')
    when 'token_requests_per_minute'  then (select token_requests_per_minute  from plans where name = 'free')
    when 'token_requests_per_day'     then (select token_requests_per_day     from plans where name = 'free')
    else null
  end;
$$;

create or replace function lorekit_get_limit(p_user_id uuid, p_key text)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_override    integer;
  v_plan_name   text;
  v_plan_limit  integer;
begin
  -- Step 1: per-user manual override (highest precedence).
  if p_key = 'max_memories' then
    select max_memories into v_override from user_limits where user_id = p_user_id;
  elsif p_key = 'requests_per_minute' then
    select requests_per_minute into v_override from user_limits where user_id = p_user_id;
  elsif p_key = 'token_requests_per_minute' then
    select token_requests_per_minute into v_override from user_limits where user_id = p_user_id;
  elsif p_key = 'token_requests_per_day' then
    select token_requests_per_day into v_override from user_limits where user_id = p_user_id;
  end if;
  if v_override is not null then
    return v_override;
  end if;

  -- Step 2: plan-based limit (falls back to 'free' when no row exists).
  select coalesce(up.plan_name, 'free')
    into v_plan_name
    from user_plans up
   where up.user_id = p_user_id;

  if v_plan_name is null then
    v_plan_name := 'free';
  end if;

  if p_key = 'max_memories' then
    select max_memories into v_plan_limit from plans where name = v_plan_name;
  elsif p_key = 'requests_per_minute' then
    select requests_per_minute into v_plan_limit from plans where name = v_plan_name;
  elsif p_key = 'token_requests_per_minute' then
    select token_requests_per_minute into v_plan_limit from plans where name = v_plan_name;
  elsif p_key = 'token_requests_per_day' then
    select token_requests_per_day into v_plan_limit from plans where name = v_plan_name;
  end if;

  -- Step 3: ultimate fallback (handles unknown keys gracefully).
  return coalesce(v_plan_limit, lorekit_default_limit(p_key));
end;
$$;

-- 6. The per-token check. Counts one request against the minute window, then
--    (only if that passed) the day window, and returns the first refusal. A
--    request the minute window refused does not spend the day's budget.
--    When allowed, the row describes the DAY window (the longer, scarcer one).
--    `retry_after_seconds` is never below 1 on a refusal: a 0 gives a client
--    nothing to wait on.
create or replace function lorekit_check_token_rate_limit(
  p_token_id uuid,
  p_user_id  uuid
)
returns table(
  allowed             boolean,
  breached_window     text,
  current_count       integer,
  limit_value         integer,
  retry_after_seconds integer
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_now          timestamptz := now();
  v_minute_start timestamptz := to_timestamp(floor(extract(epoch from now()) / 60) * 60);
  v_day_start    timestamptz := to_timestamp(floor(extract(epoch from now()) / 86400) * 86400);
  v_minute_limit integer := lorekit_get_limit(p_user_id, 'token_requests_per_minute');
  v_day_limit    integer := lorekit_get_limit(p_user_id, 'token_requests_per_day');
  v_count        integer;
begin
  insert into rate_limit_counters (user_id, window_start, window_seconds, count)
  values (p_token_id, v_minute_start, 60, 1)
  on conflict (user_id, window_start, window_seconds)
  do update set count = rate_limit_counters.count + 1
  returning rate_limit_counters.count into v_count;

  if v_count > v_minute_limit then
    return query select false, 'minute'::text, v_count, v_minute_limit,
      greatest(1, ceil(extract(epoch from (v_minute_start + interval '60 seconds' - v_now))))::integer;
    return;
  end if;

  insert into rate_limit_counters (user_id, window_start, window_seconds, count)
  values (p_token_id, v_day_start, 86400, 1)
  on conflict (user_id, window_start, window_seconds)
  do update set count = rate_limit_counters.count + 1
  returning rate_limit_counters.count into v_count;

  if v_count > v_day_limit then
    return query select false, 'day'::text, v_count, v_day_limit,
      greatest(1, ceil(extract(epoch from (v_day_start + interval '86400 seconds' - v_now))))::integer;
    return;
  end if;

  return query select true, 'day'::text, v_count, v_day_limit, 0;
end;
$$;

-- The edge calls this with the service-role client (the api_key tier), so only
-- service_role may execute it. Left at the default PUBLIC grant, anyone holding
-- a token id could burn that token's budget over PostgREST.
revoke execute on function lorekit_check_token_rate_limit(uuid, uuid) from public, anon, authenticated;
grant execute on function lorekit_check_token_rate_limit(uuid, uuid) to service_role;

-- 7. Audit: a user_limits override is audited by trigger (00010); the two new
--    columns are part of what an override says.
create or replace function audit_user_limits()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row_user_id uuid;
  v_metadata    jsonb;
begin
  v_row_user_id := coalesce(new.user_id, old.user_id);

  v_metadata := jsonb_build_object(
    'op', tg_op,
    'max_memories', case when tg_op = 'DELETE' then old.max_memories else new.max_memories end,
    'requests_per_minute', case when tg_op = 'DELETE' then old.requests_per_minute else new.requests_per_minute end,
    'token_requests_per_minute', case when tg_op = 'DELETE' then old.token_requests_per_minute else new.token_requests_per_minute end,
    'token_requests_per_day', case when tg_op = 'DELETE' then old.token_requests_per_day else new.token_requests_per_day end
  );

  insert into audit_log (user_id, action, resource_type, resource_id, target, metadata)
  values (null, 'limit.override', 'user_limits', v_row_user_id::text, v_row_user_id::text, v_metadata);

  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end;
$$;
