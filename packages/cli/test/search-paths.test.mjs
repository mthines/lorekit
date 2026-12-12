// `memory.search` with `paths` / `per_glob_limit` through `lorekit mcp`: the
// local store ranks the lessons whose `@<glob>` key suffix covers a changed
// path, the remote store asks the server to, and both refuse what the hosted
// tool refuses.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { searchWithPaths, MEMORY_TOOL_DEFS } from '../src/commands/mcp-server.mjs';
import { createLocalStore } from '../src/store/local.mjs';
import { createRemoteStore } from '../src/store/remote.mjs';
import { withRemote } from './helpers.mjs';

const BIN = fileURLToPath(new URL('../bin/lorekit.mjs', import.meta.url));
const SCOPE = 'repo::acme/x';
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lk-paths-'));

async function seed(store, keys) {
  for (const key of keys) await store.write({ scope: SCOPE, key, value: `lesson for ${key}` });
}

const keysOf = (res) => res.entries.map((e) => e.key);

test('local: only covered lessons, most specific first, per-glob and total caps applied', async () => {
  const store = createLocalStore(tmpDir());
  await seed(store, [
    'r::unscoped',
    'r::other@packages/shipping/**',
    'r::broad@packages/**',
    'r::deep@packages/billing/src/**',
    'r::mid-1@packages/billing/**',
    'r::mid-2@packages/billing/**',
    'r::mid-3@packages/billing/**',
  ]);
  // seen_count breaks the tie inside one glob: a second write is a second sighting.
  await store.write({ scope: SCOPE, key: 'r::mid-3@packages/billing/**', value: 'again' });

  const paths = ['packages/billing/src/a.ts', 'packages/billing/src/b.ts'];
  const all = await searchWithPaths(store, { scopes: [SCOPE], paths, per_glob_limit: 10 });
  assert.equal(all.entries.length, 5);
  assert.equal(keysOf(all)[0], 'r::deep@packages/billing/src/**');
  assert.equal(keysOf(all)[1], 'r::mid-3@packages/billing/**');
  assert.equal(keysOf(all).at(-1), 'r::broad@packages/**');
  assert.equal(keysOf(all).includes('r::unscoped'), false);
  assert.equal(keysOf(all).includes('r::other@packages/shipping/**'), false);

  const capped = await searchWithPaths(store, { scopes: [SCOPE], paths, per_glob_limit: 1, limit: 3 });
  assert.deepEqual(keysOf(capped), ['r::deep@packages/billing/src/**', 'r::mid-3@packages/billing/**', 'r::broad@packages/**']);

  const defaultCap = await searchWithPaths(store, { scopes: [SCOPE], paths });
  assert.equal(keysOf(defaultCap).filter((k) => k.includes('@packages/billing/**')).length, 2);
});

test('local: a path-scoped search defaults to 20 lessons and clamps limit to 100, as the hosted tool does', async () => {
  const store = createLocalStore(tmpDir());
  await seed(store, Array.from({ length: 120 }, (_, i) => `r::l${i}@lib/dir${i}/**`));
  const paths = Array.from({ length: 120 }, (_, i) => `lib/dir${i}/a.ts`);
  assert.equal((await searchWithPaths(store, { scopes: [SCOPE], paths })).entries.length, 20);
  assert.equal((await searchWithPaths(store, { scopes: [SCOPE], paths, limit: 500 })).entries.length, 100);
});

test('local: a search without paths still returns every match, ignoring limit as before', async () => {
  const store = createLocalStore(tmpDir());
  await seed(store, ['a::x@lib/**', 'b::x@lib/**', 'c::x@lib/**']);
  const res = await searchWithPaths(store, { q: 'lesson', scopes: [SCOPE], limit: 1 });
  assert.equal(res.entries.length, 3);
});

test('remote: paths and per_glob_limit reach the request body, and cursor is never sent with them', async () => {
  const remote = createRemoteStore({ endpoint: 'https://x.supabase.co/functions/v1/mcp', token: 'lk_rw_test' });
  const entry = { key: 'r::a@lib/**', value: 'v', scope: SCOPE, tags: [], seen_count: 2, updated_at: '2026-12-01T00:00:00.000Z' };
  const { result, calls } = await withRemote(
    () => searchWithPaths(remote, { scopes: [SCOPE], paths: ['lib/a.ts'], per_glob_limit: 3, limit: 5 }),
    { respond: () => ({ body: { entries: [entry], hasMore: false, nextCursor: null } }) },
  );
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/memories\/search$/);
  assert.deepEqual(calls[0].body, { scopes: [SCOPE], paths: ['lib/a.ts'], per_glob_limit: 3, limit: 5 });
  assert.deepEqual(keysOf(result), ['r::a@lib/**']);

  const plain = await withRemote(() => searchWithPaths(remote, { q: 'x', cursor: 'abc' }), {});
  assert.deepEqual(plain.calls[0].body, { q: 'x', cursor: 'abc' });
});

test('malformed path-scoped calls are refused before any store is read', async () => {
  const remote = createRemoteStore({ endpoint: 'https://x.supabase.co/functions/v1/mcp', token: 'lk_rw_test' });
  const { calls } = await withRemote(async () => {
    for (const args of [
      { paths: ['a'], cursor: 'x' },
      { paths: [] },
      { paths: ['ok', ''] },
      { paths: 'lib' },
      { paths: ['a'], per_glob_limit: 0 },
      { paths: ['a'], per_glob_limit: 1.5 },
      { q: 'x', per_glob_limit: 2 },
    ]) {
      assert.throws(() => searchWithPaths(remote, args), /paths|per_glob_limit|cursor/);
    }
  });
  assert.equal(calls.length, 0);
});

test('the advertised memory.search schema offers paths and no longer requires q', () => {
  const def = MEMORY_TOOL_DEFS.find((d) => d.name === 'memory.search');
  assert.equal(def.inputSchema.required, undefined);
  assert.equal(def.inputSchema.properties.paths.type, 'array');
  assert.equal(def.inputSchema.properties.per_glob_limit.default, 2);
});

test('over stdio, memory.search with paths and no q answers from the local store', async () => {
  const store = tmpDir();
  const home = tmpDir();
  const call = (id, name, args) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
  const out = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, 'mcp'], {
      env: { ...process.env, LOREKIT_MODE: 'local', LOREKIT_STORE: store, LOREKIT_HOME: home, NO_COLOR: '1' },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let buf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => (buf += d));
    child.on('error', reject);
    child.on('close', () => resolve(buf.split('\n').filter(Boolean).map((l) => JSON.parse(l))));
    const frames = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      call(2, 'memory.write', { scope: SCOPE, key: 'r::hit@lib/**', value: 'covered' }),
      call(3, 'memory.write', { scope: SCOPE, key: 'r::miss@docs/**', value: 'elsewhere' }),
      call(4, 'memory.search', { scopes: [SCOPE], paths: ['lib/a/b.ts'] }),
    ];
    child.stdin.end(frames.map((f) => JSON.stringify(f)).join('\n') + '\n');
  });
  const reply = out.find((m) => m.id === 4);
  const payload = JSON.parse(reply.result.content[0].text);
  assert.deepEqual(keysOf(payload), ['r::hit@lib/**']);
});
