/**
 * `memory.search` with `paths`: the lessons whose `@<glob>` key suffix covers a
 * changed path are narrowed IN THE DATABASE (a key regex) before the row limit
 * and ranked most specific first in TypeScript. `supabase start` is impossible
 * in this sandbox, so every test drives `toolSearch` with a recording fake `db`
 * that emulates just the two filters this change adds (the key regex and the
 * row limit) and logs every call it receives.
 *
 * Run with: deno test -A --no-check --node-modules-dir=none supabase/functions/mcp/tools.search-paths.test.ts
 */
import { assertEquals, assertRejects } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { ExportBatch, Span } from '../_shared/telemetry/otel.ts';
import { UserInputError } from '../_shared/scope/scope.ts';
import { toolSearch } from './tools.ts';

function newSpan(): Span {
  return new Span('lorekit.test', { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), sampled: true }, new ExportBatch(), 2);
}

type Row = { id: string; key: string; value: string; scope: string; tags: string[]; updated_at: string; version: number; seen_count: number };

function row(i: number, key: string, seen = 1): Row {
  // Higher i = newer, so `rows` are listed newest first the way the real query orders them.
  return { id: `id-${i}`, key, value: `value ${i}`, scope: 'repo::acme/x', tags: [], updated_at: new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString(), version: 1, seen_count: seen };
}

/** A fake `db`: `rows` answer every `memories` select; the key regex and the limit are applied the way Postgres would. */
function fakeDb(rows: Row[]) {
  const calls: unknown[][] = [];
  // deno-lint-ignore no-explicit-any
  const make = (): any => {
    let keyRegex: RegExp | null = null;
    let limit = Infinity;
    // deno-lint-ignore no-explicit-any
    const b: any = new Proxy({}, {
      get(_t, name: string) {
        if (name === 'then') {
          return (resolve: (v: unknown) => void, reject?: (e: unknown) => void) => {
            const sorted = [...rows].sort((a, z) => z.updated_at.localeCompare(a.updated_at));
            const kept = sorted.filter((r) => !keyRegex || keyRegex.test(r.key)).slice(0, limit);
            return Promise.resolve({ data: kept, error: null }).then(resolve, reject);
          };
        }
        return (...args: unknown[]) => {
          calls.push([name, ...args]);
          if (name === 'limit') limit = args[0] as number;
          if (name === 'or' && typeof args[0] === 'string') {
            const m = /^key\.match\."((?:[^"\\]|\\.)*)"$/.exec(args[0]);
            if (m) keyRegex = new RegExp(m[1].replace(/\\(["\\])/g, '$1'));
          }
          return b;
        };
      },
    });
    return b;
  };
  // deno-lint-ignore no-explicit-any
  const db: any = { from: () => make(), rpc: () => Promise.resolve({ data: [], error: null }) };
  return { db, calls };
}

const CHANGED = Array.from({ length: 40 }, (_, i) => `packages/pkg-${i}/src/file-${i}.ts`);
const NOISE = Array.from({ length: 300 }, (_, i) => row(1000 + i, `noise::sig-${i}@packages/other-${i}/**`, 50));
const TARGET = row(1, 'reviewer::contract-break@packages/pkg-17/**', 3);

Deno.test('AC-3: paths returns the covered lesson that 300 newer unrelated lessons would have pushed past the limit', async () => {
  const { db } = fakeDb([...NOISE, TARGET]);

  const withPaths = await toolSearch(db, { paths: CHANGED, limit: 5 }, null, newSpan());
  assertEquals((withPaths as { entries: { key: string }[] }).entries.map((e) => e.key), [TARGET.key]);
  assertEquals((withPaths as { hasMore: boolean }).hasMore, false);
  assertEquals((withPaths as { nextCursor: unknown }).nextCursor, null);

  // The same store read by recency alone never reaches it: that is the bug.
  const recencyOnly = await toolSearch(db, { q: 'anything', limit: 5 }, null, newSpan());
  assertEquals((recencyOnly as { entries: { key: string }[] }).entries.some((e) => e.key === TARGET.key), false);
});

Deno.test('AC-3: a path-scoped entry has the search wire shape and no seen_count', async () => {
  const { db } = fakeDb([TARGET]);
  const res = await toolSearch(db, { paths: CHANGED }, null, newSpan()) as { entries: Record<string, unknown>[] };
  assertEquals(Object.keys(res.entries[0]).sort(), ['id', 'key', 'rank', 'scope', 'tags', 'updated_at', 'value', 'version']);
  assertEquals(res.entries[0].rank, 1);
});

Deno.test('AC-3: per_glob_limit caps one glob, most specific glob first', async () => {
  const rows = [
    row(1, 'a::1@packages/pkg-1/**', 9),
    row(2, 'a::2@packages/pkg-1/**', 8),
    row(3, 'a::3@packages/pkg-1/**', 7),
    row(4, 'b::1@packages/pkg-1/src/**', 1),
  ];
  const { db } = fakeDb(rows);
  const def = await toolSearch(db, { paths: ['packages/pkg-1/src/a.ts'] }, null, newSpan()) as { entries: { key: string }[] };
  assertEquals(def.entries.map((e) => e.key), ['b::1@packages/pkg-1/src/**', 'a::1@packages/pkg-1/**', 'a::2@packages/pkg-1/**']);
  const one = await toolSearch(db, { paths: ['packages/pkg-1/src/a.ts'], per_glob_limit: 1 }, null, newSpan()) as { entries: { key: string }[] };
  assertEquals(one.entries.map((e) => e.key), ['b::1@packages/pkg-1/src/**', 'a::1@packages/pkg-1/**']);
});

Deno.test('AC-3: paths and q together still narrow by text', async () => {
  const { db, calls } = fakeDb([TARGET]);
  await toolSearch(db, { q: 'contract', paths: CHANGED }, null, newSpan());
  assertEquals(calls.some((c) => c[0] === 'textSearch' && c[2] === 'contract'), true);
});

Deno.test('AC-3: paths with a cursor, no q and no paths, and malformed paths are refused before any query', async () => {
  const { db, calls } = fakeDb([]);
  for (const params of [
    { paths: ['a'], cursor: 'x' },
    { limit: 3 },
    { paths: [] },
    { paths: ['ok', ''] },
    { paths: 'packages/a' },
    { paths: ['a'], per_glob_limit: 0 },
    { q: 'x', per_glob_limit: 2 },
  ]) {
    await assertRejects(() => toolSearch(db, params, null, newSpan()), UserInputError);
  }
  assertEquals(calls.length, 0);
});

Deno.test('AC-9: a search without paths issues the same database calls as before', async () => {
  const { db, calls } = fakeDb([TARGET]);
  await toolSearch(db, { q: 'contract', scopes: ['repo::acme/x'], tags: ['loop::lessons'] }, null, newSpan());
  // The first query only: the page's `superseded_by` lookup is a second `select`.
  const q = calls.slice(0, calls.findIndex((c, i) => i > 0 && c[0] === 'select'));
  assertEquals(q.map((c) => c[0]), ['select', 'textSearch', 'is', 'or', 'order', 'order', 'limit', 'overlaps', 'or']);
  assertEquals(q[0][1], 'id,key,value,scope,tags,updated_at,version');
  assertEquals(q[1].slice(1), ['fts', 'contract', { type: 'websearch', config: 'english' }]);
  assertEquals(q[6][1], 21);
});
