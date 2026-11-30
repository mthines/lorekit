-- 00128 — read RPCs: resolve the caller's org ids once so the visibility
-- predicate can use the user_id and org_id indexes.
--
-- WHY. Every dashboard and agent read RPC admits a caller's rows with
-- `m.user_id = v_actor or m.org_id in (select lorekit_member_org_ids(v_actor))`.
-- Postgres cannot turn `org_id = ANY (hashed SubPlan)` inside an OR into an
-- index condition, so each call plans a Seq Scan of the whole `memories` table
-- and evaluates the predicate on every row, whatever the caller owns.
--
-- Measured on production (2026-11-30, read-only EXPLAIN ANALYZE; 10,921 rows,
-- caller with 314 visible rows): the `lorekit_memory_scopes` core query was a
-- Seq Scan, 2,943 buffers, 532 ms. With the ids resolved first
-- (`m.org_id = any(array(select lorekit_member_org_ids(v_actor)))`) the same
-- query is a BitmapOr over memories_user_updated_at_id_idx and
-- memories_org_id_active_idx: 505 buffers, 9.3 ms. The whole function, with the
-- token-scope predicates, took 2.4 s for a caller with no visible rows.
-- pg_stat_statements showed ~7,800 buffer hits per scopes call, and the web
-- dashboard calls it several times per page load, so a few signed-in sessions
-- starve a 1 GB instance (IOwait ~80%, shared_buffers 224 MB) and checks fire.
--
-- WHAT. Same-signature `create or replace` of the eleven read RPCs that use the
-- predicate. The ONLY change in each is the one expression; the rest of each
-- definition is copied verbatim from the migration that last defined it, so
-- attributes (security definer, search_path, stability) are unchanged. `x in
-- (subselect)` and `x = any(array(subselect))` are equivalent here: the subquery
-- returns non-null org ids, and a NULL org_id is not a member org either way.
-- Not touched: memory_delete / restore_memory (writes, volatile, keyed by id),
-- lorekit_record_memory_citations, lorekit_api_token_set_scoping, RLS policies.
--
-- No table lock is taken: `create or replace function` locks only the function.

-- lorekit_memory_scopes: definition from 00069_api_token_scoping_enforcement.sql
create or replace function lorekit_memory_scopes(
  p_user_id uuid,
  p_key_scopes     text[] default '{}',
  p_key_org_access text   default 'all',
  p_key_org_ids    uuid[] default '{}'
)
returns table (scope text, count bigint, last_activity timestamptz)
language plpgsql
stable
security definer
set search_path = public
as $$
-- The RETURNS TABLE columns are also plpgsql OUT variables, so an unqualified
-- reference to any of them inside the query would be ambiguous. Every reference
-- below is table-qualified, and this directive makes the column win regardless.
#variable_conflict use_column
declare
  -- Honour a caller-supplied p_user_id only on a verified service-role
  -- connection (the edge resolves the token owner and passes it); an
  -- authenticated caller is pinned to its own auth.uid(), closing the
  -- cross-user scope-name enumeration. A NULL actor under service-role is the
  -- CI escape hatch, preserved by the first visibility branch below.
  v_actor uuid := case
    when auth.role() = 'service_role' then coalesce(p_user_id, auth.uid())
    else auth.uid()
  end;
begin
  return query
    select m.scope, count(*) as count, max(m.created_at) as last_activity
      from memories m
     where (
             (v_actor is null and auth.role() = 'service_role')
             or m.user_id = v_actor
             or m.org_id = any(array(select lorekit_member_org_ids(v_actor)))
           )
       -- The calling key's own restriction, on top of the caller's visibility.
       -- Never instead of it: a key can only ever NARROW what its owner can
       -- already see, so these are ANDed with the predicate above and the
       -- account boundary stays exactly where 00046 put it.
       and lorekit_api_token_scope_allowed(p_key_scopes, m.scope)
       and lorekit_api_token_org_allowed(p_key_org_access, p_key_org_ids, m.org_id)
       and m.archived_at is null
       and (m.expires_at is null or m.expires_at > now())
     group by m.scope
     order by count(*) desc, m.scope asc;
end;
$$;

-- lorekit_memory_tags: definition from 00069_api_token_scoping_enforcement.sql
create or replace function lorekit_memory_tags(
  p_user_id  uuid,
  p_archived boolean default false,
  p_key_scopes     text[] default '{}',
  p_key_org_access text   default 'all',
  p_key_org_ids    uuid[] default '{}'
)
returns table (tag text, count bigint)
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
  return query
    select t.tag, count(*) as count
      from memories m
      -- unnest, not a GIN-assisted filter: the catalog is a full rollup of a
      -- text[] column, so every visible row contributes each of its labels.
      cross join lateral unnest(m.tags) as t(tag)
     where (
             (v_actor is null and auth.role() = 'service_role')
             or m.user_id = v_actor
             or m.org_id = any(array(select lorekit_member_org_ids(v_actor)))
           )
       -- The calling key's restriction, ANDed on top of the caller's own
       -- visibility and never instead of it (the lorekit_memory_scopes rule).
       and lorekit_api_token_scope_allowed(p_key_scopes, m.scope)
       and lorekit_api_token_org_allowed(p_key_org_access, p_key_org_ids, m.org_id)
       and (
             case
               when p_archived then m.archived_at is not null
               else m.archived_at is null
                    and (m.expires_at is null or m.expires_at > now())
             end
           )
       and t.tag is not null
       and btrim(t.tag) <> ''
     group by t.tag
     order by count(*) desc, t.tag asc;
end;
$$;

-- lorekit_memory_activity: definition from 00114_exclude_tags_dimension.sql
create or replace function lorekit_memory_activity(
  p_user_id uuid,
  p_bucket  text        default 'day',
  p_since   timestamptz default null,
  p_until   timestamptz default null,
  p_scope              text   default null,
  p_tags               text[] default null,
  p_tags_mode          text   default 'any',
  p_source_agent       text[] default null,
  p_source_agent_mode  text   default 'in',
  p_trigger            text[] default null,
  p_trigger_mode       text   default 'in',
  p_kind               text[] default null,
  p_kind_mode          text   default 'in',
  p_host               text[] default null,
  p_host_mode          text   default 'in',
  p_origin_repo        text[] default null,
  p_origin_repo_mode   text   default 'in',
  p_origin_branch      text[] default null,
  p_origin_branch_mode text   default 'in',
  p_origin_pr          text[] default null,
  p_origin_pr_mode     text   default 'in',
  p_owner              text[] default null,
  p_owner_mode         text   default 'in',
  -- The CALLING KEY's restriction (00068), defaulted to unrestricted.
  p_key_scopes         text[] default '{}',
  p_key_org_access     text   default 'all',
  p_key_org_ids        uuid[] default '{}',
  -- 00108: the five retention thresholds. No created_at window is added — this
  -- function's own p_since/p_until already bound created_at, and a second
  -- window would be two ways to say one thing.
  p_min_age_days       integer default null,
  p_unseen_days        integer default null,
  p_max_seen_count     integer default null,
  p_max_read_count     integer default null,
  p_max_opened_count   integer default null,
  -- 00113: the Explorer's reverse directions — "opened within N days" and the
  -- three "at least N" floors. Appended, null-defaulted. Read routes only: a
  -- retention policy cannot carry them.
  p_opened_within_days integer default null,
  p_min_seen_count     integer default null,
  p_min_read_count     integer default null,
  p_min_opened_count   integer default null,
  -- 00114: labels the row must carry NONE of — an always-applied conjunct,
  -- independent of p_tags/p_tags_mode, so "tagged a AND NOT tagged b" is
  -- expressible. Appended, null-defaulted: null = not filtered.
  p_exclude_tags       text[]  default null
)
returns table (bucket timestamptz, scope text, count bigint)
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
  -- `origin_pr` is an INTEGER column: coerce the digits-only list numerically so
  -- this route matches GET /memories on the same input (00057's rationale). A
  -- non-numeric entry is dropped; a list reducing to empty applies no filter.
  v_origin_pr integer[] := (
    select array_agg(x::integer)
      from unnest(coalesce(p_origin_pr, '{}'::text[])) as x
     where x ~ '^[0-9]+$'
  );
  v_created_cutoff timestamptz := case
    when p_min_age_days is null then null else now() - (p_min_age_days * interval '1 day')
  end;
  v_unseen_cutoff timestamptz := case
    when p_unseen_days is null then null else now() - (p_unseen_days * interval '1 day')
  end;
  -- 00113: the "opened within N days" lower bound, resolved once per call for
  -- the same reason as the two cutoffs above.
  v_opened_since timestamptz := case
    when p_opened_within_days is null then null else now() - (p_opened_within_days * interval '1 day')
  end;
begin
  if p_bucket is null or p_bucket not in ('hour', 'day') then
    raise exception 'invalid bucket %, expected hour or day', p_bucket
      using errcode = '22023';
  end if;

  return query
    select date_trunc(p_bucket, m.created_at at time zone 'UTC') at time zone 'UTC' as bucket,
           m.scope,
           count(*) as count
      from memories m
      -- LEFT join for the owner predicate — a personal row has no org (00064).
      left join orgs o on o.id = m.org_id
     where (
             (v_actor is null and auth.role() = 'service_role')
             or m.user_id = v_actor
             or m.org_id = any(array(select lorekit_member_org_ids(v_actor)))
           )
       -- The calling key's own restriction, ANDed on top of the caller's
       -- visibility and never instead of it (the lorekit_memory_scopes rule).
       and lorekit_api_token_scope_allowed(p_key_scopes, m.scope)
       and lorekit_api_token_org_allowed(p_key_org_access, p_key_org_ids, m.org_id)
       and m.archived_at is null
       and (m.expires_at is null or m.expires_at > now())
       and (p_since is null or m.created_at >= p_since)
       and (p_until is null or m.created_at <  p_until)
       -- Scope is a hard filter, always applied (00057's treatment).
       and (p_scope is null or m.scope = p_scope)
       -- Dimension filters — AND across, OR within, from the shared predicates
       -- (00066) so the semantics cannot drift from lorekit_memory_facets. No
       -- self-exclusion here: a straight count applies every one directly.
       and lorekit_match_tags(m.tags,          p_tags,          p_tags_mode)
       and lorekit_match_tags(m.tags,          p_exclude_tags,  'none')
       and lorekit_match_text(m.source_agent,  p_source_agent,  p_source_agent_mode)
       and lorekit_match_text(m.trigger,       p_trigger,       p_trigger_mode)
       and lorekit_match_text(m.kind,          p_kind,          p_kind_mode)
       and lorekit_match_text(m.host,          p_host,          p_host_mode)
       and lorekit_match_text(m.origin_repo,   p_origin_repo,   p_origin_repo_mode)
       and lorekit_match_text(m.origin_branch, p_origin_branch, p_origin_branch_mode)
       and lorekit_match_int (m.origin_pr,     v_origin_pr,     p_origin_pr_mode)
       -- 00108: the same thresholds the list applies, so the Explorer's stat
       -- cards describe the rows underneath them.
       and lorekit_match_retention(
             m.created_at, m.last_opened_at, m.seen_count, m.read_count, m.opened_count,
             v_created_cutoff, v_unseen_cutoff, p_max_seen_count, p_max_read_count, p_max_opened_count,
             v_opened_since, p_min_seen_count, p_min_read_count, p_min_opened_count
           )
       -- Owner: `personal` for org_id-null rows, else the org slug (00064).
       and (p_owner is null or case coalesce(p_owner_mode, 'in')
             when 'nin' then (
               (case when m.org_id is null then 'personal' else o.slug end) is not null
               and (case when m.org_id is null then 'personal' else o.slug end) <> all(p_owner)
             )
             else (
               ('personal' = any(p_owner) and m.org_id is null)
               or (m.org_id is not null and o.slug = any(p_owner))
             )
           end)
     group by 1, m.scope
     order by 1 asc, m.scope asc;
end;
$$;

-- lorekit_memory_facets: definition from 00114_exclude_tags_dimension.sql
create or replace function lorekit_memory_facets(
  p_user_id            uuid,
  p_archived           boolean default false,
  p_scope              text    default null,
  p_tags               text[]  default null,
  p_tags_mode          text    default 'any',
  p_source_agent       text[]  default null,
  p_source_agent_mode  text    default 'in',
  p_trigger            text[]  default null,
  p_trigger_mode       text    default 'in',
  p_kind               text[]  default null,
  p_kind_mode          text    default 'in',
  p_host               text[]  default null,
  p_host_mode          text    default 'in',
  p_origin_repo        text[]  default null,
  p_origin_repo_mode   text    default 'in',
  p_origin_branch      text[]  default null,
  p_origin_branch_mode text    default 'in',
  p_origin_pr          text[]  default null,
  p_origin_pr_mode     text    default 'in',
  -- Owner dimension (00064). `personal` plus one slug per member org with
  -- visible rows. All optional: null/absent = not filtered.
  p_owner              text[]  default null,
  p_owner_mode         text    default 'in',
  -- The CALLING KEY's restriction (00068), defaulted to unrestricted.
  p_key_scopes         text[]  default '{}',
  p_key_org_access     text    default 'all',
  p_key_org_ids        uuid[]  default '{}',
  -- 00108: the created_at window and the five retention thresholds, so a count
  -- describes the same rows the list shows. Appended, null-defaulted.
  p_created_since      timestamptz default null,
  p_created_until      timestamptz default null,
  p_min_age_days       integer default null,
  p_unseen_days        integer default null,
  p_max_seen_count     integer default null,
  p_max_read_count     integer default null,
  p_max_opened_count   integer default null,
  -- 00113: the Explorer's reverse directions — "opened within N days" and the
  -- three "at least N" floors. Appended, null-defaulted. Read routes only: a
  -- retention policy cannot carry them.
  p_opened_within_days integer default null,
  p_min_seen_count     integer default null,
  p_min_read_count     integer default null,
  p_min_opened_count   integer default null,
  -- 00114: labels the row must carry NONE of — an always-applied conjunct,
  -- independent of p_tags/p_tags_mode, so "tagged a AND NOT tagged b" is
  -- expressible. Appended, null-defaulted: null = not filtered.
  p_exclude_tags       text[]  default null
)
returns table (facet text, value text, count bigint)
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
  v_origin_pr integer[] := (
    select array_agg(x::integer)
      from unnest(coalesce(p_origin_pr, '{}'::text[])) as x
     where x ~ '^[0-9]+$'
  );
  v_created_cutoff timestamptz := case
    when p_min_age_days is null then null else now() - (p_min_age_days * interval '1 day')
  end;
  v_unseen_cutoff timestamptz := case
    when p_unseen_days is null then null else now() - (p_unseen_days * interval '1 day')
  end;
  -- 00113: the "opened within N days" lower bound, resolved once per call for
  -- the same reason as the two cutoffs above.
  v_opened_since timestamptz := case
    when p_opened_within_days is null then null else now() - (p_opened_within_days * interval '1 day')
  end;
  -- 00110: only `label`/tag has an `all` (AND / set-containment) mode — see
  -- the module header. Every other dimension, and the tag facet in `in`/`nin`
  -- mode, keep self-exclusion (unchanged).
  v_tag_cooccur boolean := (p_tags_mode = 'all');
begin
  return query
  with base as (
    select
      m.tags, m.source_agent, m.trigger, m.kind, m.host,
      m.origin_repo, m.origin_branch, m.origin_pr,
      m.org_id, o.slug as org_slug,
      -- Per-dimension match flag, from the shared predicates so it cannot
      -- drift from lorekit_memory_activity's. A null filter is "not filtered" →
      -- the helper returns true, so an untouched dimension never narrows.
      -- 00114: `ok_tag` is the WHOLE tag predicate — the include condition AND
      -- the exclusion — because that is what every OTHER dimension's count must
      -- apply. The tag facet itself self-excludes the include condition (or
      -- folds it back in for co-occurrence) but never the exclusion, so it reads
      -- `ok_tag_exclusion` on its own.
      (lorekit_match_tags(m.tags, p_tags, p_tags_mode)
       and lorekit_match_tags(m.tags, p_exclude_tags, 'none'))                as ok_tag,
      lorekit_match_tags(m.tags,          p_exclude_tags,  'none')              as ok_tag_exclusion,
      lorekit_match_text(m.source_agent,  p_source_agent,  p_source_agent_mode)  as ok_source_agent,
      lorekit_match_text(m.trigger,       p_trigger,       p_trigger_mode)       as ok_trigger,
      lorekit_match_text(m.kind,          p_kind,          p_kind_mode)          as ok_kind,
      lorekit_match_text(m.host,          p_host,          p_host_mode)          as ok_host,
      lorekit_match_text(m.origin_repo,   p_origin_repo,   p_origin_repo_mode)   as ok_origin_repo,
      lorekit_match_text(m.origin_branch, p_origin_branch, p_origin_branch_mode) as ok_origin_branch,
      lorekit_match_int (m.origin_pr,     v_origin_pr,     p_origin_pr_mode)     as ok_origin_pr,
      -- Owner: the computed identity is `personal` (org_id null) or the org slug.
      -- Stays inline — it is not one of the three column helpers (00064).
      (p_owner is null or case coalesce(p_owner_mode, 'in')
         when 'nin' then (
           (case when m.org_id is null then 'personal' else o.slug end) is not null
           and (case when m.org_id is null then 'personal' else o.slug end) <> all(p_owner)
         )
         else (
           ('personal' = any(p_owner) and m.org_id is null)
           or (m.org_id is not null and o.slug = any(p_owner))
         )
       end) as ok_owner
      from memories m
      -- A personal row has no org, so this is a LEFT join; org rows resolve to
      -- their slug. Visible org rows are always the caller's own orgs (the
      -- visibility predicate below admits them only via lorekit_member_org_ids),
      -- so `o.slug` is never a slug the caller cannot see.
      left join orgs o on o.id = m.org_id
     where (
             (v_actor is null and auth.role() = 'service_role')
             or m.user_id = v_actor
             or m.org_id = any(array(select lorekit_member_org_ids(v_actor)))
           )
       -- The calling key's restriction, applied ONCE here in the row-visibility
       -- predicate every emitted facet value is derived from — `origin_repo` is
       -- a repository name by construction, so an unnarrowed facet list leaks
       -- exactly what the scope catalog hides.
       and lorekit_api_token_scope_allowed(p_key_scopes, m.scope)
       and lorekit_api_token_org_allowed(p_key_org_access, p_key_org_ids, m.org_id)
       and (
             case
               when p_archived then m.archived_at is not null
               else m.archived_at is null
                    and (m.expires_at is null or m.expires_at > now())
             end
           )
       and (p_scope is null or m.scope = p_scope)
       -- 00108. Here rather than as an `ok_*` flag: these narrow the population
       -- every facet value is drawn from, they are not a dimension that can be
       -- self-excluded. Half-open window, matching lorekit_memory_list.
       and (p_created_since is null or m.created_at >= p_created_since)
       and (p_created_until is null or m.created_at <  p_created_until)
       and lorekit_match_retention(
             m.created_at, m.last_opened_at, m.seen_count, m.read_count, m.opened_count,
             v_created_cutoff, v_unseen_cutoff, p_max_seen_count, p_max_read_count, p_max_opened_count,
             v_opened_since, p_min_seen_count, p_min_read_count, p_min_opened_count
           )
  ), cells as (
    -- 00110: every branch now scans the FULL `base` population (not just rows
    -- that already satisfy the other flags) and carries a `matched` boolean
    -- instead of a row-level WHERE — the `group by` below therefore enumerates
    -- every value the dimension has, and the final `count` reflects only the
    -- ones actually matching. This is what keeps a non-matching value at
    -- `count = 0` instead of dropping it.
    select 'tag'::text as facet, t.tag as value,
           (b.ok_source_agent and b.ok_trigger and b.ok_kind and b.ok_host
            and b.ok_origin_repo and b.ok_origin_branch and b.ok_origin_pr and b.ok_owner
            -- Co-occurrence: fold the tag dimension's OWN flag back in only in
            -- `all` mode, so another label's count becomes "carries the
            -- selection AND this label" rather than the plain self-excluded
            -- total. `not v_tag_cooccur` keeps `in`/`nin` mode's existing
            -- self-exclusion untouched.
            and (not v_tag_cooccur or b.ok_tag)
            -- 00114: an excluded label is never self-excluded. Selecting another
            -- label still yields only rows carrying none of the excluded ones,
            -- and an excluded label stays listed at `count = 0` (00110's rule)
            -- rather than vanishing from the menu.
            and b.ok_tag_exclusion) as matched
      from base b
      cross join lateral unnest(b.tags) as t(tag)
    union all
    select 'source_agent', b.source_agent,
           (b.ok_tag and b.ok_trigger and b.ok_kind and b.ok_host
            and b.ok_origin_repo and b.ok_origin_branch and b.ok_origin_pr and b.ok_owner)
      from base b
     where b.source_agent is not null
    union all
    select 'trigger', b.trigger,
           (b.ok_tag and b.ok_source_agent and b.ok_kind and b.ok_host
            and b.ok_origin_repo and b.ok_origin_branch and b.ok_origin_pr and b.ok_owner)
      from base b
     where b.trigger is not null
    union all
    select 'kind', b.kind,
           (b.ok_tag and b.ok_source_agent and b.ok_trigger and b.ok_host
            and b.ok_origin_repo and b.ok_origin_branch and b.ok_origin_pr and b.ok_owner)
      from base b
     where b.kind is not null
    union all
    select 'host', b.host,
           (b.ok_tag and b.ok_source_agent and b.ok_trigger and b.ok_kind
            and b.ok_origin_repo and b.ok_origin_branch and b.ok_origin_pr and b.ok_owner)
      from base b
     where b.host is not null
    union all
    select 'origin_repo', b.origin_repo,
           (b.ok_tag and b.ok_source_agent and b.ok_trigger and b.ok_kind and b.ok_host
            and b.ok_origin_branch and b.ok_origin_pr and b.ok_owner)
      from base b
     where b.origin_repo is not null
    union all
    select 'origin_branch', b.origin_branch,
           (b.ok_tag and b.ok_source_agent and b.ok_trigger and b.ok_kind and b.ok_host
            and b.ok_origin_repo and b.ok_origin_pr and b.ok_owner)
      from base b
     where b.origin_branch is not null
    union all
    select 'origin_pr', b.origin_pr::text,
           (b.ok_tag and b.ok_source_agent and b.ok_trigger and b.ok_kind and b.ok_host
            and b.ok_origin_repo and b.ok_origin_branch and b.ok_owner)
      from base b
     where b.origin_pr is not null
    union all
    -- Owner is the ONE dimension self-excluded here (every other flag, NOT
    -- ok_owner), so a drilled-in owner still lists the alternative owner.
    select 'owner', case when b.org_id is null then 'personal' else b.org_slug end,
           (b.ok_tag and b.ok_source_agent and b.ok_trigger and b.ok_kind and b.ok_host
            and b.ok_origin_repo and b.ok_origin_branch and b.ok_origin_pr)
      from base b
  )
  select c.facet, c.value, count(*) filter (where c.matched) as count
    from cells c
   where c.value is not null
     and btrim(c.value) <> ''
   group by c.facet, c.value
   order by c.facet asc, count(*) filter (where c.matched) desc, c.value asc;
end;
$$;

-- lorekit_memory_list: definition from 00120_memory_version.sql
create or replace function lorekit_memory_list(
  p_user_id              uuid,
  p_archived             boolean     default false,
  p_scope                text        default null,
  p_key                  text        default null,
  p_key_prefix           text        default null,
  p_q                    text        default null,
  p_created_since        timestamptz default null,
  p_created_until        timestamptz default null,
  p_expires_after        timestamptz default null,
  p_expires_on_or_before timestamptz default null,
  p_tags                 text[]      default null,
  p_tags_mode            text        default 'any',
  p_source_agent         text[]      default null,
  p_source_agent_mode    text        default 'in',
  p_trigger              text[]      default null,
  p_trigger_mode         text        default 'in',
  p_kind                 text[]      default null,
  p_kind_mode            text        default 'in',
  p_host                 text[]      default null,
  p_host_mode            text        default 'in',
  p_origin_repo          text[]      default null,
  p_origin_repo_mode     text        default 'in',
  p_origin_branch        text[]      default null,
  p_origin_branch_mode   text        default 'in',
  p_origin_pr            text[]      default null,
  p_origin_pr_mode       text        default 'in',
  p_owner                text[]      default null,
  p_owner_mode           text        default 'in',
  p_sort                 text        default 'updated_at',
  p_cursor_ts            timestamptz default null,
  p_cursor_id            uuid        default null,
  p_limit                integer     default 51,
  p_key_scopes           text[]      default '{}',
  p_key_org_access       text        default 'all',
  p_key_org_ids          uuid[]      default '{}',
  p_min_age_days         integer     default null,
  p_unseen_days          integer     default null,
  p_max_seen_count       integer     default null,
  p_max_read_count       integer     default null,
  p_max_opened_count     integer     default null,
  -- 00113: the Explorer's reverse directions, appended and null-defaulted.
  p_opened_within_days   integer     default null,
  p_min_seen_count       integer     default null,
  p_min_read_count       integer     default null,
  p_min_opened_count     integer     default null,
  -- 00113: the keyset cursor for `p_sort => 'opened_count'`. An integer sort
  -- needs an integer cursor; `p_cursor_ts` keeps serving the timestamp sorts —
  -- since 00115 including the nullable `last_opened_at`.
  p_cursor_count         integer     default null,
  -- 00114: labels the row must carry NONE of — an always-applied conjunct,
  -- independent of p_tags/p_tags_mode, so "tagged a AND NOT tagged b" is
  -- expressible. Appended, null-defaulted: null = not filtered.
  p_exclude_tags         text[]      default null
)
returns table (
  id             uuid,
  scope          text,
  key            text,
  value          text,
  tags           text[],
  source_agent   text,
  trigger        text,
  created_at     timestamptz,
  updated_at     timestamptz,
  expires_at     timestamptz,
  archived_at    timestamptz,
  origin_repo    text,
  origin_branch  text,
  origin_commit  text,
  origin_pr      integer,
  kind           text,
  host           text,
  seen_count     integer,
  read_count     integer,
  opened_count   integer,
  last_read_at   timestamptz,
  last_opened_at timestamptz,
  org_id         uuid,
  created_by     uuid,
  updated_by     uuid,
  org_name       text,
  org_slug       text,
  total_count    integer,
  version        integer  -- 00120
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
  v_origin_pr integer[] := (
    select array_agg(x::integer)
      from unnest(coalesce(p_origin_pr, '{}'::text[])) as x
     where x ~ '^0*[0-9]{1,9}$'
  );
  -- 00113: `opened_count` joins the two date sorts; 00115: `last_opened_at`.
  -- Anything else still falls back to `updated_at`, so an unknown value cannot
  -- reach the format() below.
  v_sort text := case
    when p_sort in ('created_at', 'opened_count', 'last_opened_at') then p_sort else 'updated_at'
  end;
  -- Which bound parameter carries the keyset value: the integer cursor ($44)
  -- for the count sort, the timestamp cursor ($29) for the others. A fixed
  -- placeholder chosen here, never caller text, so splicing it is safe.
  v_cursor text := case when v_sort = 'opened_count' then '$44' else '$29' end;
  -- The keyset predicate and the ORDER BY, per sort. Built from fixed text and
  -- `v_sort` (whitelisted above, quoted with %I) only.
  --
  -- 00115: `last_opened_at` is NULLABLE, so it cannot use the shared shape —
  -- NULLs would sort first under `desc`, and `col < cursor` is never true for
  -- a NULL row, so the never-opened tail would be unreachable past page one.
  -- See the header for the three cursor states.
  v_keyset text := case
    when v_sort = 'last_opened_at' then
      $k$(
             $30 is null
             or case
                  when $29 is null then m.last_opened_at is null and m.id < $30
                  else m.last_opened_at < $29
                       or (m.last_opened_at = $29 and m.id < $30)
                       or m.last_opened_at is null
                end
           )$k$
    else format(
      '(%2$s is null or m.%1$I < %2$s or (m.%1$I = %2$s and m.id < $30))',
      v_sort, v_cursor)
  end;
  v_order text := case
    when v_sort = 'last_opened_at' then 'm.last_opened_at desc nulls last, m.id desc'
    else format('m.%I desc, m.id desc', v_sort)
  end;
  -- Resolved once per call so lorekit_match_retention stays immutable (00108).
  v_created_cutoff timestamptz := case
    when p_min_age_days is null then null else now() - (p_min_age_days * interval '1 day')
  end;
  v_unseen_cutoff timestamptz := case
    when p_unseen_days is null then null else now() - (p_unseen_days * interval '1 day')
  end;
  -- 00113: the "opened within N days" lower bound, resolved once per call for
  -- the same reason as the two cutoffs above.
  v_opened_since timestamptz := case
    when p_opened_within_days is null then null else now() - (p_opened_within_days * interval '1 day')
  end;
begin
  return query execute format($q$
    select
      m.id, m.scope, m.key, m.value, m.tags, m.source_agent, m.trigger,
      m.created_at, m.updated_at, m.expires_at, m.archived_at,
      m.origin_repo, m.origin_branch, m.origin_commit, m.origin_pr,
      m.kind, m.host, m.seen_count,
      m.read_count, m.opened_count, m.last_read_at, m.last_opened_at,
      m.org_id, m.created_by, m.updated_by,
      o.name as org_name, o.slug as org_slug,
      (count(*) over ())::integer as total_count,
      m.version  -- 00120
      from memories m
      left join orgs o on o.id = m.org_id
     where (
             ($1 is null and auth.role() = 'service_role')
             or m.user_id = $1
             or m.org_id = any(array(select lorekit_member_org_ids($1)))
           )
       and lorekit_api_token_scope_allowed($32, m.scope)
       and lorekit_api_token_org_allowed($33, $34, m.org_id)
       and (
             case
               when $2 then m.archived_at is not null
               else m.archived_at is null
                    and (m.expires_at is null or m.expires_at > now())
             end
           )
       and ($3 is null or m.scope = $3)
       and ($4 is null or m.key = $4)
       and ($5 is null or m.key ilike $5 || '%%')
       and ($6 is null or m.key ilike '%%' || $6 || '%%' or m.value ilike '%%' || $6 || '%%')
       and ($7 is null or m.created_at >= $7)
       and ($8 is null or m.created_at < $8)
       and ($9  is null or m.expires_at > $9)
       and ($10 is null or m.expires_at <= $10)
       and lorekit_match_tags(m.tags,          $11, $12)
       and lorekit_match_tags(m.tags,          $45, 'none')
       and lorekit_match_text(m.source_agent,  $13, $14)
       and lorekit_match_text(m.trigger,       $15, $16)
       and lorekit_match_text(m.kind,          $17, $18)
       and lorekit_match_text(m.host,          $19, $20)
       and lorekit_match_text(m.origin_repo,   $21, $22)
       and lorekit_match_text(m.origin_branch, $23, $24)
       and lorekit_match_int (m.origin_pr,     $25, $26)
       and ($27 is null or case coalesce($28, 'in')
             when 'nin' then (
               (case when m.org_id is null then 'personal' else o.slug end) is not null
               and (case when m.org_id is null then 'personal' else o.slug end) <> all($27)
             )
             else (
               ('personal' = any($27) and m.org_id is null)
               or (m.org_id is not null and o.slug = any($27))
             )
           end)
       and lorekit_match_retention(
             m.created_at, m.last_opened_at, m.seen_count, m.read_count, m.opened_count,
             $35, $36, $37, $38, $39,
             $40, $41, $42, $43
           )
       and %1$s
     order by %2$s
     limit $31
  $q$, v_keyset, v_order)
  using
    v_actor, coalesce(p_archived, false), p_scope, p_key, p_key_prefix, p_q,
    p_created_since, p_created_until, p_expires_after, p_expires_on_or_before,
    p_tags, p_tags_mode,
    p_source_agent, p_source_agent_mode,
    p_trigger, p_trigger_mode,
    p_kind, p_kind_mode,
    p_host, p_host_mode,
    p_origin_repo, p_origin_repo_mode,
    p_origin_branch, p_origin_branch_mode,
    v_origin_pr, p_origin_pr_mode,
    p_owner, p_owner_mode,
    p_cursor_ts, p_cursor_id,
    greatest(coalesce(p_limit, 51), 1),
    coalesce(p_key_scopes, '{}'::text[]),
    coalesce(p_key_org_access, 'all'),
    coalesce(p_key_org_ids, '{}'::uuid[]),
    v_created_cutoff, v_unseen_cutoff, p_max_seen_count, p_max_read_count,
    p_max_opened_count,
    v_opened_since, p_min_seen_count, p_min_read_count, p_min_opened_count,
    p_cursor_count,
    p_exclude_tags;
end;
$$;

-- lorekit_memory_pivot: definition from 00114_exclude_tags_dimension.sql
create or replace function lorekit_memory_pivot(
  p_row_facet          text,
  p_col_facet          text,
  p_user_id            uuid    default null,
  p_archived           boolean default false,
  p_scope              text    default null,
  p_limit              integer default 400,
  p_tags               text[]  default null,
  p_tags_mode          text    default 'any',
  p_source_agent       text[]  default null,
  p_source_agent_mode  text    default 'in',
  p_trigger            text[]  default null,
  p_trigger_mode       text    default 'in',
  p_kind               text[]  default null,
  p_kind_mode          text    default 'in',
  p_host               text[]  default null,
  p_host_mode          text    default 'in',
  p_origin_repo        text[]  default null,
  p_origin_repo_mode   text    default 'in',
  p_origin_branch      text[]  default null,
  p_origin_branch_mode text    default 'in',
  p_origin_pr          text[]  default null,
  p_origin_pr_mode     text    default 'in',
  p_owner              text[]  default null,
  p_owner_mode         text    default 'in',
  -- The CALLING KEY's restriction (00068), defaulted to unrestricted.
  p_key_scopes         text[]  default '{}',
  p_key_org_access     text    default 'all',
  p_key_org_ids        uuid[]  default '{}',
  -- 00108: the created_at window and the five retention thresholds.
  p_created_since      timestamptz default null,
  p_created_until      timestamptz default null,
  p_min_age_days       integer default null,
  p_unseen_days        integer default null,
  p_max_seen_count     integer default null,
  p_max_read_count     integer default null,
  p_max_opened_count   integer default null,
  -- 00113: the Explorer's reverse directions — "opened within N days" and the
  -- three "at least N" floors. Appended, null-defaulted. Read routes only: a
  -- retention policy cannot carry them.
  p_opened_within_days integer default null,
  p_min_seen_count     integer default null,
  p_min_read_count     integer default null,
  p_min_opened_count   integer default null,
  -- 00114: labels the row must carry NONE of — an always-applied conjunct,
  -- independent of p_tags/p_tags_mode, so "tagged a AND NOT tagged b" is
  -- expressible. Appended, null-defaulted: null = not filtered.
  p_exclude_tags       text[]  default null
)
returns table (row_value text, col_value text, count bigint)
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
  v_origin_pr integer[] := (
    select array_agg(x::integer)
      from unnest(coalesce(p_origin_pr, '{}'::text[])) as x
     where x ~ '^[0-9]+$'
  );
  v_created_cutoff timestamptz := case
    when p_min_age_days is null then null else now() - (p_min_age_days * interval '1 day')
  end;
  v_unseen_cutoff timestamptz := case
    when p_unseen_days is null then null else now() - (p_unseen_days * interval '1 day')
  end;
  -- 00113: the "opened within N days" lower bound, resolved once per call for
  -- the same reason as the two cutoffs above.
  v_opened_since timestamptz := case
    when p_opened_within_days is null then null else now() - (p_opened_within_days * interval '1 day')
  end;
begin
  return query
  with base as (
    select
      m.tags, m.source_agent, m.trigger, m.kind, m.host,
      m.origin_repo, m.origin_branch, m.origin_pr,
      m.org_id, o.slug as org_slug,
      lorekit_match_tags(m.tags,          p_tags,          p_tags_mode)          as ok_tag,
      lorekit_match_text(m.source_agent,  p_source_agent,  p_source_agent_mode)  as ok_source_agent,
      lorekit_match_text(m.trigger,       p_trigger,       p_trigger_mode)       as ok_trigger,
      lorekit_match_text(m.kind,          p_kind,          p_kind_mode)          as ok_kind,
      lorekit_match_text(m.host,          p_host,          p_host_mode)          as ok_host,
      lorekit_match_text(m.origin_repo,   p_origin_repo,   p_origin_repo_mode)   as ok_origin_repo,
      lorekit_match_text(m.origin_branch, p_origin_branch, p_origin_branch_mode) as ok_origin_branch,
      lorekit_match_int (m.origin_pr,     v_origin_pr,     p_origin_pr_mode)     as ok_origin_pr,
      -- Owner stays inline for lorekit_memory_facets' reason: it is a
      -- LEFT JOIN-computed identity, not one of the three column helpers.
      (p_owner is null or case coalesce(p_owner_mode, 'in')
         when 'nin' then (
           (case when m.org_id is null then 'personal' else o.slug end) is not null
           and (case when m.org_id is null then 'personal' else o.slug end) <> all(p_owner)
         )
         else (
           ('personal' = any(p_owner) and m.org_id is null)
           or (m.org_id is not null and o.slug = any(p_owner))
         )
       end) as ok_owner
      from memories m
      left join orgs o on o.id = m.org_id
     where (
             (v_actor is null and auth.role() = 'service_role')
             or m.user_id = v_actor
             or m.org_id = any(array(select lorekit_member_org_ids(v_actor)))
           )
       and lorekit_api_token_scope_allowed(p_key_scopes, m.scope)
       and lorekit_api_token_org_allowed(p_key_org_access, p_key_org_ids, m.org_id)
       and (
             case
               when p_archived then m.archived_at is not null
               else m.archived_at is null
                    and (m.expires_at is null or m.expires_at > now())
             end
           )
       and (p_scope is null or m.scope = p_scope)
       -- 00108. Row-visibility, not an `ok_*` flag — see lorekit_memory_facets.
       and (p_created_since is null or m.created_at >= p_created_since)
       and (p_created_until is null or m.created_at <  p_created_until)
       and lorekit_match_retention(
             m.created_at, m.last_opened_at, m.seen_count, m.read_count, m.opened_count,
             v_created_cutoff, v_unseen_cutoff, p_max_seen_count, p_max_read_count, p_max_opened_count,
             v_opened_since, p_min_seen_count, p_min_read_count, p_min_opened_count
           )
       -- 00114: in the population, not an axis-excludable `ok_*` flag — with a
       -- tag axis an excluded label must still yield no cell, and a matrix
       -- emits no zero cells, so narrowing `base` is the exact equivalent.
       and lorekit_match_tags(m.tags, p_exclude_tags, 'none')
  )
  select rv.value, cv.value, count(*)::bigint
    from base b
    cross join lateral lorekit_memory_facet_value(
      p_row_facet, b.tags, b.source_agent, b.trigger, b.kind, b.host,
      b.origin_repo, b.origin_branch, b.origin_pr, b.org_id, b.org_slug
    ) as rv(value)
    cross join lateral lorekit_memory_facet_value(
      p_col_facet, b.tags, b.source_agent, b.trigger, b.kind, b.host,
      b.origin_repo, b.origin_branch, b.origin_pr, b.org_id, b.org_slug
    ) as cv(value)
   -- Each dimension's own filter applies UNLESS it is one of the two axes —
   -- see the self-exclusion note at the top. One line per dimension so adding
   -- a tenth is one line here, not a re-derivation.
   where (p_row_facet = 'tag'           or p_col_facet = 'tag'           or b.ok_tag)
     and (p_row_facet = 'source_agent'  or p_col_facet = 'source_agent'  or b.ok_source_agent)
     and (p_row_facet = 'trigger'       or p_col_facet = 'trigger'       or b.ok_trigger)
     and (p_row_facet = 'kind'          or p_col_facet = 'kind'          or b.ok_kind)
     and (p_row_facet = 'host'          or p_col_facet = 'host'          or b.ok_host)
     and (p_row_facet = 'origin_repo'   or p_col_facet = 'origin_repo'   or b.ok_origin_repo)
     and (p_row_facet = 'origin_branch' or p_col_facet = 'origin_branch' or b.ok_origin_branch)
     and (p_row_facet = 'origin_pr'     or p_col_facet = 'origin_pr'     or b.ok_origin_pr)
     and (p_row_facet = 'owner'         or p_col_facet = 'owner'         or b.ok_owner)
     -- A null column value yields no cell, matching lorekit_memory_facets.
     and rv.value is not null
     and cv.value is not null
   group by rv.value, cv.value
   -- Densest cells first, so a caller that has to truncate keeps the ones
   -- worth drawing. Deterministic tie-break so a page boundary is stable.
   order by count(*) desc, rv.value asc, cv.value asc
   limit greatest(p_limit, 0);
end;
$$;

-- lorekit_memory_read_ranking: definition from 00085_memory_read_ranking.sql
create or replace function lorekit_memory_read_ranking(
  p_user_id    uuid,
  p_direction  text    default 'hot',
  p_scope      text    default null,
  p_limit      integer default 20,
  p_key_scopes text[]  default '{}'
)
returns table (
  id           uuid,
  scope        text,
  key          text,
  read_count   integer,
  last_read_at timestamptz,
  seen_count   integer,
  created_at   timestamptz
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
begin
  if p_direction is null or p_direction not in ('hot', 'cold') then
    raise exception 'invalid direction %, expected hot or cold', p_direction
      using errcode = '22023';
  end if;

  return query
    select m.id, m.scope, m.key, m.read_count, m.last_read_at, m.seen_count, m.created_at
      from memories m
     where (
             (v_actor is null and auth.role() = 'service_role')
             or m.user_id = v_actor
             or m.org_id = any(array(select lorekit_member_org_ids(v_actor)))
           )
       and m.archived_at is null
       and (m.expires_at is null or m.expires_at > now())
       and (p_scope is null or m.scope = p_scope)
       -- A scoped API key (00068/00069) sees only ITS allowed scopes on an
       -- unfiltered call, the same narrowing lorekit_read_activity applies —
       -- an unscoped/JWT caller passes an empty p_key_scopes, under which
       -- lorekit_api_token_scope_allowed admits everything.
       and lorekit_api_token_scope_allowed(p_key_scopes, m.scope)
     order by
       case when p_direction = 'hot' then m.read_count end desc,
       case when p_direction = 'hot' then m.last_read_at end desc nulls last,
       case when p_direction = 'cold' then m.read_count end asc,
       case when p_direction = 'cold' then m.created_at end asc,
       m.id desc
     limit v_limit;
end;
$$;

-- lorekit_memory_relevant_candidates: definition from 00112_relevant_ranking.sql
create or replace function lorekit_memory_relevant_candidates(
  p_user_id    uuid,
  p_q          text    default null,
  p_scopes     text[]  default '{}',
  p_key_scopes text[]  default '{}',
  p_key_org_access text    default 'all',
  p_key_org_ids    uuid[]  default '{}',
  p_limit      integer default 200
)
returns table (
  scope      text,
  key        text,
  value      text,
  seen_count integer,
  updated_at timestamptz,
  tags       text[],
  origin_pr  integer,
  relevance  double precision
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
  -- Clamped the same way every sibling analytics RPC clamps: the caller names
  -- the candidate cap, but the cap is this function's cost ceiling, not the
  -- caller's to raise without bound.
  v_limit integer := least(greatest(coalesce(p_limit, 200), 1), 1000);
  -- NULL and '' are BOTH "no query", matching the handler's `if (params.q)`
  -- falsiness exactly so the pre-RPC behaviour is preserved byte for byte.
  --
  -- A non-empty `p_q` whose tsquery comes back EMPTY (every term a stopword,
  -- e.g. 'the') is deliberately NOT folded into the no-query path: an empty
  -- tsquery matches nothing, so such a request returns no candidates — which
  -- is exactly what the PostgREST `.textSearch` form did. Folding it into "no
  -- query" would silently turn a request that asked a question into the
  -- unfiltered recency list, which is a different answer, not a better one.
  v_query tsquery := case
    when p_q is null or p_q = '' then null
    else websearch_to_tsquery('english', p_q)
  end;
begin
  return query
    select
      m.scope,
      m.key,
      m.value,
      m.seen_count,
      m.updated_at,
      m.tags,
      m.origin_pr,
      -- NULL when no query was asked — the absence of a relevance opinion,
      -- which the handler maps to 0 exactly as the binary form did. `greatest(
      -- …, 0)` is a floor, not a clamp: ts_rank_cd is non-negative by
      -- definition, and the floor documents that an authorization-adjacent
      -- numeric never leaves this function negative.
      case
        when v_query is null then null::double precision
        else greatest(ts_rank_cd(m.fts, v_query), 0)::double precision
      end as relevance
      from memories m
     where (
             -- Service-role with no actor (CI) reads everything, the same
             -- escape hatch 00085 carries.
             (v_actor is null and auth.role() = 'service_role')
             or m.user_id = v_actor
             or m.org_id = any(array(select lorekit_member_org_ids(v_actor)))
           )
       -- Active lore only — the partition every read path applies. An archived
       -- or expired lesson is not a candidate for "what should I read".
       and m.archived_at is null
       and (m.expires_at is null or m.expires_at > now())
       and lorekit_api_token_org_allowed(
             coalesce(p_key_org_access, 'all'),
             coalesce(p_key_org_ids, '{}'::uuid[]),
             m.org_id
           )
       and lorekit_api_token_scope_allowed(p_key_scopes, m.scope)
       and (coalesce(cardinality(p_scopes), 0) = 0 or m.scope = any(p_scopes))
       and (v_query is null or m.fts @@ v_query)
     order by
       -- RANK FIRST when there is a rank to sort by — this is the half that
       -- closes the "recency-windowed, not global" caveat. With no query every
       -- row's sort key is NULL, so the expression collapses and the ordering
       -- is the pre-RPC `updated_at desc, id desc` exactly.
       case when v_query is null then null else ts_rank_cd(m.fts, v_query) end
         desc nulls last,
       m.updated_at desc,
       -- The total-order tie-break. Without it the set that survives the cap
       -- could differ between two identical requests, which is the one way
       -- this endpoint could be non-deterministic without any caller being
       -- able to see why.
       m.id desc
     limit v_limit;
end;
$$;

-- lorekit_memory_utility_census: definition from 00106_memory_utility_grid.sql
create or replace function lorekit_memory_utility_census(
  p_user_id             uuid,
  p_scope               text    default null,
  p_key_scopes          text[]  default '{}',
  p_min_deliveries      integer default 10,
  p_min_age_days        integer default 7,
  p_chosen_pull_through numeric default 0.02,
  p_broad_reach         integer default 100
)
returns table (
  utility text,
  n       bigint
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
begin
  return query
    -- LEFT JOIN off the five names rather than grouping the rows: a quadrant
    -- with no members must come back as 0, not be absent. An absent key reads
    -- to a client as "not measured", and "you have no noise tax" is a very
    -- different answer from "we did not look".
    select q.utility, coalesce(c.n, 0)::bigint
      from unnest(array['load-bearing', 'specialist', 'noise-tax', 'dormant', 'unproven']) as q(utility)
      left join (
        select lorekit_lesson_utility(
                 m.read_count, m.opened_count, m.created_at,
                 p_min_deliveries, p_min_age_days, p_chosen_pull_through, p_broad_reach, now()
               ) as utility,
               count(*) as n
          from memories m
         where (
                 (v_actor is null and auth.role() = 'service_role')
                 or m.user_id = v_actor
                 or m.org_id = any(array(select lorekit_member_org_ids(v_actor)))
               )
           and m.archived_at is null
           and (m.expires_at is null or m.expires_at > now())
           and (p_scope is null or m.scope = p_scope)
           and lorekit_api_token_scope_allowed(p_key_scopes, m.scope)
         group by 1
      ) c on c.utility = q.utility;
end;
$$;

-- lorekit_memory_utility_rows: definition from 00106_memory_utility_grid.sql
create or replace function lorekit_memory_utility_rows(
  p_user_id             uuid,
  p_utility             text,
  p_scope               text    default null,
  p_limit               integer default 20,
  p_key_scopes          text[]  default '{}',
  p_min_deliveries      integer default 10,
  p_min_age_days        integer default 7,
  p_chosen_pull_through numeric default 0.02,
  p_broad_reach         integer default 100
)
returns table (
  id             uuid,
  scope          text,
  key            text,
  read_count     integer,
  opened_count   integer,
  last_opened_at timestamptz,
  created_at     timestamptz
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
begin
  if p_utility is null
     or p_utility not in ('load-bearing', 'specialist', 'noise-tax', 'dormant', 'unproven') then
    raise exception 'invalid utility %, expected one of load-bearing, specialist, noise-tax, dormant, unproven', p_utility
      using errcode = '22023';
  end if;

  return query
    select m.id, m.scope, m.key, m.read_count, m.opened_count, m.last_opened_at, m.created_at
      from memories m
     where (
             (v_actor is null and auth.role() = 'service_role')
             or m.user_id = v_actor
             or m.org_id = any(array(select lorekit_member_org_ids(v_actor)))
           )
       and m.archived_at is null
       and (m.expires_at is null or m.expires_at > now())
       and (p_scope is null or m.scope = p_scope)
       and lorekit_api_token_scope_allowed(p_key_scopes, m.scope)
       and lorekit_lesson_utility(
             m.read_count, m.opened_count, m.created_at,
             p_min_deliveries, p_min_age_days, p_chosen_pull_through, p_broad_reach, now()
           ) = p_utility
     -- Most-delivered first WITHIN a quadrant, because that is the order the
     -- action wants: the noise-tax row costing the most context is the one to
     -- prune first, and the load-bearing row reaching the most sessions is the
     -- one to promote first. `id desc` is the stable tiebreak every other
     -- ranked read in this family uses.
     order by m.read_count desc, m.opened_count desc, m.id desc
     limit v_limit;
end;
$$;

-- lorekit_memory_delivery_cost: definition from 00106_memory_utility_grid.sql
create or replace function lorekit_memory_delivery_cost(
  p_user_id    uuid,
  p_since      timestamptz default null,
  p_until      timestamptz default null,
  p_scope      text        default null,
  p_key_scopes text[]      default '{}'
)
returns table (
  delivered_reads  bigint,
  chosen_reads     bigint,
  delivered_tokens bigint,
  chosen_tokens    bigint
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
begin
  return query
    -- `coalesce` on the aggregates, not on the row: `sum` over no rows is
    -- NULL, and a client reading `delivered_tokens: null` as 0 is the kind of
    -- accidental agreement that breaks the first time a caller is stricter.
    -- An account with no recorded reads gets four honest zeroes.
    select
      coalesce(sum(d.count), 0)::bigint,
      coalesce(sum(d.count) filter (where d.read_kind = 'targeted'), 0)::bigint,
      coalesce(sum(d.count * ceil(length(m.value) / 4.0)), 0)::bigint,
      coalesce(sum(d.count * ceil(length(m.value) / 4.0)) filter (where d.read_kind = 'targeted'), 0)::bigint
      from memory_read_daily d
      join memories m on m.id = d.memory_id
     where (
             (v_actor is null and auth.role() = 'service_role')
             or m.user_id = v_actor
             or m.org_id = any(array(select lorekit_member_org_ids(v_actor)))
           )
       -- Archived lore is deliberately INCLUDED: it was delivered while it was
       -- live, and the point of this figure is what the reads actually cost.
       -- Excluding it would make the bill drop retroactively every time
       -- something is pruned, which is exactly backwards as a feedback signal.
       and (p_scope is null or m.scope = p_scope)
       and lorekit_api_token_scope_allowed(p_key_scopes, m.scope)
       -- HALF-OPEN `[since, until)`, the same asymmetry `/activity` and
       -- `/read-activity` use, so two adjacent windows partition the reads
       -- instead of both claiming the boundary day. The comparison is at DAY
       -- grain because `memory_read_daily` is a daily rollup and no finer
       -- answer exists — which makes `until` exclusive of the whole day it
       -- names. A caller wanting "through right now" therefore passes NO
       -- `until` (the default) rather than `now()`, which would drop today.
       and (p_since is null or d.day >= p_since::date)
       and (p_until is null or d.day <  p_until::date);
end;
$$;
