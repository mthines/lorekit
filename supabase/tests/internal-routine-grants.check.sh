#!/usr/bin/env bash
# Uses a fresh PostgreSQL cluster with pgvector and pg_cron and no network listener.
set -euo pipefail
cd "$(dirname "$0")/../.."
migration=supabase/migrations/00136_internal_routine_grants.sql
if [[ ${1:-} == rollback ]]; then
  : "${ROLLBACK_PLAN:?Atelier must provide the rollback plan}"
  : "${ROLLBACK_HEAD:?Atelier must provide the tested revision}"
  if [[ -n ${ROLLBACK_PR:-} ]]; then
    base=$(gh pr view "$ROLLBACK_PR" --json baseRefOid --jq .baseRefOid)
  else
    base=origin/main
  fi
  changed=$(git diff --name-only "$base...$ROLLBACK_HEAD" -- ':(glob)supabase/migrations/*.sql')
  if [[ "$changed" != "$migration" ]]; then
    echo 'This rollback witness only supports 00136; configure a witness for the migrations in this PR.' >&2
    exit 1
  fi
fi
pgbin=${PGBIN:-$(pg_config --bindir)}
scratch=$(mktemp -d "${TMPDIR:-/tmp}/lorekit-00136.XXXXXX")
trap '"$pgbin/pg_ctl" -D "$scratch/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$scratch"' EXIT
"$pgbin/initdb" -D "$scratch/data" -U postgres -A trust >/dev/null
"$pgbin/pg_ctl" -D "$scratch/data" -o "-h '' -k $scratch -c shared_preload_libraries=pg_cron -c cron.launch_active_jobs=off" -l "$scratch/postgres.log" start >/dev/null
sql() {
  "$pgbin/psql" -X -h "$scratch" -p 5432 -U postgres -d postgres -q -v ON_ERROR_STOP=1 "$@"
}
sql -f supabase/tests/bare-postgres-bootstrap.sql
sql -c 'create extension pg_cron'
# Supabase also grants EXECUTE directly to the API roles, independently of PUBLIC.
sql -c 'alter default privileges in schema public grant execute on functions to anon, authenticated, service_role'
shopt -s nullglob
for file in supabase/migrations/[0-9]*.sql; do
  [[ "$file" < "$migration" ]] || break
  sql -1 -f "$file" >/dev/null
done

check_grants() {
  sql -1 -v check_scheduled_role=true -f supabase/tests/internal-routine-grants.sql
}
if [[ ${1:-} == rollback ]]; then
  # Dump the entire fixture, including ACLs, before and after the rollback.
  dump() {
    "$pgbin/pg_dump" -h "$scratch" -p 5432 -U postgres -d postgres --restrict-key=lorekit00136
  }
  dump > "$scratch/before.sql"
  sql -1 -f "$migration"
  check_grants
  sql -1 -f "$ROLLBACK_PLAN"
  dump > "$scratch/rolled-back.sql"
  # Restored grants can appear in a different order in pg_dump output.
  diff -u <(sed '/^GRANT /d' "$scratch/before.sql") <(sed '/^GRANT /d' "$scratch/rolled-back.sql")
  diff -u <(grep '^GRANT ' "$scratch/before.sql" | LC_ALL=C sort) \
    <(grep '^GRANT ' "$scratch/rolled-back.sql" | LC_ALL=C sort)
  sql -1 -f "$migration"
  check_grants
else
  # Before 00136 exists, run the same assertions against the base privileges.
  if [[ -f "$migration" ]]; then sql -1 -f "$migration"; fi
  check_grants
fi
