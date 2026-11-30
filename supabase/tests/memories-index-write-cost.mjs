#!/usr/bin/env node
// Write cost of `memories` read-counter updates, and the index that dominated it (00129).
//
// `lorekit_record_memory_reads` updates every row a list returns. The rows are
// wide (~1.5 KB) and a bulk read touches whole pages, so most of those updates
// are not HOT and write a new entry into every index. `memories_value_trgm_idx`
// (GIN trigrams of the whole `value`) was the most expensive entry by far and was
// never scanned. This script keeps that from coming back.
//
//   node supabase/tests/memories-index-write-cost.mjs --static
//       No database. Replays the create/drop statements for the index across
//       supabase/migrations in order and fails when the chain still leaves it.
//
//   DATABASE_URL=postgres://...@127.0.0.1/... node supabase/tests/memories-index-write-cost.mjs
//       Builds a scratch `memories`-shaped table twice: a reference WITH the
//       value trigram index, and the state this checkout's migrations leave
//       (the index only if the chain still creates it). Runs 20 bulk counter
//       updates of 200 rows on each and compares WAL per call. Fails unless the
//       checkout's state writes at most MAX_RATIO of the reference's WAL. A ratio,
//       so it does not depend on the machine; still a benchmark for a local
//       scratch Postgres, not a CI gate (WAL varies run to run).
//       Needs the `pg` package (PG_REQUIRE_FROM may point at a file or
//       directory to resolve it from); refuses a non-local host.
//
// No DATABASE_URL and no --static: exit 2 (not run).

import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { randomInt } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const INDEX = 'memories_value_trgm_idx';
const MAX_RATIO = 0.65; // measured without/with: 0.30-0.50 over four runs; with the index in both arms it is ~1.0
const migrations = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');
const files = readdirSync(migrations)
  .filter((f) => /^\d+_.*\.sql$/.test(f))
  .sort();

// Replay create/drop of the index in migration order; the last statement wins.
function chainLeavesIndex() {
  let exists = false;
  let last = null;
  for (const f of files) {
    const sql = readFileSync(join(migrations, f), 'utf8')
      .split('\n')
      .filter((l) => !l.trim().startsWith('--'))
      .join('\n');
    const events = [];
    for (const m of sql.matchAll(new RegExp(`create\\s+index\\s+(?:if\\s+not\\s+exists\\s+)?${INDEX}\\b`, 'gi'))) events.push([m.index, true]);
    for (const m of sql.matchAll(new RegExp(`drop\\s+index\\s+(?:if\\s+exists\\s+)?(?:public\\.)?${INDEX}\\b`, 'gi'))) events.push([m.index, false]);
    events.sort((a, b) => a[0] - b[0]);
    for (const [, create] of events) {
      exists = create;
      last = f;
    }
  }
  return { exists, last };
}

const { exists: hasIndex, last } = chainLeavesIndex();

if (process.argv.includes('--static')) {
  console.log(`${INDEX}: ${hasIndex ? 'created' : 'absent'} after the migration chain (last statement in ${last})`);
  if (hasIndex) {
    console.log(`FAIL: the migration chain still leaves ${INDEX}; every non-HOT counter update writes ~1,400 trigram keys into it`);
    process.exit(1);
  }
  process.exit(0);
}

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('memories-index-write-cost: DATABASE_URL not set and no --static, not run');
  process.exit(2);
}
if (!/^postgres(ql)?:\/\/[^/]*@?(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\//.test(url)) {
  console.error('memories-index-write-cost: refusing a non-local DATABASE_URL (scratch databases only)');
  process.exit(2);
}
const require = createRequire(process.env.PG_REQUIRE_FROM || import.meta.url);
const { Client } = require('pg');
const c = new Client({ connectionString: url });
await c.connect();

const syl = ['ra', 'te', 'lo', 'mi', 'sup', 'a', 'base', 'cli', 'lock', 'dex', 'try', 'out', 'tel', 'span', 'ag', 'ent', 'vi', 'ew', 'mer', 'ge', 'sch', 'ma', 'hook', 'sco', 'pe', 'mem', 'ory', 'trace', 'err', 'or'];
const word = () => Array.from({ length: 1 + randomInt(3) }, () => syl[randomInt(syl.length)]).join('') + (randomInt(10) < 3 ? randomInt(999) : '');
const text = () => Array.from({ length: 200 }, word).join(' ');
let failed = false;

async function measure(withIndex) {
  await c.query(`drop schema if exists mic cascade; create schema mic; set search_path = mic, public;
    create table memories (id uuid primary key default gen_random_uuid(), user_id uuid not null, scope text not null, key text not null,
      value text not null, tags text[] default '{}', archived_at timestamptz, created_at timestamptz default now(), updated_at timestamptz default now(),
      read_count int not null default 0, last_read_at timestamptz, fts tsvector generated always as (to_tsvector('english', value)) stored) with (fillfactor = 85);
    create index on memories (user_id, created_at desc, id desc);
    create index on memories (user_id, updated_at desc, id desc) where archived_at is null;
    create index on memories (scope, updated_at desc) where archived_at is null;
    create index on memories (scope, key);
    create index on memories (key);
    create index on memories using gin (tags);
    create index on memories using gin (fts);
    create index memories_key_trgm_idx on memories using gin (key gin_trgm_ops);`);
  for (let b = 0; b < 10; b++) {
    const args = [];
    const vals = [];
    for (let i = 0; i < 500; i++) {
      const n = b * 500 + i;
      args.push('00000000-0000-0000-0000-000000000001', `s${n % 7}`, `key-${n}`, text());
      vals.push(`($${args.length - 3}, $${args.length - 2}, $${args.length - 1}, $${args.length})`);
    }
    await c.query(`insert into mic.memories (user_id, scope, key, value) values ${vals.join(',')}`, args);
  }
  if (withIndex) await c.query(`create index ${INDEX} on mic.memories using gin (value gin_trgm_ops)`);
  await c.query('vacuum analyze mic.memories');
  const ids = (await c.query('select id from mic.memories order by key')).rows.map((r) => r.id);
  await c.query('vacuum mic.memories');
  await c.query('checkpoint').catch(() => undefined); // superuser only; the comparison is still fair without it
  const lsn = (await c.query('select pg_current_wal_lsn() l')).rows[0].l;
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < 20; i++) {
    const from = (i * 173) % 4700;
    await c.query('update mic.memories set read_count = read_count + 1, last_read_at = now() where id = any($1::uuid[])', [ids.slice(from, from + 200)]);
  }
  const ms = Number(process.hrtime.bigint() - t0) / 1e6 / 20;
  const walKb = Number((await c.query('select pg_wal_lsn_diff(pg_current_wal_lsn(), $1) d', [lsn])).rows[0].d) / 20 / 1024;
  return { ms, walKb };
}

try {
  await c.query('create extension if not exists pg_trgm');
  const ref = await measure(true);
  const cur = await measure(hasIndex);
  const ratio = cur.walKb / ref.walKb;
  console.log(`reference (index present): ${ref.ms.toFixed(1)} ms/call, WAL ${ref.walKb.toFixed(0)} KB/call`);
  console.log(`this checkout (index ${hasIndex ? 'present' : 'absent'}): ${cur.ms.toFixed(1)} ms/call, WAL ${cur.walKb.toFixed(0)} KB/call, ratio ${ratio.toFixed(2)} (limit ${MAX_RATIO})`);
  if (ratio > MAX_RATIO) {
    console.log(`FAIL: a 200-row counter update writes ${(ratio * 100).toFixed(0)}% of the with-index WAL, above ${MAX_RATIO * 100}%`);
    failed = true;
  }
} finally {
  await c.query('drop schema if exists mic cascade');
  await c.end();
}
process.exit(failed ? 1 : 0);
