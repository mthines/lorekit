/**
 * `POST /memories/search` with `paths` / `per_glob_limit`: answered like the MCP
 * tool (key regex before the limit, most specific first, one bounded page), and
 * a `cursor` or a stray `per_glob_limit` is a 400 that touches nothing.
 *
 * Run with: deno test -A --no-check --node-modules-dir=none supabase/functions/memories/handlers/search.paths.test.ts
 */
import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { ExportBatch, Span } from '../../_shared/telemetry/otel.ts';
import { handleSearch } from './search.ts';

function newSpan(): Span {
  return new Span('lorekit.test', { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), sampled: true }, new ExportBatch(), 2);
}

type Row = Record<string, unknown> & { key: string; updated_at: string };

function row(i: number, key: string, seen = 1): Row {
  return {
    id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, scope: 'repo::acme/x', key, value: 'v', tags: [],
    source_agent: null, trigger: null, created_at: '2026-01-01T00:00:00.000Z',
    updated_at: new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString(), expires_at: null, archived_at: null,
    seen_count: seen, version: 1,
  };
}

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

async function post(body: Record<string, unknown>, rows: Row[]) {
  const { db, calls } = fakeDb(rows);
  const req = new Request('http://local/memories/search', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const res = await handleSearch(req, { type: 'service', userId: null, permissions: ['read'] } as never, db, newSpan(), {}, {});
  return { status: res.status, json: await res.json().catch(() => null), calls };
}

const NOISE = Array.from({ length: 300 }, (_, i) => row(1000 + i, `noise::s-${i}@packages/other-${i}/**`, 50));
const TARGET = row(1, 'reviewer::contract-break@packages/billing/**', 3);

Deno.test('AC-4: paths narrows before the limit and answers one bounded page', async () => {
  const { status, json } = await post({ paths: ['packages/billing/src/a.ts'], limit: 5 }, [...NOISE, TARGET]);
  assertEquals(status, 200);
  assertEquals(json.entries.map((e: { key: string }) => e.key), [TARGET.key]);
  assertEquals(json.hasMore, false);
  assertEquals(json.nextCursor, null);
});

Deno.test('AC-4: per_glob_limit caps one glob', async () => {
  const rows = [row(1, 'a::1@lib/**', 9), row(2, 'a::2@lib/**', 8), row(3, 'a::3@lib/**', 7)];
  const one = await post({ paths: ['lib/x.ts'], per_glob_limit: 1 }, rows);
  assertEquals(one.json.entries.length, 1);
  const def = await post({ paths: ['lib/x.ts'] }, rows);
  assertEquals(def.json.entries.length, 2);
});

Deno.test('AC-4: cursor with paths, per_glob_limit without paths, and empty paths are 400s that query nothing', async () => {
  for (const body of [
    { paths: ['a'], cursor: 'abc' },
    { q: 'x', per_glob_limit: 2 },
    { paths: [] },
    { paths: [''] },
  ]) {
    const { status, calls } = await post(body, [TARGET]);
    assertEquals(status, 400);
    assertEquals(calls.length, 0);
  }
});

Deno.test('AC-9: a search without paths keeps its ordering and page size', async () => {
  const { status, calls } = await post({ q: 'contract', limit: 5 }, [TARGET]);
  assertEquals(status, 200);
  assertEquals(calls.find((c) => c[0] === 'limit')![1], 6);
  assertEquals(calls.some((c) => c[0] === 'or' && String(c[1]).startsWith('key.match')), false);
});
