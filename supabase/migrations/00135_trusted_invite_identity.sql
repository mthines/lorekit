-- Share the invitee check between direct reads, details, accept and decline.
-- GitHub's login comes from the caller's linked OAuth identity, never from
-- editable account profile metadata. The manager policy remains independent.
create or replace function public.lorekit_invite_addressed_to_caller(p_invite public.org_invites)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select (select auth.uid()) is not null and (
    coalesce(p_invite.invitee_email = lower((select auth.jwt()) ->> 'email'), false)
    or exists (
      select 1
      from auth.identities i
      where i.user_id = (select auth.uid())
        and i.provider = 'github'
        and p_invite.invitee_handle = lower(i.identity_data ->> 'user_name')
    )
  );
$$;

revoke execute on function public.lorekit_invite_addressed_to_caller(public.org_invites) from public, anon;
grant execute on function public.lorekit_invite_addressed_to_caller(public.org_invites) to authenticated;

alter policy "rls_org_invites_select_invitee" on public.org_invites
  to authenticated
  using (status = 'pending' and public.lorekit_invite_addressed_to_caller(org_invites));
