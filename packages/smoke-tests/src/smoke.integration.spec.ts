/**
 * LoreKit MCP Smoke Test — Integration
 * -------------------------------------
 * Exercises all five memory tools end-to-end against a live LoreKit MCP
 * endpoint over Streamable HTTP.  Runs in CI (and locally) when the required
 * environment variables are present; skips gracefully otherwise.
 *
 * Required env vars:
 *   LOREKIT_SMOKE_TOKEN   Bearer token (service-role key or user JWT)
 *   LOREKIT_SMOKE_URL     Full MCP endpoint URL
 *                         e.g. https://<ref>.supabase.co/functions/v1/mcp
 *                         Defaults to http://localhost:3000/mcp
 *
 * Run standalone:
 *   LOREKIT_SMOKE_TOKEN=<token> LOREKIT_SMOKE_URL=<url> \
 *     pnpm nx test smoke-tests -- --reporter=verbose --testPathPattern=smoke.integration
 */

import { describe, it, expect, afterAll } from 'vitest';
import {
  createSmokeNamespace,
  describeSweepFailures,
  runBestEffortCleanup,
  sweepSmokeArtefacts,
} from './smoke-cleanup.js';
import { testRunHeaders } from './smoke-telemetry.js';

const BASE_URL = (process.env['LOREKIT_SMOKE_URL'] ?? 'http://localhost:3000/mcp').replace(/\/$/, '');
const TOKEN = process.env['LOREKIT_SMOKE_TOKEN'];

const SKIP = !TOKEN;

// Unique prefix so parallel runs (and prior failed runs) don't collide. Keys are
// minted through the namespace so `afterAll` cleans up EVERY key this run used,
// derived from what was minted rather than from a hand-maintained list.
const NS = createSmokeNamespace('smoke');
const KEY_PREFIX = NS.prefix;
const SCOPE = 'global';
const KEY_A = NS.name('a');
const KEY_B = NS.name('b');

// ── MCP JSON-RPC helper ──────────────────────────────────────────────────────

let _id = 1;

// Times every call so CI logs carry the real per-tool latency instead of only a
// pass/fail. Without this a slow tool is indistinguishable from a hung one.
async function mcpCall<T = unknown>(tool: string, args: Record<string, unknown>): Promise<T> {
  const startedAt = Date.now();
  try {
    return await mcpCallInner<T>(tool, args);
  } finally {
    console.log(`[smoke] ${tool} took ${Date.now() - startedAt}ms`);
  }
}

async function mcpCallInner<T = unknown>(tool: string, args: Record<string, unknown>): Promise<T> {
  const id = _id++;
  const res = await fetch(BASE_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${TOKEN}`,
      ...testRunHeaders(),
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name: tool, arguments: args },
    }),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => '(unreadable)');
    throw new Error(`HTTP ${res.status}: ${body}`);
  }

  const ct = res.headers.get('content-type') ?? '';

  let envelope: {
    result?: { content?: Array<{ type: string; text: string }>; isError?: boolean };
    error?: { code: number; message: string };
  };

  if (ct.includes('text/event-stream')) {
    const text = await res.text();
    const dataLine = text.split('\n').find((l) => l.startsWith('data:'));
    if (!dataLine) throw new Error('SSE stream contained no data line');
    envelope = JSON.parse(dataLine.slice(5).trim());
  } else {
    envelope = (await res.json()) as typeof envelope;
  }

  if (envelope.error) {
    throw new Error(`MCP error ${envelope.error.code}: ${envelope.error.message}`);
  }

  const first = envelope.result?.content?.[0];

  // Tool-originated failures come back as a SUCCESSFUL result with
  // `isError: true` (MCP spec), not a JSON-RPC error — see mcp-handler.ts.
  // Without this check a rejected tool call (e.g. an invalid scope) resolves
  // with the error text instead of throwing.
  if (envelope.result?.isError) {
    throw new Error(first?.text ?? 'tool call failed');
  }

  if (!first) return null as T;

  try {
    return JSON.parse(first.text) as T;
  } catch {
    return first.text as T;
  }
}

// ── Suite ────────────────────────────────────────────────────────────────────

describe.skipIf(SKIP)('LoreKit MCP smoke tests (integration)', () => {
  // Cleanup — runs regardless of pass/fail, and HARD-deletes.
  //
  // This used to call `memory.delete` with no `force`, which is a soft ARCHIVE:
  // the rows survived every run, so each deploy added two permanent archived
  // memories to a real tenant. `force: true` is what actually removes them.
  //
  // A leftover is reported as a warning, never as a thrown hook — a leaked row
  // must be visible in the log without turning a passing suite red. Anything
  // this misses is picked up by `node scripts/smoke/smoke-cleanup.mjs`.
  afterAll(async () => {
    await runBestEffortCleanup(
      async () => {
        const report = await sweepSmokeArtefacts(NS.minted(), async (key) => {
          await mcpCall('memory.delete', { scope: SCOPE, key, force: true });
        });
        const warning = describeSweepFailures(report, `MCP smoke, scope=${SCOPE}`);
        if (warning) console.warn(warning);
      },
      { softTimeoutMs: 20_000, context: `MCP smoke, scope=${SCOPE}` },
    );
  }, 30_000);

  // 1. write — create ─────────────────────────────────────────────────────────
  it('memory.write — creates a new entry', async () => {
    const result = await mcpCall<{ id?: string; created_at?: string; ok?: boolean }>(
      'memory.write',
      { scope: SCOPE, key: KEY_A, value: 'smoke-alpha' },
    );
    expect(result).not.toBeNull();
    const hasAck =
      typeof result?.id === 'string' ||
      typeof result?.created_at === 'string' ||
      result?.ok === true;
    expect(hasAck, `expected id/created_at/ok; got: ${JSON.stringify(result)}`).toBe(true);
  });

  // 2. write — second key ─────────────────────────────────────────────────────
  it('memory.write — creates a second entry', async () => {
    const result = await mcpCall<{ id?: string; created_at?: string; ok?: boolean }>(
      'memory.write',
      { scope: SCOPE, key: KEY_B, value: `smoke-beta unique-phrase-${KEY_PREFIX}` },
    );
    expect(result).not.toBeNull();
  });

  // 3. write — overwrite ──────────────────────────────────────────────────────
  it('memory.write — overwrites an existing entry', async () => {
    const result = await mcpCall<{ id?: string; created_at?: string; ok?: boolean }>(
      'memory.write',
      { scope: SCOPE, key: KEY_A, value: 'smoke-alpha-updated' },
    );
    expect(result).not.toBeNull();
  });

  // 4. read — verify overwrite ────────────────────────────────────────────────
  it('memory.read — returns the overwritten value', async () => {
    const result = await mcpCall<{ value?: string } | string | null>(
      'memory.read',
      { scope: SCOPE, key: KEY_A },
    );
    expect(result).not.toBeNull();
    const value =
      typeof result === 'string' ? result : (result as { value?: string })?.value;
    expect(value).toBe('smoke-alpha-updated');
  });

  // 5. list — scope listing ───────────────────────────────────────────────────
  it('memory.list — returns entries for the scope including both keys', async () => {
    const result = await mcpCall<
      { entries?: Array<{ key: string }> } | Array<{ key: string }>
    >('memory.list', { scope: SCOPE });
    const entries: Array<{ key: string }> = Array.isArray(result)
      ? result
      : (result as { entries?: Array<{ key: string }> })?.entries ?? [];
    const keys = entries.map((e) => e.key);
    expect(keys, `expected ${KEY_A} in list`).toContain(KEY_A);
    expect(keys, `expected ${KEY_B} in list`).toContain(KEY_B);
  });

  // 6. search — full-text ─────────────────────────────────────────────────────
  it('memory.search — finds the entry by unique phrase', async () => {
    const result = await mcpCall<
      { entries?: Array<{ key: string }> } | Array<{ key: string }>
    >('memory.search', { q: `unique-phrase-${KEY_PREFIX}` });
    const entries: Array<{ key: string }> = Array.isArray(result)
      ? result
      : (result as { entries?: Array<{ key: string }> })?.entries ?? [];
    const found = entries.some((e) => e.key === KEY_B);
    expect(found, `expected ${KEY_B} in results; got: ${JSON.stringify(entries)}`).toBe(true);
    // 30s ceiling: the default 5s cannot distinguish "search is slow" from
    // "search never returns". Deploy logs now show which one it is.
  }, 30_000);

  // 6a. path-scoped search and signature groups ───────────────────────────────
  //
  // The key regex and the grouping run against the real database. The run's own
  // prefix is the glob's top directory, so no other lesson can cover these
  // paths. A key carrying an `@<glob>` cannot be minted through the namespace
  // (the orphan sweeper's pattern is `[a-z0-9-]`), so the minted base name gets
  // the suffix here and the test hard-deletes its own keys in `finally`.
  it('memory.search — paths keeps only covered lessons; memory.list group_by sig folds sibling globs', async () => {
    const sig = NS.name('paths-sig');
    const billing = `${sig}@${NS.prefix}/billing/**`;
    const tax = `${sig}@${NS.prefix}/tax/**`;
    const plain = NS.name('paths-unscoped');
    try {
      for (const key of [billing, tax, plain]) {
        await mcpCall('memory.write', { scope: SCOPE, key, value: `lesson ${key}` });
      }

      const found = await mcpCall<{ entries: Array<{ key: string }>; hasMore: boolean }>(
        'memory.search',
        { scopes: [SCOPE], paths: [`${NS.prefix}/billing/src/a.ts`], limit: 5 },
      );
      expect(found.entries.map((e) => e.key), JSON.stringify(found)).toEqual([billing]);
      expect(found.hasMore).toBe(false);

      const grouped = await mcpCall<{ groups: Array<{ sig: string; records: number; globs: string[] }> }>(
        'memory.list',
        { scope: SCOPE, group_by: 'sig' },
      );
      const group = grouped.groups.find((g) => g.sig === sig);
      expect(group, JSON.stringify(grouped).slice(0, 500)).toMatchObject({
        records: 2,
        globs: [`${NS.prefix}/billing/**`, `${NS.prefix}/tax/**`],
      });
    } finally {
      for (const key of [billing, tax]) await mcpCall('memory.delete', { scope: SCOPE, key, force: true });
    }
  }, 30_000);

  // 7. delete ─────────────────────────────────────────────────────────────────
  it('memory.delete — removes an entry and reports success', async () => {
    const result = await mcpCall<{ deleted?: boolean; ok?: boolean } | boolean | null>(
      'memory.delete',
      { scope: SCOPE, key: KEY_A },
    );
    // memory.delete defaults to a soft-delete (archive), which reports
    // { deleted: false, archived: true }. Accept any of the success shapes.
    const deleted =
      result === true ||
      (result as { deleted?: boolean })?.deleted === true ||
      (result as { ok?: boolean })?.ok === true ||
      (result as { archived?: boolean })?.archived === true;
    expect(deleted, `expected delete success; got: ${JSON.stringify(result)}`).toBe(true);
  });

  // 8. read after delete ──────────────────────────────────────────────────────
  it('memory.read — deleted key returns null/absent', async () => {
    const result = await mcpCall<{ value?: unknown } | null>(
      'memory.read',
      { scope: SCOPE, key: KEY_A },
    );
    const absent =
      result === null ||
      result === undefined ||
      (result as { value?: unknown })?.value === null ||
      (result as { value?: unknown })?.value === undefined;
    expect(absent, `expected null/absent; got: ${JSON.stringify(result)}`).toBe(true);
  });

  // 9. invalid scope — must error ─────────────────────────────────────────────
  it('memory.write — rejects an unknown scope type', async () => {
    await expect(
      mcpCall('memory.write', {
        scope: 'this-scope-does-not-exist',
        key: 'irrelevant',
        value: 'irrelevant',
      }),
    ).rejects.toThrow();
  });
});
