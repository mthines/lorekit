import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { groupBySignature as groupTs, rankByPaths as rankTs, globCovers as coversTs, keyGlob as keyGlobTs } from './lesson-paths.js';

/**
 * CROSS-LANGUAGE PARITY: `lesson-paths.ts` (the server module, mirrored into the
 * edge tree) must answer exactly like `packages/cli/src/shared/lesson-paths-pure.mjs`
 * (the offline store and the stdio MCP server). The CLI is a zero-dependency
 * `.mjs` package and the edge cannot import it, so a byte comparison is not
 * available — the guard is behavioural, the `lesson-rank-parity.spec.ts` pattern.
 */
const cliModulePath = join(import.meta.dirname, '../../../cli/src/shared/lesson-paths-pure.mjs');
const cli = (await import(/* @vite-ignore */ `file://${cliModulePath}`)) as {
  rankByPaths: (rows: unknown[], paths: string[], opts?: { limit?: number; perGlobLimit?: number }) => { key: string }[];
  groupBySignature: (rows: unknown[]) => unknown[];
  globCovers: (glob: string, path: string) => boolean;
  keyGlob: (key: unknown) => string | null;
};

const day = (n: number) => `2026-12-${String(n).padStart(2, '0')}T00:00:00.000Z`;
const FIXTURES = [
  { scope: 'repo::a/b', key: 'r::contract@packages/billing/src/**', seen_count: 3, updated_at: day(3), origin_pr: 1 },
  { scope: 'repo::a/b', key: 'r::contract@packages/tax/src/**', seen_count: 2, updated_at: day(4), origin_pr: 2 },
  { scope: 'repo::a/b', key: 'r::contract@packages/**', seen_count: 1, updated_at: day(5), origin_pr: 2 },
  { scope: 'repo::a/b', key: 'r::naming@packages/billing/src/a.ts', seen_count: 9, updated_at: day(1), origin_pr: null },
  { scope: 'repo::a/b', key: 'r::naming@packages/billing/src/**', seen_count: 9, updated_at: day(2) },
  { scope: 'repo::a/b', key: 'r::root@**', seen_count: 1, updated_at: day(6) },
  { scope: 'repo::a/b', key: 'r::dot@./packages/tax/**', seen_count: '4', updated_at: day(7) },
  { scope: 'repo::a/b', key: 'r::scoped@packages/@acme/ui/**', seen_count: 1, updated_at: day(8) },
  { scope: 'repo::a/b', key: 'r::unscoped', seen_count: 50, updated_at: day(9) },
  { scope: 'repo::a/b', key: 'r::empty@', seen_count: 50, updated_at: day(9) },
  { scope: 'repo::a/c', key: 'r::contract@packages/billing/src/**', seen_count: 1, updated_at: day(2), origin_pr: 7 },
  { scope: 'repo::a/b', key: 'r::near@library/**', seen_count: 5, updated_at: day(2) },
];
const PATHS = [
  ['packages/billing/src/a.ts'],
  ['packages/billing/src/a.ts', 'packages/tax/src/b.ts', './packages/tax/src/b.ts'],
  ['library/x.ts', 'lib/y.ts'],
  ['packages/@acme/ui/button.tsx'],
  [],
];

describe('lesson-paths cross-language parity', () => {
  it.each(PATHS.map((p) => [p]))('ranks the same for %j', (paths) => {
    for (const opts of [{}, { limit: 2 }, { perGlobLimit: 1 }, { perGlobLimit: 10, limit: 4 }]) {
      expect(cli.rankByPaths(FIXTURES, paths, opts).map((r) => r.key)).toEqual(
        rankTs(FIXTURES, paths, opts).map((r) => r.key),
      );
    }
  });

  it('groups by signature the same way', () => {
    expect(cli.groupBySignature(FIXTURES)).toEqual(groupTs(FIXTURES));
  });

  it('agrees on keyGlob and globCovers over awkward inputs', () => {
    for (const key of ['a', 'a@', 'a@b', 'a@b@c/**', '@lib/**', 'x@./lib/*']) {
      expect(cli.keyGlob(key)).toBe(keyGlobTs(key));
    }
    for (const [g, p] of [['lib/**', 'lib/a'], ['lib/**', 'library/a'], ['**', 'x'], ['*', 'x/y'], ['a/b', 'a/b/c'], ['a/b', 'a/bc'], ['./a/**', '/a/x']] as const) {
      expect(cli.globCovers(g, p)).toBe(coversTs(g, p));
    }
  });
});
