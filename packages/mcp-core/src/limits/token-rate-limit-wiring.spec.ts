import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { classifyResponseOutcome } from '../rest/rest-response-outcome.js';

/**
 * Wiring guard for the per-API-token request limit (migration 00133).
 *
 * The Deno edge tree has no test harness, so how the two transports call the
 * check is asserted from here, the `mcp-preamble-usage.spec.ts` way. The
 * decision rule and the message are unit-tested in `token-rate-limit.spec.ts`;
 * what could silently regress is the CALLING: a REST route that stops being
 * checked (the original gap: REST reads never called any limiter), a JWT or
 * service-role caller that starts being checked, a refusal that stops being
 * recorded as a `rate_limited` usage event, or a limit number creeping back into
 * app code. None of those turns `typecheck` or `test` red on its own.
 */

const here = path.dirname(fileURLToPath(import.meta.url)); // packages/mcp-core/src/limits
const repoRoot = path.resolve(here, '../../../..');
const fn = (rel: string) => path.join(repoRoot, 'supabase', 'functions', rel);

const COMMENT_PREFIXES = ['//', '*', '/*', '*/'];
function executable(file: string): string {
  return readFileSync(file, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !COMMENT_PREFIXES.some((p) => line.startsWith(p)))
    .join('\n');
}

const router = executable(fn('_shared/api/router.ts'));
const mcpIndex = executable(fn('mcp/index.ts'));
const checkModule = executable(fn('_shared/limits/token-rate-limit-check.ts'));

describe('edge mirror of the token rate-limit module', () => {
  it('is registered as a drift-checked mirror, so edge-parity.spec.ts compares the two copies', async () => {
    const pairsUrl = `file://${path.join(repoRoot, 'packages/cli/src/shared/mirror-pairs.mjs')}`;
    const { mirrorPairs } = (await import(/* @vite-ignore */ pairsUrl)) as {
      mirrorPairs: ReadonlyArray<{ core: string; edge: string; driftChecked: boolean }>;
    };
    const pair = mirrorPairs.find((p) => p.core === 'packages/mcp-core/src/limits/token-rate-limit.ts');
    expect(pair, 'token-rate-limit.ts has no entry in mirror-pairs.mjs').toBeDefined();
    expect(pair?.driftChecked).toBe(true);
    expect(existsSync(path.join(repoRoot, pair!.edge))).toBe(true);
    expect(existsSync(path.join(repoRoot, pair!.core))).toBe(true);
  });
});

describe('REST: every route is token-checked before its handler', () => {
  it('runs the guard in the same expression as the handler call, so a refusal skips the handler', () => {
    expect(router).toMatch(/\(await tokenLimitResponse\(resolved, hs, cors\)\)\s*\?\?\s*await route\.handler\(/);
  });

  it('records a refusal through the dispatcher’s single usage-event site (the guard sits inside the try, before the event)', () => {
    const guard = router.indexOf('await tokenLimitResponse(resolved, hs, cors)');
    const tryStart = router.lastIndexOf('try {', guard);
    const event = router.indexOf('recordUsageEvent(resolved.db, {', guard);
    expect(guard).toBeGreaterThan(-1);
    expect(tryStart).toBeGreaterThan(router.indexOf('const startedMs'));
    expect(event).toBeGreaterThan(guard);
  });

  it('limits only an api_key request that has a token id and a user', () => {
    expect(router).toMatch(/if \(auth\.type !== 'api_key' \|\| !auth\.tokenId \|\| !auth\.userId\) return null;/);
  });

  it('refuses with 429 + Retry-After and stays classified as a rate_limited usage outcome', async () => {
    const { tooManyRequests } = (await import(/* @vite-ignore */ `file://${fn('_shared/api/respond.ts')}`)) as {
      tooManyRequests: (
        retryAfter: number,
        cors?: Record<string, string>,
        detail?: { message: string; window: 'minute' | 'day'; limit?: number },
      ) => Response;
    };
    const res = tooManyRequests(1234, {}, { message: 'daily cap hit', window: 'day', limit: 4321 });
    const body = (await res.json()) as Record<string, unknown>;
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('1234');
    expect(body).toMatchObject({ error: 'daily cap hit', code: 'rate_limited', retryAfterSeconds: 1234, limit_scope: 'token', window: 'day', limit: 4321 });
    expect(classifyResponseOutcome(res.status, body['code'] as string)).toBe('rate_limited');

    const plain = await tooManyRequests(7).json();
    expect(plain).toEqual({ error: 'Too many requests', code: 'rate_limited', retryAfterSeconds: 7 });
  });
});

describe('MCP: the token check rides the per-user preamble', () => {
  it('is issued inside the same Promise.all as the plan lookup and the per-user check, and only for a token', () => {
    const start = mcpIndex.indexOf('Promise.all([');
    const end = mcpIndex.indexOf(']);', start);
    const args = mcpIndex.slice(start, end);
    expect(args).toContain('getUserPlanName(');
    expect(args).toContain('checkRateLimit(');
    expect(args).toMatch(/auth\.tokenId\s*\?\s*checkTokenRateLimit\(db, auth\.tokenId, auth\.userId, span\)/);
  });

  it('sits inside the existing guard that exempts service-role and BYOD adapters', () => {
    const guard = mcpIndex.indexOf("if (auth.type !== 'service' && auth.userId && adapter.supportsRateLimit) {");
    const call = mcpIndex.indexOf('checkTokenRateLimit(db, auth.tokenId');
    const handle = mcpIndex.indexOf('return handleMcp(');
    expect(guard).toBeGreaterThan(-1);
    expect(call).toBeGreaterThan(guard);
    expect(call).toBeLessThan(handle);
  });

  it('answers a refusal with HTTP 429, Retry-After and a rate_limited usage event', () => {
    const refusal = mcpIndex.slice(mcpIndex.indexOf('if (!tokenLimit.allowed) {'), mcpIndex.indexOf('if (!allowed) {'));
    expect(refusal).toContain("outcome: 'rate_limited'");
    expect(refusal).toContain('status: 429');
    expect(refusal).toContain("'Retry-After': String(tokenLimit.retryAfterSeconds)");
    expect(refusal).toContain('blockedTokenMessage(tokenLimit)');
  });
});

describe('config-driven: no limit number lives in app code', () => {
  it.each([
    ['REST router', router],
    ['MCP server', mcpIndex],
    ['edge check', checkModule],
    ['pure module', executable(path.join(here, 'token-rate-limit.ts'))],
  ])('%s names no per-token limit value', (_name, src) => {
    expect(src).not.toMatch(/\b(240|5000|5_000)\b/);
  });

  it('the check passes only ids to the database; the limits are resolved there (plans → user_limits)', () => {
    expect(checkModule).toMatch(/rpc\('lorekit_check_token_rate_limit', \{\s*p_token_id: tokenId,\s*p_user_id: userId,\s*\}\)/);
    const migration = readFileSync(path.join(repoRoot, 'supabase/migrations/00133_token_rate_limits.sql'), 'utf8');
    expect(migration).toMatch(/lorekit_get_limit\(p_user_id, 'token_requests_per_minute'\)/);
    expect(migration).toMatch(/lorekit_get_limit\(p_user_id, 'token_requests_per_day'\)/);
    expect(migration).toMatch(/alter table user_limits[\s\S]*token_requests_per_day/);
  });

  it('fails open when the check itself errors, so a database blip never 429s a token', () => {
    expect(checkModule).toMatch(/TokenRateLimitRpcError[\s\S]*return \{ allowed: true \};/);
    expect(checkModule).toMatch(/TokenRateLimitException[\s\S]*return \{ allowed: true \};/);
  });
});
