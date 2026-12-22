#!/bin/bash
# Usage: retention-00132.check.sh <backlog|purge|schedule|usage|full|docs|paths>
# Runs against a scratch Postgres with migrations up to 00131 applied and pg_cron enabled
# (see supabase/tests/bare-postgres-bootstrap.sql). Connection: PGHOST/PGPORT/PGUSER/PGDATABASE
# (defaults 127.0.0.1:55432 postgres/lk). Each case applies 00132 inside a transaction that rolls back.
set -e
R=$(cd "$(dirname "$0")/../.." && pwd)
export PGHOST=${PGHOST:-127.0.0.1} PGPORT=${PGPORT:-55432} PGUSER=${PGUSER:-postgres} PGDATABASE=${PGDATABASE:-lk}
M=$(ls $R/supabase/migrations/*memory_read_daily_retention*.sql 2>/dev/null | head -1)
[ -n "$M" ] || { echo "no memory_read_daily retention migration"; exit 1; }
if [ "$1" = full ]; then
  # apply 00132 for real, then run the whole migration test file (it carries section 132)
  grep -q "132 AC-" "$R/supabase/tests/migrations.test.sql" || { echo "migrations.test.sql has no section 132"; exit 1; }
  psql -v ON_ERROR_STOP=1 -q -f "$M" >/dev/null
  psql -v ON_ERROR_STOP=1 -q -f "$R/supabase/tests/migrations.test.sql" 2>&1 | tail -3 | grep -q "all assertions passed"
  echo "check full ok"; exit 0
fi
if [ "$1" = docs ]; then
  cd "$R"
  grep -q "memory_read_daily" docs/limits.md && grep -q "35 days" docs/limits.md || { echo "limits.md lacks the retention table"; exit 1; }
  grep -qi "audit_log" docs/limits.md || { echo "limits.md silent on audit_log"; exit 1; }
  ! grep -rn "purged weekly" docs/architecture.md docs/otel.md || { echo "stale weekly claim"; exit 1; }
  grep -q "35 days" packages/schemas/src/llms/template.md && grep -q "35 days" packages/web/public/llms.txt || { echo "llms not updated"; exit 1; }
  echo "check docs ok"; exit 0
fi
if [ "$1" = paths ]; then
  # every repo path the change adds to a doc must exist (new stale references only; main already has older ones)
  cd "$R"; bad=0
  for p in $(git diff origin/main -U0 -- docs packages/schemas/src/llms/template.md packages/web/src/content/docs | grep '^+' | grep -v '^+++' | grep -oE '(supabase|packages|docs|scripts)/[A-Za-z0-9_./-]+\.(sql|ts|tsx|md|mdx|mjs|sh)' | sort -u); do
    [ -e "$p" ] || { echo "missing: $p"; bad=1; }
  done
  [ $bad = 0 ] && echo "check paths ok"; exit $bad
fi
SQLF=$(mktemp /tmp/ret-check-XXXX.sql)
{
cat <<'SQL'
\set ON_ERROR_STOP on
begin;
insert into auth.users (instance_id, id, aud, role, email, created_at, updated_at)
values ('00000000-0000-0000-0000-000000000000','00000000-0000-0000-0000-0000000000e1','authenticated','authenticated','ret-check@test.local',now(),now());
insert into memories (user_id, scope, key, value)
select '00000000-0000-0000-0000-0000000000e1','global','ret-'||g,'v' from generate_series(1,200) g;
insert into memory_read_daily (memory_id, day, read_kind, count)
select m.id, current_date - d, 'targeted', 1 from memories m, generate_series(0,364) d
 where m.key like 'ret-%' and m.user_id='00000000-0000-0000-0000-0000000000e1';
create temp table _before as select pg_total_relation_size('memory_read_daily') sz,
  (select count(*) from memory_read_daily) n;
SQL
if [ "$1" = backlog ] || [ "$1" = purge ] || [ "$1" = schedule ] || [ "$1" = usage ]; then echo "\\i $M"; fi
case "$1" in
backlog) cat <<'SQL'
do $$ declare v_n bigint; v_min date; v_sz bigint; v_b bigint;
begin
  select count(*) into v_n from memory_read_daily where day < current_date - 35;
  assert v_n = 0, format('backlog: %s rows older than 35 days survived the migration', v_n);
  select min(day) into v_min from memory_read_daily;
  assert v_min = current_date - 35, format('backlog: oldest kept day must be today-35, got %s', v_min);
  select count(*) into v_n from memory_read_daily where day >= current_date - 31;
  assert v_n = 200*32, format('backlog: every row the 30-day cost window can read must survive, got %s', v_n);
  select sz into v_b from _before;
  assert pg_total_relation_size('memory_read_daily') < v_b * 0.7, format('backlog: the table must be rewritten smaller (CLUSTER), not just emptied: %s -> %s', v_b, pg_total_relation_size('memory_read_daily'));
end $$;
SQL
;;
purge) cat <<'SQL'
do $$ declare v_m uuid; v_r int;
begin
  select id into v_m from memories where key='ret-1' and user_id='00000000-0000-0000-0000-0000000000e1';
  insert into memory_read_daily values (v_m, current_date-40, 'bulk', 3), (v_m, current_date-35, 'bulk', 1);
  v_r := lorekit_purge_old_memory_read_daily();
  assert v_r = 1, format('purge: must delete exactly the day older than 35 days and return 1, got %s', v_r);
  assert exists (select 1 from memory_read_daily where memory_id=v_m and day=current_date-35 and read_kind='bulk'), 'purge: day today-35 must be kept';
  assert lorekit_purge_old_memory_read_daily() = 0, 'purge: a second run deletes nothing';
  assert not has_function_privilege('anon','lorekit_purge_old_memory_read_daily(interval)','execute'), 'anon must not purge';
  assert not has_function_privilege('authenticated','lorekit_purge_old_memory_read_daily(interval)','execute'), 'authenticated must not purge';
  assert has_function_privilege('service_role','lorekit_purge_old_memory_read_daily(interval)','execute'), 'service_role must purge';
  assert lorekit_purge_old_memory_read_daily(interval '10 days') > 0, 'purge: the interval argument is honoured';
end $$;
SQL
;;
schedule) cat <<'SQL'
do $$ begin
  assert (select count(*) from cron.job) = 3, 'schedule: three jobs expected';
  assert (select schedule from cron.job where jobname='lorekit-purge-old-memory-read-daily') is not null, 'schedule: memory_read_daily job missing';
  assert (select command from cron.job where jobname='lorekit-purge-old-memory-read-daily') like '%lorekit_purge_old_memory_read_daily()%', 'schedule: job must call the purge';
  assert (select schedule from cron.job where jobname='lorekit-purge-old-usage-events') = '0 2 * * *', 'schedule: usage_events job unchanged';
  assert (select schedule from cron.job where jobname='lorekit-purge-rate-limit-counters') = '*/15 * * * *', 'schedule: rate-limit job unchanged';
  perform lorekit_schedule_maintenance();
  assert (select count(*) from cron.job) = 3, 'schedule: re-running must not duplicate jobs';
end $$;
SQL
;;
usage) cat <<'SQL'
do $$ declare v_r int;
begin
  insert into usage_events (user_id, tool_name, auth_type, outcome, created_at) values
   ('00000000-0000-0000-0000-0000000000e1','memory.read','jwt','ok', now() - interval '91 days'),
   ('00000000-0000-0000-0000-0000000000e1','memory.read','jwt','ok', now() - interval '89 days');
  v_r := lorekit_purge_old_usage_events();
  assert v_r = 1, format('usage_events keeps 90 days (a 90-day preset plus its comparison half is the longest reader window), purged %s', v_r);
end $$;
SQL
;;
esac
echo "rollback;"
} > $SQLF
psql -q -f $SQLF >/tmp/ret-check.out 2>&1 || { tail -5 /tmp/ret-check.out; rm -f $SQLF; exit 1; }
rm -f $SQLF; echo "check $1 ok"
