import { describe, it, expect } from 'vitest';
import {
  DEFAULT_PER_GLOB_LIMIT,
  MAX_PATTERN_LENGTH,
  candidateKeyRegex,
  postgrestMatchFilter,
  globCovers,
  groupBySignature,
  keyGlob,
  rankByPaths,
  signatureOf,
} from './lesson-paths.js';

const row = (key: string, seen = 1, updated = '2026-12-01T00:00:00.000Z') => ({
  key,
  seen_count: seen,
  updated_at: updated,
});

describe('keyGlob / signatureOf', () => {
  it('reads the glob after the LAST @ and strips it from the signature', () => {
    expect(keyGlob('reviewer::contract@packages/@acme/ui/**')).toBe('acme/ui/**');
    expect(signatureOf('reviewer::contract@packages/@acme/ui/**')).toBe('reviewer::contract@packages/');
    expect(keyGlob('reviewer::consumer-impact:contract-break@lib/**')).toBe('lib/**');
    expect(signatureOf('reviewer::consumer-impact:contract-break@lib/**')).toBe('reviewer::consumer-impact:contract-break');
  });

  it('treats a key with no glob, or an empty one, as not path-scoped', () => {
    expect(keyGlob('reviewer::contract')).toBeNull();
    expect(keyGlob('reviewer::contract@')).toBeNull();
    expect(signatureOf('reviewer::contract')).toBe('reviewer::contract');
  });
});

describe('globCovers', () => {
  it('matches whole segments, never a bare string prefix', () => {
    expect(globCovers('lib/**', 'lib/a/b.ts')).toBe(true);
    expect(globCovers('lib/*', 'lib/a.ts')).toBe(true);
    expect(globCovers('lib/**', 'library/a.ts')).toBe(false);
    expect(globCovers('lib/**', 'lib')).toBe(true);
  });

  it('covers an exact file, a bare directory, and everything for a root glob', () => {
    expect(globCovers('src/a.ts', 'src/a.ts')).toBe(true);
    expect(globCovers('src/a.ts', 'src/a.tsx')).toBe(false);
    expect(globCovers('src', 'src/deep/x.ts')).toBe(true);
    expect(globCovers('**', 'anything/at/all.ts')).toBe(true);
  });

  it('ignores a leading ./ or / on either side', () => {
    expect(globCovers('./lib/**', '/lib/a.ts')).toBe(true);
  });
});

describe('rankByPaths', () => {
  const paths = ['packages/billing/src/a.ts', 'packages/billing/src/b.ts', 'packages/tax/src/c.ts'];

  it('drops lessons with no glob and lessons whose glob covers no changed path', () => {
    const out = rankByPaths(
      [row('x::unscoped'), row('x::sig@packages/shipping/**'), row('x::sig@packages/tax/**')],
      paths,
    );
    expect(out.map((r) => r.key)).toEqual(['x::sig@packages/tax/**']);
  });

  it('ranks by paths covered, then depth, then seen_count, then updated_at', () => {
    const out = rankByPaths(
      [
        row('a::covers-one-deep@packages/tax/src/**', 99),
        row('b::covers-two-shallow@packages/billing/**', 1),
        row('c::covers-all-root@packages/**', 1),
        row('d::covers-two-deep@packages/billing/src/**', 1),
        row('e::covers-two-deep-seen@packages/billing/src/**', 5),
        row('f::covers-two-deep-fresh@packages/billing/src/**', 5, '2026-12-10T00:00:00.000Z'),
      ],
      paths,
      { perGlobLimit: 10 },
    );
    expect(out.map((r) => r.key[0])).toEqual(['c', 'f', 'e', 'd', 'b', 'a']);
  });

  it('breaks a full tie by key so the order is stable', () => {
    const out = rankByPaths([row('z::s@lib/**'), row('m::s@lib/**')], ['lib/a.ts'], { perGlobLimit: 5 });
    expect(out.map((r) => r.key)).toEqual(['m::s@lib/**', 'z::s@lib/**']);
  });

  it('lets one busy glob take at most perGlobLimit slots', () => {
    const rows = [
      row('a::1@packages/billing/**', 9),
      row('a::2@packages/billing/**', 8),
      row('a::3@packages/billing/**', 7),
      row('b::1@packages/tax/**', 1),
    ];
    const out = rankByPaths(rows, ['packages/billing/x.ts', 'packages/tax/y.ts']);
    expect(DEFAULT_PER_GLOB_LIMIT).toBe(2);
    expect(out.map((r) => r.key)).toEqual(['a::1@packages/billing/**', 'a::2@packages/billing/**', 'b::1@packages/tax/**']);
  });

  it('applies the per-glob cap before the total limit, so a skipped lesson does not eat a slot', () => {
    const rows = [
      row('a::1@packages/billing/**', 9),
      row('a::2@packages/billing/**', 8),
      row('a::3@packages/billing/**', 7),
      row('b::1@packages/tax/**', 1),
    ];
    const out = rankByPaths(rows, ['packages/billing/x.ts', 'packages/tax/y.ts'], { limit: 3 });
    expect(out.map((r) => r.key)).toEqual(['a::1@packages/billing/**', 'a::2@packages/billing/**', 'b::1@packages/tax/**']);
  });

  it('counts each changed path once however often it repeats', () => {
    const out = rankByPaths(
      [row('a::x@lib/**'), row('b::x@app/**')],
      ['app/a.ts', 'app/b.ts', 'lib/a.ts', 'lib/a.ts', './lib/a.ts'],
    );
    expect(out.map((r) => r.key[0])).toEqual(['b', 'a']);
  });

  it('finds the one covered lesson among hundreds of unrelated ones', () => {
    const noise = Array.from({ length: 300 }, (_, i) => row(`n::${i}@packages/other-${i}/**`, 50));
    const out = rankByPaths([...noise, row('target::sig@packages/billing/src/**', 1)], paths, { limit: 5 });
    expect(out.map((r) => r.key)).toEqual(['target::sig@packages/billing/src/**']);
  });
});

describe('groupBySignature', () => {
  it('folds sibling globs into one group, summing seen_count and counting distinct PRs', () => {
    const groups = groupBySignature([
      { scope: 'repo::a/b', key: 'reviewer::contract@packages/billing/**', seen_count: 2, origin_pr: 10 },
      { scope: 'repo::a/b', key: 'reviewer::contract@packages/tax/**', seen_count: 3, origin_pr: 11 },
      { scope: 'repo::a/b', key: 'reviewer::contract@packages/ledger/**', seen_count: 1, origin_pr: 11 },
      { scope: 'repo::a/b', key: 'reviewer::other@packages/tax/**', seen_count: 1, origin_pr: null },
    ]);
    expect(groups).toEqual([
      {
        scope: 'repo::a/b',
        sig: 'reviewer::contract',
        records: 3,
        seen_count: 6,
        prs: 2,
        globs: ['packages/billing/**', 'packages/ledger/**', 'packages/tax/**'],
      },
      { scope: 'repo::a/b', sig: 'reviewer::other', records: 1, seen_count: 1, prs: 0, globs: ['packages/tax/**'] },
    ]);
  });

  it('keeps the same signature in two scopes apart', () => {
    const groups = groupBySignature([
      { scope: 'repo::a/b', key: 's@x/**', seen_count: 1 },
      { scope: 'repo::a/c', key: 's@x/**', seen_count: 1 },
    ]);
    expect(groups).toHaveLength(2);
  });

  it('gives a key with no glob its own group with no globs', () => {
    expect(groupBySignature([{ scope: 'global', key: 'plain', seen_count: 4 }])).toEqual([
      { scope: 'global', sig: 'plain', records: 1, seen_count: 4, prs: 0, globs: [] },
    ]);
  });
});

describe('candidateKeyRegex', () => {
  const keys = [
    'r::a@packages/billing/src/**',
    'r::b@packages/billing/**',
    'r::c@packages/**',
    'r::d@./packages/billing/src/a.ts',
    'r::e@/packages/tax/*',
    'r::f@**',
    'r::g@*/',
    'r::h@packages/billing/src/**/',
    'r::i@packages/@acme/ui/**',
    'r::j@packages/other/**',
    'r::k@library/**',
    'r::l@packages/billing/srcx/**',
    'r::unscoped',
    'r::empty@',
    'r::dots@packages/b.l/**',
  ];
  const changed = [
    ['packages/billing/src/a.ts'],
    ['packages/billing/src/a.ts', 'packages/tax/x.ts', 'packages/@acme/ui/button.tsx'],
    ['library/x.ts'],
    ['packages/bXl/y.ts'],
  ];

  // A superset, not the arbiter: a key with a second `@` earlier in it (a scoped
  // package) can match at that `@`, and rankByPaths then drops it. So every kept
  // lesson must match; and apart from that one shape, nothing else does.
  it.each(changed.map((p) => [p]))('admits every lesson rankByPaths keeps, and no other single-@ key, for %j', (paths) => {
    const re = new RegExp(candidateKeyRegex(paths));
    const kept = new Set(rankByPaths(keys.map((k) => row(k)), paths, { perGlobLimit: 99 }).map((r) => r.key));
    for (const key of keys) {
      if (kept.has(key)) expect(re.test(key)).toBe(true);
      else if (key.split('@').length === 2) expect(re.test(key)).toBe(false);
    }
  });

  it('escapes regex metacharacters in a path instead of treating them as syntax', () => {
    const re = new RegExp(candidateKeyRegex(['packages/b.l/x.ts']));
    expect(re.test('r::s@packages/b.l/**')).toBe(true);
    expect(re.test('r::s@packages/bXl/**')).toBe(false);
  });

  it('compresses a long pattern instead of admitting every path-scoped key', () => {
    const many = Array.from({ length: 400 }, (_, i) => `packages/package-number-${i}/src/index.ts`);
    const re = new RegExp(candidateKeyRegex(many));
    expect(candidateKeyRegex(many).length).toBeLessThanOrEqual(MAX_PATTERN_LENGTH);
    expect(re.test('r::s@packages/package-number-7/src/**')).toBe(true);
    expect(re.test('r::s@packages/**')).toBe(true);
    expect(re.test('r::s@anything/**')).toBe(false);
    expect(re.test('r::unscoped')).toBe(false);
  });

  it('stays a superset of what rankByPaths keeps at every compression depth', () => {
    const changed = ['packages/billing/src/a.ts', 'packages/tax/x.ts', 'apps/web/deep/er/file.tsx', 'README.md'];
    const lessons = [
      'r::a@packages/billing/src/**', 'r::b@packages/billing/**', 'r::c@packages/**', 'r::d@packages/tax/x.ts',
      'r::e@apps/web/deep/**', 'r::f@apps/web/deep/er/file.tsx', 'r::g@apps/**', 'r::h@README.md', 'r::i@**',
      'r::j@packages/other/**', 'r::k@apps/mobile/**', 'r::l@packages/billing/srcx/**',
    ];
    const kept = new Set(rankByPaths(lessons.map((k) => row(k)), changed, { perGlobLimit: 99 }).map((r) => r.key));
    expect(kept.size).toBeGreaterThan(0);
    // Every maxLength from "fits exactly" down to "only the coarsest form fits".
    for (const maxLength of [2000, 140, 110, 90, 70, 50, 10]) {
      const regex = candidateKeyRegex(changed, maxLength);
      const re = new RegExp(regex);
      expect(regex.length <= maxLength || regex === '@[^@]+$').toBe(true);
      for (const key of lessons) if (kept.has(key)) expect(re.test(key), `${key} at ${maxLength}`).toBe(true);
    }
  });

  it('narrows at a shallower depth when a long pattern is compressed, and only widens when nothing fits', () => {
    const changed = ['packages/billing/src/a.ts', 'packages/tax/x.ts'];
    const mid = candidateKeyRegex(changed, 100);
    expect(mid).not.toBe('@[^@]+$');
    expect(new RegExp(mid).test('r::s@apps/web/**')).toBe(false);
    expect(candidateKeyRegex(changed, 5)).toBe('@[^@]+$');
  });
});

describe('postgrestMatchFilter', () => {
  it('quotes the regex so a comma, a parenthesis or a quote cannot add a predicate', () => {
    expect(postgrestMatchFilter('key', 'a,b)"\\')).toBe('key.match."a,b)\\"\\\\"');
  });
});
