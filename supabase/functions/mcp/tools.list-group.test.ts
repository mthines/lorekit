/**
 * `memory.list` with `group_by: "sig"`: lessons whose key differs only in the
 * `@<glob>` suffix fold into one group per scope and signature, so a class that
 * recurs across sibling packages is visible as one row. Driven against a
 * recording fake `db`, like `tools.search-paths.test.ts`.
 *
 * Run with: deno test -A --no-check --node-modules-dir=none supabase/functions/mcp/tools.list-group.test.ts
 */
import { assertEquals, assertRejects } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { ExportBatch, Span } from '../_shared/telemetry/otel.ts';
import { UserInputError } from '../_shared/scope/scope.ts';
import { toolList } from './tools.ts';

function newSpan(): Span {
  return new Span('lorekit.test', { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), sampled: true }, new ExportBatch(), 2);
}

type Row = { id: string; scope: string; key: string; seen_count: number; origin_pr: number | null };

function fakeDb(rows: Row[]) {
  const calls: unknown[][] = [];
  // deno-lint-ignore no-explicit-any
  const make = (): any => {
    let limit = Infinity;
    // deno-lint-ignore no-explicit-any
    const b: any = new Proxy({}, {
      get(_t, name: string) {
        if (name === 'then') {
          return (resolve: (v: unknown) => void, reject?: (e: unknown) => void) =>
            Promise.resolve({ data: rows.slice(0, limit), error: null }).then(resolve, reject);
        }
        return (...args: unknown[]) => {
          calls.push([name, ...args]);
          if (name === 'limit') limit = args[0] as number;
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

const SCOPE = 'repo::acme/x';
const ROWS: Row[] = [
  { id: '1', scope: SCOPE, key: 'reviewer::consumer-impact:contract-break@packages/billing/**', seen_count: 2, origin_pr: 10 },
  { id: '2', scope: SCOPE, key: 'reviewer::consumer-impact:contract-break@packages/tax/**', seen_count: 3, origin_pr: 11 },
  { id: '3', scope: SCOPE, key: 'reviewer::consumer-impact:contract-break@packages/ledger/**', seen_count: 1, origin_pr: 11 },
  { id: '4', scope: SCOPE, key: 'ci::markdown-fence@docs/**', seen_count: 1, origin_pr: null },
];

Deno.test('AC-6: group_by sig folds sibling globs, summing seen_count and counting distinct PRs', async () => {
  const { db } = fakeDb(ROWS);
  const res = await toolList(db, { scope: SCOPE, group_by: 'sig' }, null, newSpan()) as { groups: unknown[]; truncated: boolean };
  assertEquals(res, {
    groups: [
      {
        scope: SCOPE,
        sig: 'reviewer::consumer-impact:contract-break',
        records: 3,
        seen_count: 6,
        prs: 2,
        globs: ['packages/billing/**', 'packages/ledger/**', 'packages/tax/**'],
      },
      { scope: SCOPE, sig: 'ci::markdown-fence', records: 1, seen_count: 1, prs: 0, globs: ['docs/**'] },
    ],
    truncated: false,
  });
});

Deno.test('AC-6: group_by reads only identity columns and says when the window was full', async () => {
  const many: Row[] = Array.from({ length: 1000 }, (_, i) => ({ id: String(i), scope: SCOPE, key: `s::${i}@a/**`, seen_count: 1, origin_pr: null }));
  const { db, calls } = fakeDb(many);
  const res = await toolList(db, { group_by: 'sig' }, null, newSpan()) as { truncated: boolean };
  assertEquals(res.truncated, true);
  assertEquals(calls.find((c) => c[0] === 'select')![1], 'id,scope,key,seen_count,origin_pr');
});

Deno.test('AC-6: an unknown group_by is refused, and a list without it is unchanged', async () => {
  const { db, calls } = fakeDb(ROWS);
  await assertRejects(() => toolList(db, { group_by: 'glob' }, null, newSpan()), UserInputError);
  assertEquals(calls.length, 0);
  const res = await toolList(db, { scope: SCOPE }, null, newSpan()) as Record<string, unknown>;
  assertEquals('groups' in res, false);
  assertEquals(Array.isArray(res.entries), true);
});
