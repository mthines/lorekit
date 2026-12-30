/**
 * `memory.list` with `key_prefix`: the group of records whose key starts with a
 * prefix, matching `GET /memories` (case-insensitive, trimmed, every character
 * literal). Driven against a fake `db` that applies the filters the way Postgres
 * would; `scripts/smoke/smoke-mcp-tools.mjs` runs the same read on a real one.
 *
 * Run with: deno test -A --no-check --node-modules-dir=none supabase/functions/mcp/tools.list-key-prefix.test.ts
 */
import { assertEquals, assertRejects } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { ExportBatch, Span } from '../_shared/telemetry/otel.ts';
import { UserInputError } from '../_shared/scope/scope.ts';
import { toolList } from './tools.ts';

function newSpan(): Span {
  return new Span('lorekit.test', { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), sampled: true }, new ExportBatch(), 2);
}

type Row = {
  id: string; scope: string; key: string; value: string; tags: string[]; kind: string | null; host: string | null;
  updated_at: string; version: number; seen_count: number; origin_pr: number | null; supersedes: string | null;
};

const SCOPE = 'repo::acme/x';
const GROUP = 'user::influences::sleep-token/drums';

/** Higher `i` is newer. */
function row(i: number, key: string, extra: Partial<Row> = {}): Row {
  return {
    id: `00000000-0000-0000-0000-${String(i).padStart(12, '0')}`, scope: SCOPE, key, value: `value ${i}`, tags: [], kind: null,
    host: null, updated_at: new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString(), version: 1, seen_count: 1,
    origin_pr: null, supersedes: null, user_id: 'me', ...extra,
  };
}

/** A fake `db` that filters, orders and limits `rows`; an operator it does not know fails the test. */
function fakeDb(rows: Row[]) {
  // deno-lint-ignore no-explicit-any
  const make = (): any => {
    const filters: ((r: Row) => boolean)[] = [];
    let limit = Infinity;
    const or = (clause: string) => {
      if (clause === 'expires_at.is.null,expires_at.gt.now()') return;
      const match = /^key\.(i?)match\."((?:[^"\\]|\\.)*)"$/.exec(clause);
      if (match) {
        const re = new RegExp(match[2].replace(/\\(["\\])/g, '$1'), match[1] ? 'i' : '');
        return void filters.push((r) => re.test(r.key));
      }
      const keyset = /^updated_at\.lt\.([^,]+),and\(updated_at\.eq\.[^,]+,id\.lt\.([^)]+)\)$/.exec(clause);
      if (keyset) return void filters.push((r) => r.updated_at < keyset[1] || (r.updated_at === keyset[1] && r.id < keyset[2]));
      throw new Error(`fake db: unknown or() clause ${clause}`);
    };
    const ops: Record<string, (...args: never[]) => void> = {
      select: () => undefined,
      order: () => undefined,
      is: () => undefined,
      or,
      limit: (n: number) => void (limit = n),
      eq: (col: keyof Row, v: unknown) => void filters.push((r) => r[col] === v),
      in: (col: keyof Row, vs: unknown[]) => void filters.push((r) => vs.includes(r[col])),
      overlaps: (_col: string, literal: string) => {
        const wanted: string[] = JSON.parse(`[${literal.slice(1, -1)}]`);
        filters.push((r) => r.tags.some((t) => wanted.includes(t)));
      },
    };
    // deno-lint-ignore no-explicit-any
    const b: any = new Proxy({}, {
      get(_t, name: string) {
        if (name === 'then') {
          return (resolve: (v: unknown) => void, reject?: (e: unknown) => void) => {
            const data = rows.filter((r) => filters.every((f) => f(r)))
              .sort((a, z) => z.updated_at.localeCompare(a.updated_at) || z.id.localeCompare(a.id)).slice(0, limit);
            return Promise.resolve({ data, error: null }).then(resolve, reject);
          };
        }
        return (...args: never[]) => {
          if (!ops[name]) throw new Error(`fake db: unknown operator ${name}`);
          ops[name](...args);
          return b;
        };
      },
    });
    return b;
  };
  // deno-lint-ignore no-explicit-any
  return { from: () => make(), rpc: () => Promise.resolve({ data: [], error: null }) } as any;
}

const ROWS: Row[] = [
  row(1, `${GROUP}/ghost-notes`, { tags: ['drums'] }),
  row(2, `${GROUP}/linear-fills`), // same group, missing the shared tag
  row(3, 'USER::Influences::Sleep-Token/Drums/cymbals', { tags: ['drums'], kind: 'lesson', host: 'aw' }),
  row(4, 'user::influences::sleep-token/vocals/falsetto', { tags: ['drums'] }),
  row(5, `old::${GROUP}/not-a-prefix`, { tags: ['drums'] }),
];

type Listed = { entries: { key: string; value?: string; value_bytes?: number }[]; hasMore: boolean; nextCursor: string | null };
const list = async (rows: Row[], params: Record<string, unknown>, userId: string | null = null) =>
  await toolList(fakeDb(rows), params, userId, newSpan()) as unknown as Listed;
const keys = (res: Listed) => res.entries.map((e) => e.key);

Deno.test('key_prefix match: the whole group, any letter case, tagged or not', async () => {
  const res = await list(ROWS, { scope: SCOPE, key_prefix: `  ${GROUP.toUpperCase()} ` });
  assertEquals(keys(res), ['USER::Influences::Sleep-Token/Drums/cymbals', `${GROUP}/linear-fills`, `${GROUP}/ghost-notes`]);
});

Deno.test('key_prefix match: % _ * \\ . ( ) and quotes are literal characters', async () => {
  for (const [prefix, decoy] of [['a%', 'abc'], ['a_', 'abc'], ['a*', 'abc'], ['a.', 'abc'], ['a\\', 'ab'], ['a(1)', 'a1'], ['a"b', 'ab'], ['a|b', 'b'], ['a@x/**', 'a@x/y']]) {
    const res = await list([row(1, `${prefix}tail`), row(2, decoy)], { key_prefix: prefix });
    assertEquals(keys(res), [`${prefix}tail`], `prefix ${prefix}`);
  }
});

Deno.test('key_prefix match: a blank prefix filters nothing, as on GET /memories', async () => {
  assertEquals((await list(ROWS, { key_prefix: '   ' })).entries.length, ROWS.length);
});

Deno.test('key_prefix combines: tags, kind and host', async () => {
  assertEquals(keys(await list(ROWS, { key_prefix: GROUP, tags: ['drums'] })), [
    'USER::Influences::Sleep-Token/Drums/cymbals', `${GROUP}/ghost-notes`,
  ]);
  assertEquals(keys(await list(ROWS, { key_prefix: GROUP, kind: 'lesson', host: 'aw' })), ['USER::Influences::Sleep-Token/Drums/cymbals']);
});

Deno.test('key_prefix combines: cursor pages walk the group once', async () => {
  const seen: string[] = [];
  let cursor: string | null = null;
  do {
    const page: Listed = await list(ROWS, { key_prefix: GROUP, limit: 2, ...(cursor ? { cursor } : {}) });
    seen.push(...keys(page));
    cursor = page.nextCursor;
  } while (cursor && seen.length < 10);
  assertEquals(seen, ['USER::Influences::Sleep-Token/Drums/cymbals', `${GROUP}/linear-fills`, `${GROUP}/ghost-notes`]);
});

Deno.test('key_prefix combines: rank order and summary view', async () => {
  const ranked = await list(ROWS, { key_prefix: GROUP, order: 'rank' });
  assertEquals(keys(ranked).sort(), keys(await list(ROWS, { key_prefix: GROUP })).sort());

  const summary = await list(ROWS, { key_prefix: `${GROUP}/linear`, view: 'summary' });
  assertEquals(keys(summary), [`${GROUP}/linear-fills`]);
  assertEquals([summary.entries[0].value, summary.entries[0].value_bytes], [undefined, 'value 2'.length]);
});

Deno.test('key_prefix combines: group_by sig', async () => {
  const rows = [row(1, 'ci::fence@docs/**'), row(2, 'ci::fence@web/**'), row(3, 'reviewer::fence@docs/**')];
  const res = await toolList(fakeDb(rows), { key_prefix: 'ci::', group_by: 'sig' }, null, newSpan()) as unknown as { groups: { sig: string; records: number }[] };
  assertEquals(res.groups.map((g) => [g.sig, g.records]), [['ci::fence', 2]]);
});

Deno.test('key_prefix invalid: empty, non-string or over 512 characters is refused', async () => {
  for (const key_prefix of ['', null, 7, ['a'], 'x'.repeat(513)]) {
    await assertRejects(() => list(ROWS, { key_prefix }), UserInputError, 'key_prefix');
  }
  assertEquals((await list(ROWS, { key_prefix: 'x'.repeat(512) })).entries, []);
});

Deno.test('key_prefix auth: another user\'s records under the same prefix stay hidden', async () => {
  const rows = [row(1, `${GROUP}/mine`), row(2, `${GROUP}/theirs`, { user_id: 'someone-else' }), row(3, 'unrelated')];
  assertEquals(keys(await list(rows, { key_prefix: GROUP }, 'me')), [`${GROUP}/mine`]);
});

Deno.test('key_prefix bounded: the database narrows before the row limit', async () => {
  const rows = [row(1, `${GROUP}/oldest`), ...Array.from({ length: 300 }, (_, i) => row(100 + i, `noise::${i}`))];
  for (const order of ['recency', 'rank']) {
    assertEquals(keys(await list(rows, { key_prefix: GROUP, limit: 5, order })), [`${GROUP}/oldest`], order);
  }
});

Deno.test('key_prefix invalid: a database failure is an error, not an empty group', async () => {
  // deno-lint-ignore no-explicit-any
  const db = fakeDb(ROWS) as any;
  const from = db.from;
  db.from = () => {
    const query = from();
    // deno-lint-ignore no-explicit-any
    const failing: any = new Proxy({}, {
      get(_t, name: string) {
        if (name === 'then') {
          return (resolve: (v: unknown) => void) => Promise.resolve({ data: null, error: { message: 'boom' } }).then(resolve);
        }
        return (...args: unknown[]) => (query[name](...args), failing);
      },
    });
    return failing;
  };
  await assertRejects(() => toolList(db, { key_prefix: GROUP }, null, newSpan()), Error);
  await assertRejects(() => toolList(db, { key_prefix: '' }, null, newSpan()), UserInputError);
});
