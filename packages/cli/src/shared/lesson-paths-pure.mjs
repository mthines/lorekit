// Path-scoped lesson reads for the offline store and the stdio MCP server — the
// CLI twin of `packages/mcp-core/src/ranking/lesson-paths.ts` (mirrored into the
// edge tree), which the hosted `memory.search` `paths` / `memory.list`
// `group_by: "sig"` run on. Two implementations exist because the two runtimes
// cannot share a module (this package is zero-dependency with no build step);
// `packages/mcp-core/src/ranking/lesson-paths-parity.spec.ts` runs both over the
// same fixtures and fails on any divergence. Keep them in step.
//
// A lesson about a part of a codebase carries it in its key:
// `<prefix>::<signature>@<glob>`. The glob is whatever follows the LAST `@`. A
// trailing `/**` or `/*` names a directory; anything else is a literal file or
// directory. A glob covers a path when it is that directory or sits under it, on
// whole segments (`lib/**` covers `lib/a/b.ts`, not `library/a.ts`). No other
// wildcard is interpreted. A key with no `@` is not path-scoped and never matches.
//
// Zero imports on purpose.

export const DEFAULT_PER_GLOB_LIMIT = 2;

// The glob in a key — everything after the last `@` — or null when it has none.
export function keyGlob(key) {
  if (typeof key !== 'string') return null;
  const at = key.lastIndexOf('@');
  if (at < 0) return null;
  const glob = key.slice(at + 1);
  return glob === '' ? null : glob;
}

// The key with its `@<glob>` suffix removed; a key with no glob is its own signature.
export function signatureOf(key) {
  return keyGlob(key) === null ? key : key.slice(0, key.lastIndexOf('@'));
}

// A repo-relative path with any leading `./` or `/` and trailing `/` dropped.
export function normalizePath(path) {
  return String(path).trim().replace(/^(\.?\/)+/, '').replace(/\/+$/, '');
}

// The literal directory (or file) a glob names: `lib/**` and `lib/*` → `lib`; `**` and `*` → ''.
export function globBase(glob) {
  const g = normalizePath(glob);
  return g === '**' || g === '*' ? '' : g.replace(/\/\*{1,2}$/, '');
}

// Whether `glob` covers `path`. The empty base (`**`) covers everything.
export function globCovers(glob, path) {
  const base = globBase(glob);
  const p = normalizePath(path);
  return base === '' || p === base || p.startsWith(`${base}/`);
}

// Both stores' spellings: remote `seen_count` / `updated_at`, local `updated`.
function seenOf(row) {
  const raw = row?.seen_count ?? row?.seenCount;
  const n = typeof raw === 'string' ? Number(raw) : raw;
  return typeof n === 'number' && Number.isFinite(n) ? n : 0;
}

function updatedOf(row) {
  const raw = row?.updated_at ?? row?.updatedAt ?? row?.updated;
  const t = raw instanceof Date ? raw.getTime() : Date.parse(String(raw ?? ''));
  return Number.isNaN(t) ? 0 : t;
}

// The lessons whose glob covers at least one of `paths`, most specific first:
// the glob covering the most of the changed paths, then the deepest glob, then
// `seen_count`, then `updated_at`, then key (so a tie is stable). `perGlobLimit`
// caps how many lessons one glob contributes, `limit` the total.
export function rankByPaths(rows, paths, { limit = Infinity, perGlobLimit = DEFAULT_PER_GLOB_LIMIT } = {}) {
  const changed = [...new Set((paths ?? []).map(normalizePath).filter((p) => p !== ''))];
  const scored = [];
  for (const row of rows ?? []) {
    const glob = keyGlob(row?.key);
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
  const perGlob = new Map();
  const out = [];
  for (const { row, base } of scored) {
    if (out.length >= limit) break;
    const taken = perGlob.get(base) ?? 0;
    if (taken >= perGlobLimit) continue;
    perGlob.set(base, taken + 1);
    out.push(row);
  }
  return out;
}

// One group per scope and signature, glob stripped: `{ scope, sig, records,
// seen_count, prs, globs }`. Busiest first: `seen_count` desc, `records` desc,
// then signature. `prs` counts distinct non-null `origin_pr` values.
export function groupBySignature(rows) {
  const groups = new Map();
  for (const row of rows ?? []) {
    if (typeof row?.key !== 'string') continue;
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
