#!/usr/bin/env node
// Run ONE numbered section of supabase/tests/migrations.test.sql on a throwaway
// PostgreSQL 16, with no Docker and no system Postgres.
//
//   node supabase/tests/run-migrations-section.mjs 133
//
// It boots `embedded-postgres` (real PG16 binaries from npm, installed once into
// $TMPDIR/lorekit-pg-harness), applies bare-postgres-bootstrap.sql and every
// migration that applies without pgvector (00060 is skipped), then runs the
// section inside a transaction that rolls back. Exit 0 means every ASSERT held.
// `rollback` instead of a number is atelier's rollback witness for 00137: it
// applies $ROLLBACK_PLAN over the migration and expects the old `plans` rows.
// With DATABASE_URL set it skips the boot and runs the section against that
// already-migrated database instead. `rollback` commits SQL, so it refuses that.
//
// A stand-in, not Supabase (see bare-postgres-bootstrap.sql): CI's Integration
// smoke runs the whole file and stays authoritative.
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const rollback = process.argv[2] === 'rollback';
const section = rollback ? '137' : process.argv[2];
const witnessed = 'supabase/migrations/00137_raise_rate_limits.sql';
if (!/^\d+$/.test(section ?? '')) {
  console.error('usage: node supabase/tests/run-migrations-section.mjs <section number>');
  process.exit(2);
}
if (rollback && process.env.DATABASE_URL) {
  console.error('rollback mode commits SQL and only runs on the throwaway cluster; unset DATABASE_URL');
  process.exit(2);
}
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const stripMeta = (sql) => sql.split('\n').filter((l) => !l.startsWith('\\')).join('\n');

function sectionSql() {
  const test = fs.readFileSync(path.join(repo, 'supabase/tests/migrations.test.sql'), 'utf8');
  const head = new RegExp(`^-- ── ${section}\\. .*$`, 'm').exec(test);
  if (!head) throw new Error(`section ${section} not found in migrations.test.sql`);
  const rest = test.slice(head.index);
  const next = /^-- ── \d+\. /m.exec(rest.slice(head[0].length));
  const end = next ? head[0].length + next.index : rest.search(/^rollback;/m);
  return `begin;\n${stripMeta(rest.slice(0, end))}\nrollback;`;
}

async function loadDeps() {
  const home = path.join(os.tmpdir(), 'lorekit-pg-harness');
  if (!fs.existsSync(path.join(home, 'node_modules/embedded-postgres'))) {
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, 'package.json'), '{"name":"lorekit-pg-harness","private":true}');
    execFileSync('npm', ['install', '--silent', '--no-audit', '--no-fund', '--prefix', home, 'embedded-postgres@16.16.0-beta.19', 'pg@8'], { stdio: 'inherit' });
  }
  const pg = createRequire(path.join(home, 'package.json'))('pg');
  const EmbeddedPostgres = (await import(pathToFileURL(path.join(home, 'node_modules/embedded-postgres/dist/index.js')))).default;
  return { pg, EmbeddedPostgres };
}

async function checkRollback(client) {
  const changed = execFileSync('git', ['diff', '--name-only', `origin/main...${process.env.ROLLBACK_HEAD}`, '--', 'supabase/migrations'], { cwd: repo, encoding: 'utf8' }).trim();
  if (changed !== witnessed) throw new Error(`this rollback witness only supports ${witnessed}; configure one for: ${changed}`);
  const apply = (file) => client.query(`begin;\n${stripMeta(fs.readFileSync(path.resolve(repo, file), 'utf8'))}\ncommit;`);
  const plans = async () => JSON.stringify((await client.query("select to_jsonb(p) - 'updated_at' as row from plans p order by name")).rows);
  const before = await plans();
  await apply(witnessed);
  if ((await plans()) === before) throw new Error('the migration changed no plan row');
  await apply(process.env.ROLLBACK_PLAN);
  if ((await plans()) !== before) throw new Error(`the rollback did not restore the plan rows: ${await plans()}`);
  await apply(witnessed);
}

async function run(client) {
  if (rollback) await checkRollback(client);
  await client.query(sectionSql());
  console.log(`section ${section}: all assertions passed`);
}

let code = 1;
try {
  const { pg, EmbeddedPostgres } = await loadDeps();
  if (process.env.DATABASE_URL) {
    const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await c.connect();
    await run(c);
    await c.end();
    code = 0;
  } else {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lk-pg-'));
    const port = 54000 + Math.floor(Math.random() * 900);
    const server = new EmbeddedPostgres({ databaseDir: path.join(dir, 'data'), user: 'postgres', password: 'pw', port, persistent: false, onLog: () => undefined, onError: () => undefined });
    try {
      await server.initialise();
      await server.start();
      await server.createDatabase('lk');
      const c = new pg.Client({ host: '127.0.0.1', port, user: 'postgres', password: 'pw', database: 'lk' });
      await c.connect();
      await c.query(fs.readFileSync(path.join(repo, 'supabase/tests/bare-postgres-bootstrap.sql'), 'utf8'));
      for (const f of fs.readdirSync(path.join(repo, 'supabase/migrations')).filter((x) => x.endsWith('.sql')).sort()) {
        if (rollback && f >= path.basename(witnessed)) break;
        try { await c.query(stripMeta(fs.readFileSync(path.join(repo, 'supabase/migrations', f), 'utf8'))); }
        catch (e) { console.log(`skipped ${f}: ${String(e.message).split('\n')[0]}`); }
      }
      await run(c);
      await c.end();
      code = 0;
    } finally {
      await server.stop().catch(() => undefined);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
} catch (e) {
  console.error('FAIL:', e.message);
  if (e.where) console.error(e.where);
}
process.exit(code);
