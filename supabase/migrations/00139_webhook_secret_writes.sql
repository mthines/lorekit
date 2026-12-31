-- Webhook secrets are written only by the operator and the service role.
--
-- The receiver trusts an active row for whatever repo it names, so a row is a
-- claim to that repo and nothing here can check it. No client creates these
-- rows any more (the dashboard surface was removed; the GitHub App needs none),
-- so signed-in users keep read access only. Existing rows are unchanged.

drop policy if exists "rls_webhook_secrets_insert" on webhook_secrets;
drop policy if exists "rls_webhook_secrets_update" on webhook_secrets;
