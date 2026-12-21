import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

/**
 * Source-scan drift guard: an API-key request is attributable to the
 * `api_tokens` row that authenticated it, via `auth.token_id` on the root
 * request span.
 *
 * `auth.user_id` says which ACCOUNT called; one account holds many tokens, so
 * a single runaway key was indistinguishable from the other eleven. The edge
 * tree has no test job and the regression is missing telemetry, not a wrong
 * value, so nothing else goes red if a refactor drops it.
 */

const here = path.dirname(fileURLToPath(import.meta.url)); // packages/mcp-core/src/mcp-guards
const fnRoot = path.resolve(here, '../../../..', 'supabase', 'functions');
const COMMENT_PREFIXES = ['//', '*', '/*', '*/'];
function executable(relPath: string): string {
  return readFileSync(path.join(fnRoot, relPath), 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !COMMENT_PREFIXES.some((p) => line.startsWith(p)))
    .join('\n');
}

const restAuth = executable('_shared/api/auth.ts');
const mcpAuth = executable('mcp/auth.ts');
const mcpIndex = executable('mcp/index.ts');
const router = executable('_shared/api/router.ts');

describe('api_tokens row id on the request span', () => {
  it('reads the row id in both api_key lookups and carries it on the auth context', () => {
    expect(restAuth).toMatch(/\.select\('id,\s*user_id,/);
    expect(mcpAuth).toMatch(/\.select\('id,\s*user_id,/);
    expect(restAuth).toMatch(/tokenId:/);
    expect(mcpAuth).toMatch(/tokenId:/);
  });

  it('stamps auth.token_id on the root span of both surfaces', () => {
    expect(router).toMatch(/'auth\.token_id'/);
    expect(mcpIndex).toMatch(/'auth\.token_id'/);
  });

  it('never puts the token or its hash into an attribute', () => {
    for (const src of [restAuth, mcpAuth, mcpIndex, router]) {
      expect(src).not.toMatch(/'auth\.token[a-z_.]*':\s*(token|hash|resolved\.auth\.token\b)/);
    }
  });
});
