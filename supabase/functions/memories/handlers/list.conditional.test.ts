/**
 * `GET /memories` is a conditional GET: every 200 carries a weak `ETag`, and a
 * request whose `If-None-Match` matches the CURRENT list is answered `304` with
 * no body. The contract callers rely on, through the handler's public interface:
 *
 *  - 200 carries the ETag and a Cache-Control a private cache can revalidate;
 *  - a matching `If-None-Match` is a body-less 304 that still carries the ETag
 *    and CORS headers, and never leaks a row;
 *  - any change a caller can see (edit, archive/delete, new row) is a 200 again;
 *  - read telemetry (the counters every bulk read bumps) does NOT change the
 *    ETag, or the polling client's own reads would defeat it;
 *  - a 304 is still a read: the per-memory read counters are recorded;
 *  - a 304 costs the same database reads as a 200 (egress is all it saves);
 *  - a rejected request (400/403) or a failing read never gets a validator or a 304;
 *  - `POST /memories/list` (the dashboard's transport) is not conditional.
 *
 * `supabase start` is impossible in this sandbox, so the handler runs against a
 * fake `db` whose `lorekit_memory_list` answers from a mutable row set.
 *
 * Run with: deno test --no-check --node-modules-dir=none supabase/functions/memories/handlers/list.conditional.test.ts
 */
import { assert, assertEquals, assertNotEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { ExportBatch, Span } from '../../_shared/telemetry/otel.ts';
import { handleList, handleListPost } from './list.ts';

function newSpan(): Span {
  return new Span('lorekit.test', { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), sampled: true }, new ExportBatch(), 2);
}

type Row = Record<string, unknown>;

function row(i: number, over: Row = {}): Row {
  return {
    id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, scope: 'global', key: `k${i}`, value: `value ${i}`,
    tags: [], source_agent: null, trigger: null, created_at: '2026-01-01T00:00:00.000Z',
    updated_at: new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString(), expires_at: null, archived_at: null,
    origin_repo: null, origin_branch: null, origin_commit: null, origin_pr: null, kind: null, host: null,
    seen_count: 1, read_count: 0, opened_count: 0, last_read_at: null, last_opened_at: null,
    org_id: null, created_by: null, updated_by: null, org_name: null, org_slug: null, version: 1, ...over,
  };
}

function fakeDb(rows: () => Row[], rpcError: { message: string } | null = null) {
  const recorded: string[][] = [];
  const reads: string[] = [];
  // Any query-builder method (select, eq, order, …) returns the same builder;
  // awaiting it yields `v`. The superseded-by lookup answers "no links".
  // deno-lint-ignore no-explicit-any
  const thenable = (v: unknown): any => {
    // deno-lint-ignore no-explicit-any
    const b: any = new Proxy({}, {
      get: (_t, name: string) => name === 'then'
        ? (res: (x: unknown) => void, rej?: (e: unknown) => void) => Promise.resolve(v).then(res, rej)
        : () => b,
    });
    return b;
  };
  // deno-lint-ignore no-explicit-any
  const db: any = {
    from: (table: string) => { reads.push(`from:${table}`); return thenable({ data: [], error: null }); },
    rpc: (name: string, args: Record<string, unknown>) => {
      reads.push(`rpc:${name}`);
      if (name === 'lorekit_memory_list' && rpcError) return thenable({ data: null, error: rpcError });
      if (name === 'lorekit_memory_list') {
        const all = rows();
        return thenable({ data: all.map((r) => ({ ...r, total_count: all.length })), error: null });
      }
      if (name === 'lorekit_record_memory_reads') recorded.push(args.p_memory_ids as string[]);
      return thenable({ data: null, error: null });
    },
  };
  return { db, recorded, reads };
}

const AUTH = { type: 'service', userId: null, permissions: ['read'] } as never;
const CORS = { 'Access-Control-Allow-Origin': 'https://www.lorekit.io', Vary: 'Origin' };

async function get(db: unknown, ifNoneMatch?: string, query = '', auth: never = AUTH) {
  const headers: Record<string, string> = ifNoneMatch === undefined ? {} : { 'If-None-Match': ifNoneMatch };
  const res = await handleList(new Request(`http://local/memories${query}`, { headers }), auth, db as never, newSpan(), {}, CORS);
  return { res, text: await res.text() };
}

Deno.test('200 carries a weak ETag and a Cache-Control a private cache can revalidate', async () => {
  const { db } = fakeDb(() => [row(1), row(2)]);
  const { res, text } = await get(db);
  assertEquals(res.status, 200);
  assertEquals(JSON.parse(text).entries.length, 2);
  assert(/^W\/"[0-9a-f]{16,}"$/.test(res.headers.get('ETag') ?? ''), `ETag was ${res.headers.get('ETag')}`);
  // Revalidate on every use, but a browser may keep the body: not `no-store`.
  assertEquals(res.headers.get('Cache-Control'), 'private, no-cache');
  assert((res.headers.get('Vary') ?? '').split(',').map((v) => v.trim().toLowerCase()).includes('authorization'));
  assert((res.headers.get('Vary') ?? '').toLowerCase().includes('origin'), 'the CORS Vary: Origin must survive');
});

Deno.test('a matching If-None-Match is a body-less 304 that keeps the ETag and CORS headers', async () => {
  const { db } = fakeDb(() => [row(1), row(2)]);
  const first = await get(db);
  const etag = first.res.headers.get('ETag')!;
  const second = await get(db, etag);
  assertEquals(second.res.status, 304);
  assertEquals(second.text, '');
  assertEquals(second.res.headers.get('ETag'), etag);
  assertEquals(second.res.headers.get('Cache-Control'), 'private, no-cache');
  assertEquals(second.res.headers.get('Access-Control-Allow-Origin'), 'https://www.lorekit.io');
  // The router reads this off the response to record the usage event's record count.
  assertEquals(second.res.headers.get('X-LoreKit-Result-Count'), '2');
});

Deno.test('a 304 never leaks a row: no body bytes and no content type', async () => {
  const { db } = fakeDb(() => [row(1, { value: 'SECRET-VALUE' })]);
  const etag = (await get(db)).res.headers.get('ETag')!;
  const { res, text } = await get(db, `"other", ${etag}`);
  assertEquals(res.status, 304);
  assertEquals(text, '');
  assertEquals(res.headers.get('Content-Type'), null);
  assertEquals(res.headers.get('Content-Length') ?? '0', '0');
});

Deno.test('a validator that does not match is a full 200', async () => {
  const { db } = fakeDb(() => [row(1)]);
  const { res, text } = await get(db, 'W/"0000000000000000"');
  assertEquals(res.status, 200);
  assertEquals(JSON.parse(text).entries.length, 1);
});

Deno.test('any change the caller can see turns the old validator into a 200 with a new ETag', async () => {
  const changes: Array<[string, (rows: Row[]) => Row[]]> = [
    ['edit', (rows) => rows.map((r, i) => (i === 0 ? { ...r, value: 'edited', version: 2, updated_at: '2026-02-01T00:00:00.000Z' } : r))],
    ['archive or delete', (rows) => rows.slice(1)],
    ['create', (rows) => [...rows, row(9)]],
    ['protect (restamps updated_at)', (rows) => rows.map((r, i) => (i === 1 ? { ...r, updated_at: '2026-03-01T00:00:00.000Z' } : r))],
  ];
  for (const [name, change] of changes) {
    let rows = [row(1), row(2)];
    const { db } = fakeDb(() => rows);
    const before = (await get(db)).res.headers.get('ETag')!;
    rows = change(rows);
    const after = await get(db, before);
    assertEquals(after.res.status, 200, `${name} must not be answered 304`);
    assertNotEquals(after.res.headers.get('ETag'), before, `${name} must change the ETag`);
    // ...and the new validator then matches again.
    assertEquals((await get(db, after.res.headers.get('ETag')!)).res.status, 304, `${name}: new ETag revalidates`);
  }
});

Deno.test('moving read counters alone do not change the ETag', async () => {
  let rows = [row(1), row(2)];
  const { db } = fakeDb(() => rows);
  const etag = (await get(db)).res.headers.get('ETag')!;
  // What one bulk read does to every row it returned (migration 00077/00099/00104).
  rows = rows.map((r) => ({ ...r, read_count: 5, opened_count: 2, last_read_at: '2026-05-01T00:00:00.000Z', last_opened_at: '2026-05-01T00:00:00.000Z' }));
  assertEquals((await get(db, etag)).res.status, 304);
});

Deno.test('a 304 is still a read: the per-memory read counters are recorded', async () => {
  const { db, recorded } = fakeDb(() => [row(1), row(2)]);
  const etag = (await get(db)).res.headers.get('ETag')!;
  assertEquals((await get(db, etag)).res.status, 304);
  await new Promise((r) => setTimeout(r, 0));
  assertEquals(recorded.length, 2, 'one counter write per list call, 200 or 304');
  assertEquals(recorded[1], recorded[0]);
  assertEquals(recorded[1].length, 2);
});

Deno.test('POST /memories/list (the dashboard transport) is not conditional', async () => {
  const { db } = fakeDb(() => [row(1)]);
  const req = new Request('http://local/memories/list', {
    method: 'POST', headers: { 'content-type': 'application/json', 'If-None-Match': 'W/"anything"' }, body: '{}',
  });
  const res = await handleListPost(req, AUTH, db as never, newSpan(), {}, CORS);
  assertEquals(res.status, 200);
  assertEquals(res.headers.get('ETag'), null);
  await res.text();
});

Deno.test('a 304 costs the same database reads as a 200', async () => {
  const { db, reads } = fakeDb(() => [row(1), row(2)]);
  const etag = (await get(db)).res.headers.get('ETag')!;
  const afterFull = reads.length;
  await get(db, etag);
  await new Promise((r) => setTimeout(r, 0));
  const full = reads.slice(0, afterFull).filter((r) => r !== 'rpc:lorekit_record_memory_reads');
  const conditional = reads.slice(afterFull).filter((r) => r !== 'rpc:lorekit_record_memory_reads');
  assertEquals(conditional, full);
  assert(full.includes('rpc:lorekit_memory_list'));
});

Deno.test('a rejected request never gets a validator or a 304', async () => {
  const { db } = fakeDb(() => [row(1)]);
  const bad = await get(db, '*', '?limit=0');
  assertEquals(bad.res.status, 400);
  assertEquals(bad.res.headers.get('ETag'), null);

  const restricted = { type: 'api_key', userId: 'u1', permissions: ['read'],
    keyScoping: { scopes: ['repo::acme/x'], orgAccess: 'all', orgIds: [] } } as never;
  const denied = await get(db, '*', '?scope=repo::other/y', restricted);
  assertEquals(denied.res.status, 403);
  assertEquals(denied.res.headers.get('ETag'), null);
});

Deno.test('a failing read is an error, never a 304', async () => {
  const { db } = fakeDb(() => [row(1)], { message: 'boom' });
  let threw = false;
  try {
    await get(db, '*');
  } catch {
    threw = true;
  }
  assert(threw, 'the database error must propagate to the 500 path');
});
