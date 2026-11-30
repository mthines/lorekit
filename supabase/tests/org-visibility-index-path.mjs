#!/usr/bin/env node
// Index-path regression for the read RPCs' visibility predicate (00128).
//
// `m.user_id = v_actor or m.org_id in (select lorekit_member_org_ids(v_actor))`
// cannot use an index (an OR with a hashed SubPlan), so every call scanned the
// whole `memories` table. `m.org_id = any(array(select ...))` can. Plan choice
// depends on table statistics, so this does not compare timings: it installs
// the NEWEST definition of `lorekit_memory_scopes` (and its helpers) found in
// supabase/migrations into a scratch schema of a LOCAL Postgres, turns
// sequential scans off, calls it once for an org member, and counts the rows
// read from `memories` during that call (seq_tup_read + idx_tup_fetch from
// pg_stat_xact_user_tables). Old predicate: no index can serve the OR, so the
// planner reads every row (a sequential or full index scan). New predicate: it
// reads about the caller's visible rows.
// It also checks the function still returns exactly the rows a direct query
// with the same visibility returns (personal rows, member-org rows, no other
// org's rows).
//
//   DATABASE_URL=postgres://...@127.0.0.1/... node supabase/tests/org-visibility-index-path.mjs
//   node supabase/tests/org-visibility-index-path.mjs --static    # no database: source check only
//
// Scratch databases only: it creates the `ovp` schema and, when absent, stub
// `auth.role()` / `auth.uid()`. It refuses a non-local host. Needs the `pg`
// package (PG_REQUIRE_FROM may point at a file or directory to resolve it
// from). No DATABASE_URL: exit 2 (not run).

import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const READ_RPCS = [
  'lorekit_memory_scopes', 'lorekit_memory_tags', 'lorekit_memory_activity', 'lorekit_memory_facets',
  'lorekit_memory_list', 'lorekit_memory_pivot', 'lorekit_memory_read_ranking',
  'lorekit_memory_relevant_candidates', 'lorekit_memory_utility_census', 'lorekit_memory_utility_rows',
  'lorekit_memory_delivery_cost',
];

// --static: no database. The newest definition of each read RPC in supabase/migrations must not admit
// member orgs with the unindexable `org_id in (select lorekit_member_org_ids(...))`.
if (process.argv.includes('--static')) {
  const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');
  const all = readdirSync(dir).filter((f) => /^\d+_.*\.sql$/.test(f)).sort();
  const offenders = [];
  for (const name of READ_RPCS) {
    let last = null;
    for (const f of all) {
      const m = readFileSync(join(dir, f), 'utf8').match(new RegExp(`create or replace function\\s+${name}\\s*\\([\\s\\S]*?\\n\\$\\$;`, 'i'));
      if (m) last = { f, sql: m[0] };
    }
    if (!last) { offenders.push(`${name}: no definition found`); continue; }
    if (/org_id\s+in\s*\(\s*select\s+lorekit_member_org_ids/i.test(last.sql)) offenders.push(`${name} (${last.f})`);
  }
  console.log(`${READ_RPCS.length - offenders.length} of ${READ_RPCS.length} read RPCs resolve member orgs to an array`);
  if (offenders.length) { console.log(`FAIL: still on org_id in (select ...): ${offenders.join(', ')}`); process.exit(1); }
  process.exit(0);
}

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('org-visibility-index-path: DATABASE_URL not set, not run');
  process.exit(2);
}
if (!/^postgres(ql)?:\/\/[^/]*@?(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\//.test(url)) {
  console.error('org-visibility-index-path: refusing a non-local DATABASE_URL (scratch databases only)');
  process.exit(2);
}
const require = createRequire(process.env.PG_REQUIRE_FROM || import.meta.url);
const { Client } = require('pg');

const SCHEMA = 'ovp';
const migrations = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');
const files = readdirSync(migrations)
  .filter((f) => /^\d+_.*\.sql$/.test(f))
  .sort();

// The newest migration that (re)defines a function wins, as it does in a database.
function newest(name) {
  const re = new RegExp(`create or replace function\\s+${name}\\s*\\([\\s\\S]*?\\n\\$\\$;`, 'i');
  let found = null;
  for (const f of files) {
    const m = readFileSync(join(migrations, f), 'utf8').match(re);
    if (m) found = { file: f, sql: m[0] };
  }
  if (!found) throw new Error(`no definition of ${name} in supabase/migrations`);
  return found;
}
const local = (sql) => sql.replace(/set search_path = public(?:, extensions)?/gi, `set search_path = ${SCHEMA}`);

const c = new Client({ connectionString: url });
await c.connect();
const U = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const ACTOR = U(1);
let failed = false;
const fail = (msg) => {
  console.log(`FAIL: ${msg}`);
  failed = true;
};

try {
  await c.query(`drop schema if exists ${SCHEMA} cascade; create schema ${SCHEMA};`);
  await c.query(`create schema if not exists auth;`);
  const hasRole = (await c.query(`select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'auth' and p.proname = 'role'`)).rowCount;
  if (!hasRole) {
    await c.query(`create function auth.role() returns text language sql stable as
      $$ select coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role') $$;
      create function auth.uid() returns uuid language sql stable as
      $$ select nullif(coalesce(nullif(current_setting('request.jwt.claim.sub', true), ''), nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub'), '')::uuid $$;`);
  }
  await c.query(`set search_path = ${SCHEMA};
    create table orgs (id uuid primary key, deleted_at timestamptz);
    create table org_members (org_id uuid not null, user_id uuid not null, role text not null default 'member');
    create table memories (id uuid primary key default gen_random_uuid(), user_id uuid, org_id uuid, scope text not null,
      key text not null, value text not null default '', created_at timestamptz not null default now(),
      expires_at timestamptz, archived_at timestamptz);
    create index memories_user_idx on memories (user_id);
    create index memories_org_id_active_idx on memories (org_id) where archived_at is null;`);

  const defs = ['lorekit_member_org_ids', 'lorekit_api_token_scope_allowed', 'lorekit_api_token_org_allowed', 'lorekit_memory_scopes'].map(
    (n) => ({ name: n, ...newest(n) }),
  );
  for (const d of defs) await c.query(`set search_path = ${SCHEMA}, public; ${local(d.sql)}`);
  const scopesFile = defs.find((d) => d.name === 'lorekit_memory_scopes').file;

  // Seed: the actor is a member of org A (335 rows) and owns 40 personal rows; org B (6000 rows) and
  // other users' rows must stay invisible.
  await c.query(`set search_path = ${SCHEMA};
    insert into orgs values ('${U(101)}', null), ('${U(102)}', null);
    insert into org_members values ('${U(101)}', '${U(2)}', 'owner'), ('${U(101)}', '${ACTOR}', 'member'), ('${U(102)}', '${U(2)}', 'owner');
    insert into memories (user_id, org_id, scope, key) select '${U(2)}', '${U(101)}', 's' || (g % 7), 'a' || g from generate_series(1, 335) g;
    insert into memories (user_id, org_id, scope, key) select '${U(2)}', '${U(102)}', 's' || (g % 7), 'b' || g from generate_series(1, 6000) g;
    insert into memories (user_id, org_id, scope, key) select '${U(3)}', null, 's' || (g % 7), 'u' || g from generate_series(1, 4600) g;
    insert into memories (user_id, org_id, scope, key) select '${ACTOR}', null, 's' || (g % 5), 'p' || g from generate_series(1, 40) g;
    analyze memories;`);

  await c.query('begin');
  await c.query(`set local search_path = ${SCHEMA}, public`);
  await c.query(`select set_config('request.jwt.claims', '{"role":"service_role"}', true)`);
  await c.query('set local enable_seqscan = off');
  const read = async () => Number((await c.query(`select coalesce(sum(seq_tup_read + idx_tup_fetch), 0) s from pg_stat_xact_user_tables where relid = '${SCHEMA}.memories'::regclass`)).rows[0].s);
  const before = await read();
  const got = (await c.query(`select scope, count::int, last_activity from ${SCHEMA}.lorekit_memory_scopes('${ACTOR}'::uuid, null, 'all', null) order by scope`)).rows;
  const rowsRead = (await read()) - before;
  await c.query('rollback');

  const want = (await c.query(`select scope, count(*)::int from ${SCHEMA}.memories m
    where (m.user_id = '${ACTOR}' or m.org_id = '${U(101)}') and m.archived_at is null group by scope order by scope`)).rows;
  const norm = (rows) => JSON.stringify(rows.map((r) => [r.scope, Number(r.count)]));
  const total = Number((await c.query(`select count(*) n from ${SCHEMA}.memories`)).rows[0].n);
  console.log(`${scopesFile}: lorekit_memory_scopes read ${rowsRead} of ${total} memories rows for a caller who can see 375; scopes returned: ${got.length}`);
  if (norm(got) !== norm(want)) fail(`result differs from the direct visibility query: got ${norm(got)} want ${norm(want)}`);
  if (rowsRead > 1000) fail(`read ${rowsRead} of ${total} rows for a caller who can see 375: the visibility predicate has no index path`);
} finally {
  await c.query(`drop schema if exists ${SCHEMA} cascade`);
  await c.end();
}
process.exit(failed ? 1 : 0);
