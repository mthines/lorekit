-- 00131 — evaluate `auth.<fn>()` once per statement in every RLS policy, and fold
-- memories' two SELECT policies into one.
--
-- WHY. Supabase's performance advisor reports 26 `auth_rls_initplan` findings.
-- A bare `auth.uid()` in a policy is a volatile-looking function call that
-- Postgres re-evaluates for EVERY row the policy filters; `(select auth.uid())`
-- is an uncorrelated InitPlan evaluated ONCE per statement. The cost is linear
-- in rows scanned, so it grows with users: `memories` (13.7k rows today) is read
-- under RLS by every dashboard query. Same rule REVIEW.md invariant 7 already
-- imposes on NEW policies; this migration brings the 26 legacy ones up to it.
--
-- WHAT CHANGES, AND WHAT DOES NOT. Every policy keeps its name, command, role
-- list (`public`) and PERMISSIVE kind. Only the expression text changes:
--   auth.uid()   -> (select auth.uid())
--   auth.role()  -> (select auth.role())
--   auth.jwt()   -> (select auth.jwt())
-- `(select f())` returns the same value as `f()` inside one statement, so who
-- can see or do what is unchanged. The rewrite is done with ALTER POLICY, so a
-- policy is never absent, even for a moment.
--
-- ONE MERGE (the memories SELECT policies). `rls_read` is
--     archived_at IS NULL     AND P
-- and `rls_read_archived` is
--     archived_at IS NOT NULL AND P          (same P, byte for byte)
-- Permissive policies OR, so the effective predicate is
--     (archived_at IS NULL AND P) OR (archived_at IS NOT NULL AND P).
-- `archived_at IS [NOT] NULL` is never NULL, so exactly one disjunct has a true
-- first conjunct and the other a false one: the OR is P in all three truth
-- values. `rls_read` becomes plain P and `rls_read_archived` is dropped. The
-- owner still sees their archived rows (the dashboard Archive tab, 00003/00015)
-- and nobody gains or loses a row; the read tools keep filtering
-- `archived_at is null` themselves, as they always did.
--
-- NOT MERGED: `rls_org_invites_select_invitee` and `rls_org_invites_select_manage`.
-- Their OR is equally mechanical, but the invitee policy reads
-- `auth.jwt() -> 'user_metadata'`, which a signed-in user can edit. That is a
-- known security item with its own follow-up, and a fix will drop or replace
-- that policy BY NAME. Folding it into a new combined policy would make such a
-- migration a silent no-op next to a still-open clause. Both policies keep their
-- names and their predicates (only the `auth.jwt()` / `auth.uid()` wrapping
-- changes); the two `multiple_permissive_policies` findings on org_invites stay
-- open on purpose.
--
-- NO INDEXES ADDED for the 7 `unindexed_foreign_keys`. No query filters on any
-- of these columns (`rg` over packages/, supabase/functions/, scripts/ and every
-- plpgsql body in pg_proc): they are only SELECTed as payload or SET by writes.
-- The one cost a missing FK index has is the referential action when the
-- REFERENCED row is deleted, and for each of them that is rare and small:
--   memories.created_by, memories.updated_by -> auth.users ON DELETE SET NULL
--     Runs once per account deletion (/api/user/delete) as a scan of `memories`
--     (22 MB heap, 13.7k rows: milliseconds). `memories` carries 132 MB of
--     indexes on a Nano instance that 00130 had to put on a diet, and every
--     index there taxes every write. Revisit when `memories` is ~100x larger.
--   usage_events.org_id -> orgs ON DELETE SET NULL
--     Runs once per org deletion; usage_events is the highest-volume table
--     (00130 dropped four unused indexes on it). A partial
--     `(org_id) where org_id is not null` is the shape to use if org deletion
--     ever becomes frequent.
--   orgs.created_by, org_invites.invited_by -> auth.users ON DELETE SET NULL
--     Tables of a few rows.
--   user_plans.plan_name, user_limits.plan_name -> plans(name), no action
--     Checked only when a `plans` row is deleted (1 row, hand-managed).
--
-- LOCKS. ALTER POLICY / DROP POLICY take ACCESS EXCLUSIVE on the table, held to
-- the end of this one-transaction file. The statements are catalog-only (no
-- scan, no rewrite), but a queued ACCESS EXCLUSIVE stalls every request behind
-- it, so each table runs under `lock_timeout` 1 s and is retried every 3 s, up
-- to 20 times (~80 s), like 00129/00130. The two big tables (`audit_log`,
-- `memories`) go last so their locks are held for the shortest time.
--
-- UNDO. Re-create the pre-00131 text with `alter policy` (the definitions are
-- in the migrations that created each policy, 00001-00114), and re-create
-- `rls_read_archived` with `using (archived_at is not null and <P>)`.

set local lock_timeout = '1s';

do $$
declare
  v_group   text;
  v_attempt integer;
  v_done    boolean;
begin
  foreach v_group in array array[
    -- api_tokens
    $g$
    alter policy "rls_api_tokens_delete" on api_tokens
      using (user_id = (select auth.uid()));
    alter policy "rls_api_tokens_insert" on api_tokens
      with check (user_id = (select auth.uid()));
    alter policy "rls_api_tokens_select" on api_tokens
      using (user_id = (select auth.uid()));
    $g$,
    -- github_installations, and the two tables that read through it
    $g$
    alter policy "rls_github_installations_select" on github_installations
      using ((user_id = (select auth.uid())) and (status = 'linked'::text));
    $g$,
    $g$
    alter policy "rls_github_relevance_configs_select" on github_relevance_configs
      using (installation_id in (
        select i.installation_id
          from github_installations i
         where i.user_id = (select auth.uid()) and i.status = 'linked'::text));
    $g$,
    $g$
    alter policy "rls_installation_repositories_select" on installation_repositories
      using (installation_id in (
        select i.installation_id
          from github_installations i
         where i.user_id = (select auth.uid()) and i.status = 'linked'::text));
    $g$,
    -- org_invites: predicates unchanged, see NOT MERGED above
    $g$
    alter policy "rls_org_invites_select_invitee" on org_invites
      using (
        (status = 'pending'::text)
        and (
          (invitee_email = lower(((select auth.jwt()) ->> 'email'::text)))
          or (invitee_handle = lower((((select auth.jwt()) -> 'user_metadata'::text) ->> 'user_name'::text)))
        )
      );
    alter policy "rls_org_invites_select_manage" on org_invites
      using (lorekit_org_can((select auth.uid()), org_id, 'invite'::text));
    $g$,
    $g$
    alter policy "rls_org_limits_select" on org_limits
      using (org_id in (select lorekit_member_org_ids((select auth.uid()))));
    $g$,
    $g$
    alter policy "rls_org_members_select" on org_members
      using (lorekit_org_role((select auth.uid()), org_id) is not null);
    $g$,
    $g$
    alter policy "rls_scope_bindings_select" on org_scope_bindings
      using (org_id in (select lorekit_member_org_ids((select auth.uid()))));
    $g$,
    $g$
    alter policy "rls_orgs_select" on orgs
      using (
        (deleted_at is null)
        and (id in (select org_members.org_id from org_members
                     where org_members.user_id = (select auth.uid())))
      );
    $g$,
    $g$
    alter policy "rls_retention_policies_owner" on retention_policies
      using (user_id = (select auth.uid()))
      with check (user_id = (select auth.uid()));
    $g$,
    $g$
    alter policy "rls_usage_events_select" on usage_events
      using (user_id = (select auth.uid()));
    $g$,
    $g$
    alter policy "rls_user_limits_select" on user_limits
      using (user_id = (select auth.uid()));
    $g$,
    $g$
    alter policy "rls_user_plans_select" on user_plans
      using (user_id = (select auth.uid()));
    $g$,
    $g$
    alter policy "rls_webhook_secrets_insert" on webhook_secrets
      with check (user_id = (select auth.uid()));
    alter policy "rls_webhook_secrets_select" on webhook_secrets
      using (user_id = (select auth.uid()));
    alter policy "rls_webhook_secrets_update" on webhook_secrets
      using (user_id = (select auth.uid()));
    $g$,
    -- the two large tables last
    $g$
    alter policy "rls_audit_log_insert" on audit_log
      with check (user_id = (select auth.uid()));
    alter policy "rls_audit_log_select" on audit_log
      using (user_id = (select auth.uid()));
    $g$,
    $g$
    alter policy "rls_delete" on memories
      using ((user_id = (select auth.uid())) or ((select auth.role()) = 'service_role'::text));
    alter policy "rls_insert" on memories
      with check ((user_id = (select auth.uid())) or ((select auth.role()) = 'service_role'::text));
    alter policy "rls_update" on memories
      using ((user_id = (select auth.uid())) or ((select auth.role()) = 'service_role'::text));
    alter policy "rls_read" on memories
      using (
        (user_id = (select auth.uid()))
        or (org_id in (select lorekit_member_org_ids((select auth.uid()))))
      );
    drop policy if exists "rls_read_archived" on memories;
    $g$
  ] loop
    v_done := false;
    for v_attempt in 1 .. 20 loop
      begin
        execute v_group;
        v_done := true;
        exit;
      exception when lock_not_available then
        perform pg_sleep(3);
      end;
    end loop;

    if not v_done then
      raise exception 'could not alter RLS policies (a table stayed locked for ~80 s): %', left(trim(v_group), 120);
    end if;
  end loop;
end;
$$;
