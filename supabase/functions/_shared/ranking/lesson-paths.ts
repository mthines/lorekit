/**
 * Path-scoped lesson reads — the key convention behind `memory.search`'s
 * `paths` and `memory.list`'s `group_by: "sig"`.
 *
 * A lesson recorded about a part of a codebase carries that part in its key:
 * `<prefix>::<signature>@<glob>`, e.g. `reviewer::consumer-impact:contract-break@lib/**`.
 * The glob is whatever follows the LAST `@`. A trailing `/**` or `/*` names a
 * directory; anything else is a literal file or directory. A glob covers a path
 * when it is that directory or sits under it (a prefix match on whole segments,
 * so `lib/**` covers `lib/a/b.ts` but not `library/a.ts`). No other wildcard is
 * interpreted. A key with no `@` is not path-scoped and never matches `paths`.
 *
 * WHY THIS RUNS IN TYPESCRIPT, NOT IN THE DATABASE. The filter has to apply
 * BEFORE the page limit, or a lesson that text relevance ranks sixth on a
 * monorepo PR is gone before the filter sees it. Doing that in SQL means a
 * second copy of the tenant and key-scope visibility rules in a new RPC; the
 * ranked `memory.list` path already shows the cheaper shape — read a bounded
 * candidate window, rank in TypeScript, return a bounded page — so this follows
 * it, without a migration.
 *
 * Mirrored verbatim into `supabase/functions/_shared/ranking/lesson-paths.ts`
 * (`mirror-pairs.mjs`) and re-implemented in
 * `packages/cli/src/shared/lesson-paths-pure.mjs`, which
 * `lesson-paths-parity.spec.ts` holds to the same behaviour. Import-free for
 * that reason. Keep all three in step.
 */

/** A row `rankByPaths` can order. Both stores' spellings of the two ordering fields are read. */
export interface PathRankable {
  key?: string | null;
  seen_count?: number | string | null;
  seenCount?: number | string | null;
  updated_at?: string | Date | null;
  updatedAt?: string | Date | null;
  updated?: string | Date | null;
}

/** A row `groupBySignature` can fold. */
export interface SignatureRow extends PathRankable {
  scope?: string | null;
  origin_pr?: number | null;
}

export interface SignatureGroup {
  scope: string | null;
  /** The key with its `@<glob>` suffix removed. */
  sig: string;
  /** How many records (one per glob) carry the signature. */
  records: number;
  /** The sum of their `seen_count`. */
  seen_count: number;
  /** Distinct non-null `origin_pr` values across the records. */
  prs: number;
  /** The distinct globs, sorted. */
  globs: string[];
}

/** How many lessons one glob may contribute to a path-scoped read, by default. */
export const DEFAULT_PER_GLOB_LIMIT = 2;

/** The glob in a key — everything after the last `@` — or null when the key has none. */
export function keyGlob(key: string | null | undefined): string | null {
  if (typeof key !== 'string') return null;
  const at = key.lastIndexOf('@');
  if (at < 0) return null;
  const glob = key.slice(at + 1);
  return glob === '' ? null : glob;
}

/** The key with its `@<glob>` suffix removed; a key with no glob is its own signature. */
export function signatureOf(key: string): string {
  return keyGlob(key) === null ? key : key.slice(0, key.lastIndexOf('@'));
}

/** A repo-relative path with any leading `./` or `/` and trailing `/` dropped. */
export function normalizePath(path: string): string {
  return path.trim().replace(/^(\.?\/)+/, '').replace(/\/+$/, '');
}

/** The literal directory (or file) a glob names: `lib/**` and `lib/*` → `lib`; `**` and `*` → `''`. */
export function globBase(glob: string): string {
  const g = normalizePath(glob);
  return g === '**' || g === '*' ? '' : g.replace(/\/\*{1,2}$/, '');
}

/** Whether `glob` covers `path`. The empty base (`**`) covers everything. */
export function globCovers(glob: string, path: string): boolean {
  const base = globBase(glob);
  const p = normalizePath(path);
  return base === '' || p === base || p.startsWith(`${base}/`);
}

function seenOf(row: PathRankable): number {
  const raw = row.seen_count ?? row.seenCount;
  const n = typeof raw === 'string' ? Number(raw) : raw;
  return typeof n === 'number' && Number.isFinite(n) ? n : 0;
}

function updatedOf(row: PathRankable): number {
  const raw = row.updated_at ?? row.updatedAt ?? row.updated;
  const t = raw instanceof Date ? raw.getTime() : Date.parse(String(raw ?? ''));
  return Number.isNaN(t) ? 0 : t;
}

/**
 * The lessons whose glob covers at least one of `paths`, most specific first.
 *
 * Order: the glob covering the most of the changed paths, then the deepest
 * glob, then `seen_count`, then `updated_at`, then key (so a tie is stable).
 * `perGlobLimit` caps how many lessons one glob contributes, so a busy package
 * cannot take every slot of a cross-package change; `limit` caps the total.
 */
export function rankByPaths<T extends PathRankable>(
  rows: readonly T[],
  paths: readonly string[],
  { limit = Infinity, perGlobLimit = DEFAULT_PER_GLOB_LIMIT }: { limit?: number; perGlobLimit?: number } = {},
): T[] {
  const changed = [...new Set(paths.map(normalizePath).filter((p) => p !== ''))];
  const scored: { row: T; base: string; covers: number; depth: number }[] = [];
  for (const row of rows) {
    const glob = keyGlob(row.key);
    if (glob === null) continue;
    const covers = changed.filter((p) => globCovers(glob, p)).length;
    if (covers === 0) continue;
    const base = globBase(glob);
    scored.push({ row, base, covers, depth: base === '' ? 0 : base.split('/').length });
  }
  scored.sort(
    (a, b) =>
      b.covers - a.covers ||
      b.depth - a.depth ||
      seenOf(b.row) - seenOf(a.row) ||
      updatedOf(b.row) - updatedOf(a.row) ||
      String(a.row.key).localeCompare(String(b.row.key), 'en'),
  );
  const perGlob = new Map<string, number>();
  const out: T[] = [];
  for (const { row, base } of scored) {
    if (out.length >= limit) break;
    const taken = perGlob.get(base) ?? 0;
    if (taken >= perGlobLimit) continue;
    perGlob.set(base, taken + 1);
    out.push(row);
  }
  return out;
}

/** The most characters a key pattern may have: it rides in a URL, so it is bounded. */
export const MAX_PATTERN_LENGTH = 2000;

export function escapeRegex(text: string): string {
  return text.replace(/[.^$*+?()[\]{}|\\]/g, '\\$&');
}

/**
 * A POSIX regex over `memories.key` that admits every lesson `rankByPaths`
 * could keep for these paths, so the database can narrow the candidate window
 * BEFORE its row limit. It is a superset filter, never the arbiter: the exact
 * ranking still runs in TypeScript over what it returns.
 *
 * Exact form: the key ends in `@` plus a glob naming one of the changed paths or
 * one of their ancestor directories, or the root glob (`**`, `*`).
 *
 * A very large change would make that longer than `maxLength`, so it is
 * compressed in steps rather than dropped to "every path-scoped key", which a
 * store with more than 1000 such lessons would then cut by recency before
 * ranking. Compressed to depth K, it names the ancestors shallower than K
 * exactly, and for anything at depth K or below only requires the glob to start
 * with one of the changed paths' first K segments. K shrinks until the pattern
 * fits; only when even K = 1 is too long does it widen to every path-scoped key.
 *
 * Written in the subset JavaScript and Postgres regexes share, so a test can run it.
 */
export function candidateKeyRegex(paths: readonly string[], maxLength: number = MAX_PATTERN_LENGTH): string {
  const all = paths.map((p) => normalizePath(p).split('/').filter((s) => s !== '')).filter((segs) => segs.length > 0);
  if (all.length === 0) return '@[^@]+$';
  const join = (segs: string[], n: number) => segs.slice(0, n).map(escapeRegex).join('/');
  const alt = (set: Set<string>) => [...set].sort().join('|');

  const build = (depth: number): string => {
    const exact = new Set<string>();
    const starts = new Set<string>();
    for (const segs of all) {
      for (let i = 1; i < Math.min(segs.length + 1, depth); i++) exact.add(join(segs, i));
      if (segs.length >= depth) starts.add(join(segs, depth));
    }
    const parts = [
      ...(exact.size > 0 ? [`(?:${alt(exact)})(/\\*{1,2})?`] : []),
      ...(starts.size > 0 ? [`(?:${alt(starts)})(/[^@]*)?`] : []),
      '\\*{1,2}',
    ];
    return `@(\\.?/)*(?:${parts.join('|')})/*$`;
  };

  const deepest = Math.max(...all.map((segs) => segs.length));
  // `deepest + 1` is the exact form: every prefix is named, nothing is merely "starts with".
  for (let depth = deepest + 1; depth >= 1; depth--) {
    const regex = build(depth);
    if (regex.length <= maxLength) return regex;
  }
  return '@[^@]+$';
}

/** A PostgREST `or` filter string matching `column` against `regex`, quoted so no value can add a predicate. `imatch` ignores case. */
export function postgrestMatchFilter(column: string, regex: string, operator: 'match' | 'imatch' = 'match'): string {
  return `${column}.${operator}."${regex.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * One group per scope and signature, with the glob stripped, so a lesson that
 * recurs across sibling packages shows as one class instead of one record each.
 * Busiest first: `seen_count` desc, then `records` desc, then signature.
 */
export function groupBySignature(rows: readonly SignatureRow[]): SignatureGroup[] {
  const groups = new Map<string, SignatureGroup & { prSet: Set<number> }>();
  for (const row of rows) {
    if (typeof row.key !== 'string') continue;
    const scope = row.scope ?? null;
    const sig = signatureOf(row.key);
    const id = `${scope ?? ''}\u0000${sig}`;
    let g = groups.get(id);
    if (!g) {
      g = { scope, sig, records: 0, seen_count: 0, prs: 0, globs: [], prSet: new Set() };
      groups.set(id, g);
    }
    g.records += 1;
    g.seen_count += seenOf(row);
    if (typeof row.origin_pr === 'number') g.prSet.add(row.origin_pr);
    const glob = keyGlob(row.key);
    if (glob !== null && !g.globs.includes(glob)) g.globs.push(glob);
  }
  return [...groups.values()]
    .map(({ prSet, ...g }) => ({ ...g, prs: prSet.size, globs: [...g.globs].sort() }))
    .sort(
      (a, b) =>
        b.seen_count - a.seen_count ||
        b.records - a.records ||
        a.sig.localeCompare(b.sig, 'en') ||
        String(a.scope).localeCompare(String(b.scope), 'en'),
    );
}
