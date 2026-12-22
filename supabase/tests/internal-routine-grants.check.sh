#!/usr/bin/env bash
# Uses a fresh PostgreSQL cluster with pgvector and no network listener.
set -euo pipefail
cd "$(dirname "$0")/../.."
pgbin=${PGBIN:-$(pg_config --bindir)}
scratch=$(mktemp -d "${TMPDIR:-/tmp}/lorekit-00136.XXXXXX")
trap '"$pgbin/pg_ctl" -D "$scratch/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$scratch"' EXIT
"$pgbin/initdb" -D "$scratch/data" -U postgres -A trust >/dev/null
"$pgbin/pg_ctl" -D "$scratch/data" -o "-h '' -k $scratch" -l "$scratch/postgres.log" start >/dev/null
sql() {
  "$pgbin/psql" -X -h "$scratch" -p 5432 -U postgres -d postgres -q -v ON_ERROR_STOP=1 "$@"
}
sql -f supabase/tests/bare-postgres-bootstrap.sql
# Supabase also grants EXECUTE directly to the API roles, independently of PUBLIC.
sql -c 'alter default privileges in schema public grant execute on functions to anon, authenticated, service_role'
migration=supabase/migrations/00136_internal_routine_grants.sql
shopt -s nullglob
for file in supabase/migrations/[0-9]*.sql; do
  [[ "$file" < "$migration" ]] || break
  sql -1 -f "$file" >/dev/null
done

test_sql=supabase/tests/internal-routine-grants.sql
if [[ ${1:-} == rollback ]]; then
  : "${ROLLBACK_PLAN:?Atelier must provide the rollback plan}"
  # Dump the entire fixture, including ACLs, before and after the rollback.
  dump() {
    "$pgbin/pg_dump" -h "$scratch" -p 5432 -U postgres -d postgres --restrict-key=lorekit00136
  }
  dump > "$scratch/before.sql"
  sql -1 -f "$migration"
  sql -1 -f "$test_sql"
  sql -1 -f "$ROLLBACK_PLAN"
  dump > "$scratch/rolled-back.sql"
  # Restored grants can appear in a different order in pg_dump output.
  diff -u <(sed '/^GRANT /d' "$scratch/before.sql") <(sed '/^GRANT /d' "$scratch/rolled-back.sql")
  diff -u <(grep '^GRANT ' "$scratch/before.sql" | LC_ALL=C sort) \
    <(grep '^GRANT ' "$scratch/rolled-back.sql" | LC_ALL=C sort)
  sql -1 -f "$migration"
  sql -1 -f "$test_sql"
else
  # Before 00136 exists, run the same assertions against the base privileges.
  if [[ -f "$migration" ]]; then sql -1 -f "$migration"; fi
  sql -1 -f "$test_sql"
fi
