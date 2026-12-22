-- ROLLBACK for supabase/migrations/00133_token_rate_limits.sql. Not a migration:
-- it lives outside supabase/migrations/ so `supabase db push` never applies it.
-- Run it by hand (SQL editor or psql, as the owner) ONLY to undo 00133.
--
-- Order matters:
--   1. Revert the edge code first (revert the PR and let deploy.yml ship it), or
--      accept a window in which the edge calls a missing function. That is safe:
--      `checkTokenRateLimit` fails open on an RPC error, so tokens are simply
--      unlimited again, as before 00133.
--   2. Run this file.
-- Re-runnable: every statement is idempotent. One transaction; it fails fast
-- rather than queueing every request behind a lock.
--
-- WHAT IS LOST, by design, because it is ephemeral or only 00133 wrote it:
--   * every per-token counter row (daily windows and per-token minute windows),
--   * any `token_requests_per_*` override set in `user_limits` and any change
--     made to the plan defaults in `plans` (the columns are dropped).
-- Per-user counters, `max_memories` and `requests_per_minute` are untouched.
--
-- The primary key can only return to (user_id, window_start) once no two rows
-- share that pair, and a daily row and a minute row that both start at 00:00 UTC
-- do. The counters are one-minute-lived data, so every non-minute row is deleted
-- first.

begin;
set local lock_timeout = '5s';

-- 1. Per-token check and its grant go first (nothing else depends on it).
drop function if exists lorekit_check_token_rate_limit(uuid, uuid);

-- 2. Counter table back to its 00004 shape.
do $$
begin
  if exists (select 1 from information_schema.columns
              where table_schema = 'public' and table_name = 'rate_limit_counters'
                and column_name = 'window_seconds') then
    execute 'delete from rate_limit_counters where window_seconds <> 60';
  end if;
end;
$$;
alter table rate_limit_counters drop constraint if exists rate_limit_counters_pkey;
alter table rate_limit_counters add primary key (user_id, window_start);
alter table rate_limit_counters drop column if exists window_seconds;

-- 3. Functions back to their pre-00133 bodies (00004 / 00032 / 00010).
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

  insert into rate_limit_counters (user_id, window_start, count)
  values (p_user_id, v_window_start, 1)
  on conflict (user_id, window_start)
  do update set count = rate_limit_counters.count + 1
  returning rate_limit_counters.count into v_count;

  v_retry_after := ceil(extract(epoch from (v_window_start + (p_window_seconds || ' seconds')::interval - now())))::integer;
  if v_retry_after < 0 then
    v_retry_after := 0;
  end if;

  return query select (v_count <= v_limit), v_count, v_limit, v_retry_after;
end;
$$;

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
   where window_start < now() - p_older_than;
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

create or replace function lorekit_default_limit(p_key text)
returns integer
language sql
stable
security definer
set search_path = public
as $$
  select case p_key
    when 'max_memories'        then (select max_memories        from plans where name = 'free')
    when 'requests_per_minute' then (select requests_per_minute from plans where name = 'free')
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
  end if;

  -- Step 3: ultimate fallback (handles unknown keys gracefully).
  return coalesce(v_plan_limit, lorekit_default_limit(p_key));
end;
$$;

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
    'requests_per_minute', case when tg_op = 'DELETE' then old.requests_per_minute else new.requests_per_minute end
  );

  -- user_limits is keyed by user_id (it IS the row's primary key), so the row
  -- identity (resource_id) and the affected subject (target) are intentionally
  -- the same value here — not a copy-paste. The actual changed limit values
  -- live in metadata, not target.
  insert into audit_log (user_id, action, resource_type, resource_id, target, metadata)
  values (null, 'limit.override', 'user_limits', v_row_user_id::text, v_row_user_id::text, v_metadata);

  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end;
$$;

-- 4. The columns only 00133 added. Dropped last: the functions above no longer read them.
alter table user_limits drop column if exists token_requests_per_minute;
alter table user_limits drop column if exists token_requests_per_day;
alter table plans drop column if exists token_requests_per_minute;
alter table plans drop column if exists token_requests_per_day;

commit;
