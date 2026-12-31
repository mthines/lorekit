/**
 * MCP `memory.write` and the destination of a write (00140): `personal` reaches
 * the RPC as `p_personal`, and the answer's `org` says where the record landed.
 *
 * Run with: deno test --no-check --node-modules-dir=none --allow-env supabase/functions/mcp/tools.write-destination.test.ts
 */
import { assertEquals, assertRejects } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { ExportBatch, Span } from '../_shared/telemetry/otel.ts';
import { toolArchive, toolWrite } from './tools.ts';

const USER = '22222222-2222-4222-8222-222222222222';

function newSpan(): Span {
  return new Span('lorekit.test', { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), sampled: true }, new ExportBatch(), 2);
}

async function write(params: Record<string, unknown>, routed: Record<string, unknown>) {
  const calls: Record<string, unknown>[] = [];
  // deno-lint-ignore no-explicit-any
  const thenable = (v: unknown): any => {
    // deno-lint-ignore no-explicit-any
    const b: any = {
      select: () => b, eq: () => b, is: () => b, in: () => b, or: () => b, single: () => b, maybeSingle: () => b,
      insert: () => b, update: () => b,
      then: (res: (x: unknown) => void, rej?: (e: unknown) => void) => Promise.resolve(v).then(res, rej),
    };
    return b;
  };
  // deno-lint-ignore no-explicit-any
  const db: any = {
    from: () => thenable({ data: null, error: null }),
    rpc: (name: string, args: Record<string, unknown>) => {
      if (name !== 'memory_write') return thenable({ data: null, error: null });
      calls.push(args);
      const row = { id: '11111111-1111-4111-8111-111111111111', created_at: '2026-01-01T00:00:00Z', inserted: true, version: 1, ...routed };
      return thenable({ data: row, error: null });
    },
  };
  const result = await toolWrite(db, { scope: 'project::p', key: 'user::k', value: 'v', ...params }, USER, newSpan()) as Record<string, unknown>;
  return { result, calls };
}

Deno.test('personal: true reaches the RPC and the answer says personal', async () => {
  const { result, calls } = await write({ personal: true }, { org_routed: false, binding_org_slug: null });
  assertEquals(calls[0].p_personal, true);
  assertEquals(result.org, null);
});

Deno.test('a plain write sends no p_personal and names the org the binding routed it to', async () => {
  const { result, calls } = await write({}, { org_routed: true, binding_org_slug: 'acme' });
  assertEquals('p_personal' in calls[0], false);
  assertEquals(result.org, 'acme');
});

Deno.test('a write under a named org names that org', async () => {
  const { result } = await write({ org: 'other' }, { org_routed: true, binding_org_slug: null });
  assertEquals(result.org, 'other');
});

Deno.test('a non-member routed to personal is told personal', async () => {
  const { result } = await write({}, { org_routed: false, binding_org_slug: 'acme' });
  assertEquals(result.org, null);
});

Deno.test('personal together with org is refused before the write', async () => {
  await assertRejects(() => write({ personal: true, org: 'acme' }, {}), Error, 'two different places');
});

Deno.test('memory.archive with org names the org record to the RPC', async () => {
  const calls: Record<string, unknown>[] = [];
  // deno-lint-ignore no-explicit-any
  const db: any = {
    rpc: (_name: string, args: Record<string, unknown>) => {
      calls.push(args);
      return { single: () => Promise.resolve({ data: { deleted: false, archived: false, existed: false }, error: null }) };
    },
  };
  await toolArchive(db, { scope: 'project::p', key: 'user::k', org: 'acme' }, USER, newSpan());
  assertEquals(calls[0].p_org_slug, 'acme');
});
