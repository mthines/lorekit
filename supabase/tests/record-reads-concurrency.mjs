#!/usr/bin/env node
// Concurrency regression for lorekit_record_memory_reads (00104 -> 00127).
//
// A single transaction cannot race itself, so migrations.test.sql cannot catch
// the lock-order deadlock this guards. This script installs the NEWEST
// definition of the function found in supabase/migrations into a scratch schema
// of any Postgres (DATABASE_URL), then runs concurrent bulk reads over the same
// hot rows, each ranked in a different order, the way concurrent lists are.
//
//   DATABASE_URL=postgres://... node supabase/tests/record-reads-concurrency.mjs [--dup]
//
// Fails (exit 1) on any statement timeout or error, any deadlock, or any lost
// counter increment. Needs the `pg` package: PG_REQUIRE_FROM may point at a
// file or directory to resolve it from. No DATABASE_URL: exit 2 (not run).
//
// --dup  one call whose id array repeats an id: each distinct id must move
//        read_count once and write one memory_read_daily row.

import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('record-reads-concurrency: DATABASE_URL not set, not run');
  process.exit(2);
}
const require = createRequire(process.env.PG_REQUIRE_FROM || import.meta.url);
const { Client } = require('pg');

const CLIENTS = 12;
const CALLS = 8;
const ROWS = 100;
const HOT = 150;
const TIMEOUT_MS = 4000;
const SCHEMA = 'rrc_test';
const migrations = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');

// The newest migration that (re)defines the function wins, as it does in a database.
function newestDefinition() {
  const files = readdirSync(migrations)
    .filter((f) => /^\d+_.*\.sql$/.test(f))
    .sort();
  let found = null;
  for (const f of files) {
    const m = readFileSync(join(migrations, f), 'utf8').match(
      /create or replace function lorekit_record_memory_reads\([\s\S]*?\n\$\$;/,
    );
    if (m) found = { file: f, sql: m[0] };
  }
  if (!found) throw new Error('no lorekit_record_memory_reads definition in supabase/migrations');
  return found;
}

const connect = async () => {
  const c = new Client({ connectionString: url });
  await c.connect();
  return c;
};

const def = newestDefinition();
const admin = await connect();
await admin.query(`drop schema if exists ${SCHEMA} cascade; create schema ${SCHEMA};`);
await admin.query(`set search_path = ${SCHEMA};
  create table memories (id uuid primary key default gen_random_uuid(), read_count integer not null default 0,
    opened_count integer not null default 0, last_read_at timestamptz, last_opened_at timestamptz);
  create table memory_read_daily (memory_id uuid not null references memories(id) on delete cascade, day date not null,
    read_kind text not null, count integer not null default 0, primary key (memory_id, day, read_kind));
  insert into memories select gen_random_uuid() from generate_series(1, ${HOT});`);
await admin.query(
  def.sql
    .replace(/set search_path = public/, `set search_path = ${SCHEMA}`)
    .replace(/\blorekit_record_memory_reads\(/, `${SCHEMA}.lorekit_record_memory_reads(`),
);

const ids = (await admin.query(`select id from ${SCHEMA}.memories`)).rows.map((r) => r.id);
const shuffled = () => [...ids].sort(() => Math.random() - 0.5);
const fail = (msg) => {
  console.log(`FAIL (${def.file}): ${msg}`);
  process.exitCode = 1;
};

try {
  if (process.argv.includes('--dup')) {
    const [a, b] = ids;
    await admin.query(`select ${SCHEMA}.lorekit_record_memory_reads($1::uuid[], 'bulk', null)`, [[b, a, b]]);
    const rc = (await admin.query(`select read_count from ${SCHEMA}.memories where id = any($1)`, [[a, b]])).rows.map(
      (r) => r.read_count,
    );
    const daily = (await admin.query(`select count from ${SCHEMA}.memory_read_daily`)).rows.map((r) => r.count);
    console.log(`${def.file}: read_count=${JSON.stringify(rc)} daily_rows=${JSON.stringify(daily)}`);
    if (rc.join() !== '1,1') fail(`a repeated id must move read_count once per distinct id, got ${rc}`);
    if (daily.length !== 2 || daily.some((n) => n !== 1))
      fail(`the daily rollup must hold one row per distinct id, got ${JSON.stringify(daily)}`);
  } else {
    const deadlocks = async () =>
      Number(
        (await admin.query(`select deadlocks from pg_stat_database where datname = current_database()`)).rows[0]
          .deadlocks,
      );
    const before = await deadlocks();
    let errors = 0;
    let timeouts = 0;
    const lat = [];
    await Promise.all(
      Array.from({ length: CLIENTS }, async () => {
        const c = await connect();
        await c.query(`set statement_timeout = ${TIMEOUT_MS}`);
        for (let i = 0; i < CALLS; i++) {
          const t = Date.now();
          try {
            await c.query(`select ${SCHEMA}.lorekit_record_memory_reads($1::uuid[], 'bulk', null)`, [
              shuffled().slice(0, ROWS),
            ]);
          } catch (e) {
            errors++;
            if (e.code === '57014') timeouts++;
          }
          lat.push(Date.now() - t);
        }
        await c.end();
      }),
    );
    const dl = (await deadlocks()) - before;
    lat.sort((x, y) => x - y);
    const counted = Number(
      (await admin.query(`select coalesce(sum(read_count), 0) s from ${SCHEMA}.memories`)).rows[0].s,
    );
    const expected = CLIENTS * CALLS * ROWS;
    console.log(
      `${def.file}: ${CLIENTS} clients x ${CALLS} calls x ${ROWS} ids: p50=${lat[Math.floor(lat.length / 2)]}ms ` +
        `max=${lat[lat.length - 1]}ms errors=${errors} timeouts=${timeouts} deadlocks=${dl} counted=${counted}/${expected}`,
    );
    if (errors || timeouts) fail(`${errors} calls failed (${timeouts} statement timeouts)`);
    if (dl) fail(`${dl} deadlocks`);
    if (counted !== expected) fail(`counted ${counted} of ${expected} reads`);
  }
} finally {
  await admin.query(`drop schema if exists ${SCHEMA} cascade`);
  await admin.end();
}
