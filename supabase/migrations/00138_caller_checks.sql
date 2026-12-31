-- Caller checks. Two rules, enforced in the database:
--   1. A function that acts for a user acts only for its caller. The service
--      role (the Edge Functions) and direct connections (pg_cron, operators)
--      pass the user id they resolved.
--   2. A key's scope list narrows what its owner can reach. It never adds.

create or replace function lorekit_assert_caller(p_user_id uuid)
returns uuid
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if auth.role() is null or auth.role() = 'service_role' then
    return p_user_id;
  end if;
  if p_user_id is null or p_user_id is distinct from auth.uid() then
    raise exception using errcode = 'LK002', message = 'caller_mismatch';
  end if;
  return p_user_id;
end;
$$;

revoke execute on function lorekit_assert_caller(uuid) from public, anon, authenticated;
grant execute on function lorekit_assert_caller(uuid) to service_role;

-- lorekit_groom_candidates: the caller must be p_user_id (body from 00105_max_opened_count_condition.sql)
create or replace function lorekit_groom_candidates(
  p_user_id             uuid,
  p_scope               text,
  p_min_age_days        integer default null,
  p_unseen_days         integer default null,
  p_max_seen_count      integer default null,
  p_tags                text[]  default null,
  p_tags_mode           text    default 'any',
  p_source_agent        text[]  default null,
  p_source_agent_mode   text    default 'in',
  p_trigger             text[]  default null,
  p_trigger_mode        text    default 'in',
  p_kind                text[]  default null,
  p_kind_mode           text    default 'in',
  p_host                text[]  default null,
  p_host_mode           text    default 'in',
  p_origin_repo         text[]  default null,
  p_origin_repo_mode    text    default 'in',
  p_origin_branch       text[]  default null,
  p_origin_branch_mode  text    default 'in',
  p_origin_pr           text[]  default null,
  p_origin_pr_mode      text    default 'in',
  p_max_read_count      integer default null,
  p_max_opened_count    integer default null
)
returns table (id uuid, scope text, key text)
language sql
stable
security definer
set search_path = public
as $$
  select m.id, m.scope, m.key
    from memories m
   where m.user_id = lorekit_assert_caller(p_user_id)
     and m.archived_at is null
     and m.protected = false
     and (
       p_scope = 'global'
       or m.scope = p_scope
       or (
         p_scope like 'repo::%'
         and starts_with(m.scope, 'branch::' || substring(p_scope from 7) || '::')
       )
     )
     and (p_min_age_days is null or m.created_at <= now() - (p_min_age_days * interval '1 day'))
     and (p_unseen_days is null or coalesce(m.last_opened_at, m.created_at) <= now() - (p_unseen_days * interval '1 day'))
     and (p_max_seen_count is null or m.seen_count <= p_max_seen_count)
     and (p_max_read_count is null or m.read_count <= p_max_read_count)
     and (p_max_opened_count is null or m.opened_count <= p_max_opened_count)
     and lorekit_match_tags(m.tags,               p_tags,          p_tags_mode)
     and lorekit_match_text(m.source_agent,       p_source_agent,   p_source_agent_mode)
     and lorekit_match_text(m.trigger,            p_trigger,        p_trigger_mode)
     and lorekit_match_text(m.kind,               p_kind,           p_kind_mode)
     and lorekit_match_text(m.host,               p_host,           p_host_mode)
     and lorekit_match_text(m.origin_repo,        p_origin_repo,    p_origin_repo_mode)
     and lorekit_match_text(m.origin_branch,      p_origin_branch,  p_origin_branch_mode)
     and lorekit_match_text(m.origin_pr::text,    p_origin_pr,      p_origin_pr_mode)
   order by m.scope, m.key;
$$;

-- lorekit_groom_run: the caller must be p_user_id (body from 00105_max_opened_count_condition.sql)
create or replace function lorekit_groom_run(
  p_user_id             uuid,
  p_scope               text,
  p_min_age_days        integer default null,
  p_unseen_days         integer default null,
  p_max_seen_count      integer default null,
  p_tags                text[]  default null,
  p_tags_mode           text    default 'any',
  p_source_agent        text[]  default null,
  p_source_agent_mode   text    default 'in',
  p_trigger             text[]  default null,
  p_trigger_mode        text    default 'in',
  p_kind                text[]  default null,
  p_kind_mode           text    default 'in',
  p_host                text[]  default null,
  p_host_mode           text    default 'in',
  p_origin_repo         text[]  default null,
  p_origin_repo_mode    text    default 'in',
  p_origin_branch       text[]  default null,
  p_origin_branch_mode  text    default 'in',
  p_origin_pr           text[]  default null,
  p_origin_pr_mode      text    default 'in',
  p_max_read_count      integer default null,
  p_max_opened_count    integer default null
)
returns table (archived integer, keys jsonb)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_ids   uuid[];
  v_keys  jsonb;
  v_count integer := 0;
begin
  p_user_id := lorekit_assert_caller(p_user_id);
  select coalesce(array_agg(c.id), '{}'),
         coalesce(jsonb_agg(jsonb_build_object('scope', c.scope, 'key', c.key)), '[]'::jsonb)
    into v_ids, v_keys
    from lorekit_groom_candidates(
      p_user_id, p_scope, p_min_age_days, p_unseen_days, p_max_seen_count,
      p_tags, p_tags_mode, p_source_agent, p_source_agent_mode,
      p_trigger, p_trigger_mode, p_kind, p_kind_mode, p_host, p_host_mode,
      p_origin_repo, p_origin_repo_mode, p_origin_branch, p_origin_branch_mode,
      p_origin_pr, p_origin_pr_mode, p_max_read_count, p_max_opened_count
    ) c;

  if array_length(v_ids, 1) is null then
    return query select 0, '[]'::jsonb;
    return;
  end if;

  update memories m
     set archived_at = now()
   where m.id = any(v_ids)
     and m.archived_at is null;
  get diagnostics v_count = row_count;

  return query select v_count, v_keys;
end;
$$;

-- lorekit_memory_protect: the caller must be p_user_id (body from 00088_retention_policies.sql)
create or replace function lorekit_memory_protect(
  p_user_id   uuid,
  p_scope     text,
  p_key       text,
  p_protected boolean
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id uuid;
begin
  p_user_id := lorekit_assert_caller(p_user_id);
  update memories
     set protected = p_protected
   where user_id    = p_user_id
     and scope       = p_scope
     and key         = p_key
     and archived_at is null
  returning id into v_id;

  return v_id is not null;
end;
$$;

-- lorekit_policy_create: the caller must be p_user_id (body from 00105_max_opened_count_condition.sql)
create or replace function lorekit_policy_create(
  p_user_id             uuid,
  p_scope               text,
  p_name                text,
  p_mode                text    default 'review',
  p_enabled             boolean default false,
  p_min_age_days        integer default null,
  p_unseen_days         integer default null,
  p_max_seen_count      integer default null,
  p_tags                text[]  default null,
  p_tags_mode           text    default 'any',
  p_source_agent        text[]  default null,
  p_source_agent_mode   text    default 'in',
  p_trigger             text[]  default null,
  p_trigger_mode        text    default 'in',
  p_kind                text[]  default null,
  p_kind_mode           text    default 'in',
  p_host                text[]  default null,
  p_host_mode           text    default 'in',
  p_origin_repo         text[]  default null,
  p_origin_repo_mode    text    default 'in',
  p_origin_branch       text[]  default null,
  p_origin_branch_mode  text    default 'in',
  p_origin_pr           text[]  default null,
  p_origin_pr_mode      text    default 'in',
  p_max_read_count      integer default null,
  p_max_opened_count    integer default null
)
returns setof retention_policies
language sql
security definer
set search_path = public
as $$
  insert into retention_policies (
    user_id, scope, name, mode, enabled, min_age_days, unseen_days, max_seen_count,
    max_read_count, max_opened_count,
    tags, tags_mode, source_agent, source_agent_mode, trigger, trigger_mode,
    kind, kind_mode, host, host_mode, origin_repo, origin_repo_mode,
    origin_branch, origin_branch_mode, origin_pr, origin_pr_mode
  )
  values (
    lorekit_assert_caller(p_user_id), p_scope, p_name, p_mode, p_enabled, p_min_age_days, p_unseen_days, p_max_seen_count,
    p_max_read_count, p_max_opened_count,
    p_tags, p_tags_mode, p_source_agent, p_source_agent_mode, p_trigger, p_trigger_mode,
    p_kind, p_kind_mode, p_host, p_host_mode, p_origin_repo, p_origin_repo_mode,
    p_origin_branch, p_origin_branch_mode, p_origin_pr, p_origin_pr_mode
  )
  returning *;
$$;

-- lorekit_policy_list: the caller must be p_user_id (body from 00088_retention_policies.sql)
create or replace function lorekit_policy_list(p_user_id uuid)
returns setof retention_policies
language sql
stable
security definer
set search_path = public
as $$
  select * from retention_policies where user_id = lorekit_assert_caller(p_user_id) order by created_at desc;
$$;

-- lorekit_policy_update: the caller must be p_user_id (body from 00105_max_opened_count_condition.sql)
create or replace function lorekit_policy_update(
  p_user_id uuid,
  p_id      uuid,
  p_patch   jsonb
)
returns setof retention_policies
language sql
security definer
set search_path = public
as $$
  update retention_policies
     set name                = case when p_patch ? 'name'                then p_patch ->> 'name'                          else name end,
         mode                 = case when p_patch ? 'mode'                then p_patch ->> 'mode'                          else mode end,
         enabled              = case when p_patch ? 'enabled'             then (p_patch ->> 'enabled')::boolean            else enabled end,
         min_age_days         = case when p_patch ? 'min_age_days'        then (p_patch ->> 'min_age_days')::integer       else min_age_days end,
         unseen_days          = case when p_patch ? 'unseen_days'         then (p_patch ->> 'unseen_days')::integer        else unseen_days end,
         max_seen_count       = case when p_patch ? 'max_seen_count'      then (p_patch ->> 'max_seen_count')::integer     else max_seen_count end,
         max_read_count       = case when p_patch ? 'max_read_count'      then (p_patch ->> 'max_read_count')::integer     else max_read_count end,
         max_opened_count     = case when p_patch ? 'max_opened_count'    then (p_patch ->> 'max_opened_count')::integer   else max_opened_count end,
         tags                 = case when p_patch ? 'tags'                then (case when p_patch -> 'tags'                = 'null'::jsonb then null else array(select jsonb_array_elements_text(p_patch -> 'tags')) end)                else tags end,
         tags_mode            = case when p_patch ? 'tags_mode'           then p_patch ->> 'tags_mode'                     else tags_mode end,
         source_agent         = case when p_patch ? 'source_agent'        then (case when p_patch -> 'source_agent'        = 'null'::jsonb then null else array(select jsonb_array_elements_text(p_patch -> 'source_agent')) end)         else source_agent end,
         source_agent_mode    = case when p_patch ? 'source_agent_mode'   then p_patch ->> 'source_agent_mode'             else source_agent_mode end,
         trigger              = case when p_patch ? 'trigger'             then (case when p_patch -> 'trigger'             = 'null'::jsonb then null else array(select jsonb_array_elements_text(p_patch -> 'trigger')) end)              else trigger end,
         trigger_mode         = case when p_patch ? 'trigger_mode'        then p_patch ->> 'trigger_mode'                  else trigger_mode end,
         kind                 = case when p_patch ? 'kind'                then (case when p_patch -> 'kind'                = 'null'::jsonb then null else array(select jsonb_array_elements_text(p_patch -> 'kind')) end)                 else kind end,
         kind_mode            = case when p_patch ? 'kind_mode'           then p_patch ->> 'kind_mode'                     else kind_mode end,
         host                 = case when p_patch ? 'host'                then (case when p_patch -> 'host'                = 'null'::jsonb then null else array(select jsonb_array_elements_text(p_patch -> 'host')) end)                 else host end,
         host_mode            = case when p_patch ? 'host_mode'           then p_patch ->> 'host_mode'                     else host_mode end,
         origin_repo          = case when p_patch ? 'origin_repo'         then (case when p_patch -> 'origin_repo'         = 'null'::jsonb then null else array(select jsonb_array_elements_text(p_patch -> 'origin_repo')) end)          else origin_repo end,
         origin_repo_mode     = case when p_patch ? 'origin_repo_mode'    then p_patch ->> 'origin_repo_mode'              else origin_repo_mode end,
         origin_branch        = case when p_patch ? 'origin_branch'       then (case when p_patch -> 'origin_branch'       = 'null'::jsonb then null else array(select jsonb_array_elements_text(p_patch -> 'origin_branch')) end)        else origin_branch end,
         origin_branch_mode   = case when p_patch ? 'origin_branch_mode'  then p_patch ->> 'origin_branch_mode'            else origin_branch_mode end,
         origin_pr            = case when p_patch ? 'origin_pr'           then (case when p_patch -> 'origin_pr'           = 'null'::jsonb then null else array(select jsonb_array_elements_text(p_patch -> 'origin_pr')) end)            else origin_pr end,
         origin_pr_mode       = case when p_patch ? 'origin_pr_mode'      then p_patch ->> 'origin_pr_mode'                else origin_pr_mode end
   where id = p_id and user_id = lorekit_assert_caller(p_user_id)
  returning *;
$$;

-- lorekit_policy_delete: the caller must be p_user_id (body from 00088_retention_policies.sql)
create or replace function lorekit_policy_delete(p_user_id uuid, p_id uuid)
returns setof retention_policies
language sql
security definer
set search_path = public
as $$
  delete from retention_policies
   where id = p_id and user_id = lorekit_assert_caller(p_user_id)
  returning *;
$$;

-- lorekit_check_rate_limit: the caller must be p_user_id (body from 00133_token_rate_limits.sql)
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
  p_user_id := lorekit_assert_caller(p_user_id);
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

-- lorekit_record_usage_event: the caller must be p_user_id (body from 00082_usage_event_session_kind.sql)
create or replace function lorekit_record_usage_event(
  p_user_id        uuid    default null,
  p_org_id         uuid    default null,
  p_plan_name      text    default null,
  p_tool_name      text    default null,
  p_scope_type     text    default null,
  p_auth_type      text    default null,
  p_outcome        text    default null,
  p_duration_ms    integer default null,
  p_memory_count   integer default null,
  p_result_count   integer default null,
  p_correlation_id text    default null,
  p_client         text    default null,
  p_kind           text    default null,
  p_host           text    default null,
  p_scope          text    default null,
  p_scope_count    integer default null,
  p_session_kind   text    default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id uuid;
begin
  p_user_id := lorekit_assert_caller(p_user_id);
  insert into usage_events (
    user_id, org_id, plan_name,
    tool_name, scope_type, auth_type,
    outcome, duration_ms, memory_count,
    result_count, correlation_id, client, kind, host,
    scope, scope_count, session_kind
  ) values (
    p_user_id, p_org_id, p_plan_name,
    p_tool_name, p_scope_type, p_auth_type,
    p_outcome, p_duration_ms, p_memory_count,
    p_result_count, p_correlation_id, p_client, p_kind, p_host,
    p_scope, p_scope_count, p_session_kind
  )
  returning id into v_id;
  return v_id;
exception
  when others then
    -- Never let telemetry writes break the primary operation.
    return null;
end;
$$;

-- lorekit_usage_stats: the caller must be p_user_id (body from 00134_usage_events_hourly_rollup.sql)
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
  if p_user_id is not null then
    p_user_id := lorekit_assert_caller(p_user_id);
  end if;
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

-- lorekit_record_memory_reads: visible records only (body from 00127_record_memory_reads_lock_order.sql)
create or replace function lorekit_record_memory_reads(
  p_memory_ids uuid[],
  p_read_kind  text,
  p_client     text default null
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  -- Resolved ONCE, outside the statements: a targeted agent open is a property
  -- of the call, not of a row.
  v_opened boolean := p_read_kind = 'targeted' and p_client in ('mcp', 'cli');
begin
  -- A signed-in caller counts reads only on records it can see.
  if auth.role() is not null and auth.role() <> 'service_role' then
    p_memory_ids := array(
      select m.id from memories m
       where m.id = any(p_memory_ids)
         and (m.user_id = auth.uid() or m.org_id in (select lorekit_member_org_ids(auth.uid()))));
  end if;

  if p_memory_ids is null or array_length(p_memory_ids, 1) is null then
    return;
  end if;

  -- Lock the rows in ONE global order (primary key), whatever order the caller
  -- ranked them in. Two concurrent calls over overlapping ids then queue in the
  -- same order and cannot deadlock; the second one waits for the first's
  -- (millisecond) transaction instead of 1 s of deadlock detection.
  perform 1
    from (select id from memories where id = any(p_memory_ids) order by id for update) locked;

  update memories m
     set read_count = m.read_count + 1,
         last_read_at = now(),
         last_opened_at = case when v_opened then now() else m.last_opened_at end,
         opened_count   = m.opened_count + case when v_opened then 1 else 0 end
   where m.id = any(p_memory_ids);

  -- Same rollup upsert as 00104, over distinct ids in id order: one lock order
  -- here too, and a repeated id counts once instead of failing the statement.
  insert into memory_read_daily (memory_id, day, read_kind, count)
  select ids.id, (now() at time zone 'UTC')::date, p_read_kind, 1
    from (select distinct unnest(p_memory_ids) as id) ids
   order by ids.id
  on conflict (memory_id, day, read_kind)
  do update set count = memory_read_daily.count + 1;
exception
  when others then
    -- Never let a counter write break the read it is measuring.
    return;
end;
$$;

-- memory_delete (body from 00116_api_token_orgs_only_tenancy.sql)
create or replace function memory_delete(
  p_user_id  uuid,
  p_org_slug text default null,
  p_scope    text default null,
  p_key      text default null,
  p_force    boolean default false,
  p_key_scopes     text[] default '{}',
  p_key_org_access text   default 'all',
  p_key_org_ids    uuid[] default '{}'
)
returns table (deleted boolean, archived boolean, existed boolean)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_org_id  uuid;
  v_count   integer;
  v_existed boolean;
  v_actor   uuid := case
    when auth.role() = 'service_role' then coalesce(p_user_id, auth.uid())
    else auth.uid()
  end;
  -- The SERVICE tier — the bare `SUPABASE_SERVICE_ROLE_KEY` (CI, the smoke
  -- suite, an operator script). It authenticates as no user and no key, so both
  -- surfaces resolve `p_user_id => null` for it (REST `auth.userId` is unset for
  -- `type:'service'`; MCP's `toolUserId` returns null for anything that is not
  -- an api_key). `auth.uid()` is null on that connection too, so v_actor is NULL
  -- and every `m.user_id = v_actor` disjunct below is NULL — before this the
  -- personal branch matched ZERO rows for the tier that is meant to reach all of
  -- them, and the edge reported the row it could see but not touch as a 403.
  --
  -- Own-rows-only is the API-KEY rule (00046), and null actor is precisely "no
  -- key, no user": the tier that holds the service-role secret can write the
  -- table directly, so pinning it here protected nothing. This restores what
  -- the raw-query paths have always done — `if (userId) …eq('user_id', userId)`,
  -- i.e. no owner filter when there is no user (mcp-core/src/tools/delete.ts).
  --
  -- It cannot widen anyone else: an api_key ALWAYS carries `p_user_id` (the
  -- `api_tokens.user_id` it was matched by), and a non-service-role caller fails
  -- the role conjunct, so `auth.uid()` keeps pinning it — the 00046 IDOR guard
  -- is untouched on both.
  v_service_tier boolean := (
    auth.role() = 'service_role'
    and p_user_id is null
  );
begin
  -- The scope allowlist, before either branch. LK002 maps to a 403 on both
  -- surfaces, so no second mapping is needed here.
  if not lorekit_api_token_scope_allowed(p_key_scopes, p_scope) then
    raise exception using errcode = 'LK002',
      message = format('key_scope_denied: scope=%s', p_scope);
  end if;

  if p_org_slug is not null then
    select o.id into v_org_id from orgs o where o.slug = p_org_slug;
    if v_org_id is null then
      raise exception using
        errcode = 'P0001',
        message = format('unknown_org: %s', p_org_slug);
    end if;

    -- The tenancy half, before the capability gates so the denial names the
    -- key, not its owner's role.
    if not lorekit_api_token_org_allowed(p_key_org_access, p_key_org_ids, v_org_id) then
      raise exception using errcode = 'LK002',
        message = format('key_org_denied: org=%s', p_org_slug);
    end if;

    v_existed := exists(
      select 1 from memories m
       where m.org_id = v_org_id and m.scope = p_scope and m.key = p_key
    );

    if p_force then
      if not lorekit_org_can(v_actor, v_org_id, 'hard_delete') then
        raise exception using
          errcode = 'LK002',
          message = format('org_permission_denied: org=%s capability=hard_delete', p_org_slug);
      end if;

      delete from memories
       where org_id = v_org_id and scope = p_scope and key = p_key;
      get diagnostics v_count = row_count;

      return query select (v_count > 0), false, v_existed;
    else
      if not lorekit_org_can(v_actor, v_org_id, 'archive') then
        raise exception using
          errcode = 'LK002',
          message = format('org_permission_denied: org=%s capability=archive', p_org_slug);
      end if;

      update memories
         set archived_at = now()
       where org_id = v_org_id and scope = p_scope and key = p_key and archived_at is null;
      get diagnostics v_count = row_count;

      return query select false, (v_count > 0), v_existed;
    end if;
  else
    -- No `org`: `existed` covers only rows this user can see (own, or a member
    -- org's), so it never tells whether someone else holds the key.
    v_existed := case
      when v_service_tier then exists(
        select 1 from memories m where m.scope = p_scope and m.key = p_key
      )
      else exists(
        select 1 from memories m
         where m.scope = p_scope and m.key = p_key
           and ( m.user_id = v_actor
                 or m.org_id in (select lorekit_member_org_ids(v_actor)) )
      )
    end;

    if p_force then
      delete from memories m
       where m.scope = p_scope and m.key = p_key
         and ( v_service_tier
               or ( lorekit_api_token_org_allowed(p_key_org_access, p_key_org_ids, m.org_id)
                    and case when m.org_id is null then m.user_id = v_actor
                             else m.org_id in (select lorekit_member_org_ids(v_actor))
                                  and lorekit_org_can(v_actor, m.org_id, 'hard_delete') end ) );
      get diagnostics v_count = row_count;

      return query select (v_count > 0), false, (v_existed or v_count > 0);
    else
      update memories m
         set archived_at = now()
       where m.scope = p_scope and m.key = p_key and m.archived_at is null
         and ( v_service_tier
               or ( lorekit_api_token_org_allowed(p_key_org_access, p_key_org_ids, m.org_id)
                    and case when m.org_id is null then m.user_id = v_actor
                             else m.org_id in (select lorekit_member_org_ids(v_actor))
                                  and lorekit_org_can(v_actor, m.org_id, 'archive') end ) );
      get diagnostics v_count = row_count;

      return query select false, (v_count > 0), (v_existed or v_count > 0);
    end if;
  end if;
end;
$$;

-- restore_memory (body from 00116_api_token_orgs_only_tenancy.sql)
create or replace function restore_memory(
  p_user_id uuid,
  p_scope   text default null,
  p_key     text default null,
  p_key_scopes     text[] default '{}',
  p_key_org_access text   default 'all',
  p_key_org_ids    uuid[] default '{}'
)
returns table (restored boolean, existed boolean)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_count   integer;
  v_existed boolean;
  v_actor   uuid := case
    when auth.role() = 'service_role' then coalesce(p_user_id, auth.uid())
    else auth.uid()
  end;
  -- The SERVICE tier, exactly as in 00071's `memory_delete` — see that header
  -- for the full argument. Short form: the bare service-role key authenticates
  -- as no user and no key, so `p_user_id` is null AND `auth.uid()` is null,
  -- leaving v_actor NULL and every ownership disjunct below NULL. Restore has to
  -- answer this the same way removal does, or a row the service tier can archive
  -- is a row it cannot un-archive.
  v_service_tier boolean := (
    auth.role() = 'service_role'
    and p_user_id is null
  );
begin
  if not lorekit_api_token_scope_allowed(p_key_scopes, p_scope) then
    raise exception using errcode = 'LK002',
      message = format('key_scope_denied: scope=%s', p_scope);
  end if;

  -- `existed` covers only rows this user can see.
  v_existed := case
    when v_service_tier then exists(
      select 1 from memories m
       where m.scope = p_scope and m.key = p_key and m.archived_at is not null
    )
    else exists(
      select 1 from memories m
       where m.scope = p_scope and m.key = p_key and m.archived_at is not null
         and ( m.user_id = v_actor
               or m.org_id in (select lorekit_member_org_ids(v_actor)) )
    )
  end;

  update memories m
     set archived_at = null
   where m.scope = p_scope and m.key = p_key and m.archived_at is not null
     and ( v_service_tier
               or ( lorekit_api_token_org_allowed(p_key_org_access, p_key_org_ids, m.org_id)
                    and case when m.org_id is null then m.user_id = v_actor
                             else m.org_id in (select lorekit_member_org_ids(v_actor))
                                  and lorekit_org_can(v_actor, m.org_id, 'restore') end ) );
  get diagnostics v_count = row_count;

  return query select (v_count > 0), (v_existed or v_count > 0);
end;
$$;

-- Grants: signed-in users and the service role, never anon or PUBLIC.
do $$
declare f regprocedure;
begin
  for f in select oid::regprocedure from pg_proc where pronamespace = 'public'::regnamespace
    and proname in ('lorekit_groom_candidates','lorekit_groom_run','lorekit_memory_protect',
      'lorekit_policy_create','lorekit_policy_list','lorekit_policy_update','lorekit_policy_delete',
      'lorekit_check_rate_limit','lorekit_record_usage_event','lorekit_usage_stats')
  loop
    execute format('revoke execute on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated, service_role', f);
  end loop;
end $$;

-- A signed-in user writes only personal rows directly; org rows go through the functions.
set local lock_timeout = '3s';
alter policy rls_insert on public.memories with check (
  (user_id = (select auth.uid()) and org_id is null) or (select auth.role()) = 'service_role');
alter policy rls_update on public.memories with check (
  (user_id = (select auth.uid()) and org_id is null) or (select auth.role()) = 'service_role');

-- A temporary constraint may have been added by hand ahead of this release.
alter table public.api_tokens drop constraint if exists hotfix_no_scoped_write_keys;
