/**
 * `POST /memories` and the destination of a write (00140): `personal` reaches
 * the RPC as `p_personal`, and the answer's `org` says where the record landed.
 *
 * Run with: deno test --no-check --node-modules-dir=none supabase/functions/memories/handlers/create.destination.test.ts
 */
import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { ExportBatch, Span } from '../../_shared/telemetry/otel.ts';
import { handleCreate } from './create.ts';

const ID = '11111111-1111-4111-8111-111111111111';
const ORG = { id: '33333333-3333-4333-8333-333333333333', slug: 'acme', name: 'Acme' };

function newSpan(): Span {
  return new Span('lorekit.test', { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), sampled: true }, new ExportBatch(), 2);
}

type RpcAnswer = { data: unknown; error: unknown };

function fakeDb(answer: RpcAnswer) {
  const calls: Record<string, unknown>[] = [];
  // deno-lint-ignore no-explicit-any
  const thenable = (v: unknown): any => {
    // deno-lint-ignore no-explicit-any
    const b: any = {
      select: () => b, eq: () => b, is: () => b, in: () => b, or: () => b, single: () => b, maybeSingle: () => b,
      insert: () => b, update: () => b, upsert: () => b,
      then: (res: (x: unknown) => void, rej?: (e: unknown) => void) => Promise.resolve(v).then(res, rej),
    };
    return b;
  };
  // deno-lint-ignore no-explicit-any
  const db: any = {
    from: (table: string) => thenable({ data: table === 'orgs' ? ORG : null, error: null }),
    rpc: (name: string, args: Record<string, unknown>) => {
      if (name !== 'memory_write') return thenable({ data: null, error: null });
      calls.push(args);
      return thenable(answer);
    },
  };
  return { db, calls };
}

async function post(body: Record<string, unknown>, answer: RpcAnswer) {
  const { db, calls } = fakeDb(answer);
  const req = new Request('http://local/memories', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const res = await handleCreate(req, { type: 'service', userId: null, permissions: ['read', 'write'] } as never, db, newSpan(), {}, {});
  return { status: res.status, json: await res.json().catch(() => null), calls };
}

const ROW = {
  id: ID, created_at: '2026-01-01T00:00:00Z', inserted: false, expires_at: null, scope: 'global', key: 'k',
  value: 'v', tags: ['keep'], source_agent: null, trigger: null, updated_at: '2026-01-02T00:00:00Z', archived_at: null,
  origin_repo: null, origin_branch: null, origin_commit: null, origin_pr: null, kind: null, host: null,
  seen_count: 2, attributes: {}, content_type: 'text/markdown', supersedes: null, version: 3,
};

const BODY = { scope: 'project::p', key: 'user::k', value: 'v' };
const answer = (routed: Record<string, unknown>) => ({ data: { ...ROW, ...routed }, error: null });

Deno.test('personal: true reaches the RPC and the answer says personal', async () => {
  const { status, json, calls } = await post({ ...BODY, personal: true }, answer({ org_routed: false, binding_org_slug: null }));
  assertEquals(status, 201);
  assertEquals(calls[0].p_personal, true);
  assertEquals(json?.org, null);
});

Deno.test('a plain write sends no p_personal and names the org it was routed to', async () => {
  const { json, calls } = await post(BODY, answer({ org_routed: true, binding_org_slug: 'acme' }));
  assertEquals('p_personal' in calls[0], false);
  assertEquals(json?.org, ORG);
});

Deno.test('personal together with org is a 400 and writes nothing', async () => {
  const { status, calls } = await post({ ...BODY, personal: true, org: 'acme' }, answer({}));
  assertEquals(status, 400);
  assertEquals(calls.length, 0);
});
