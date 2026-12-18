// A read-through cache and an offline outbox over the remote store, so a hosted
// outage degrades to "last known notes" instead of an error.
//
//   reads    go to the remote and mirror what they get into a local cache. When
//            the remote cannot answer (network error, timeout, 5xx) and the
//            cache has something for the request, the cache answers, marked
//            `stale: true`. A 4xx is the caller's mistake, never an outage.
//   writes   go to the remote. When it cannot answer they are saved in the cache
//            and queued in an outbox (`queued: true`).
//   resync   the first successful remote call after an outage replays the
//            outbox with the version each note had when the cache last saw it
//            (`expected_version`). The remote always wins a conflict: the queued
//            note is moved to `conflicts/` (never deleted, never merged) and the
//            answer says so, so the assistant can tell the user.
//
// Opt-in (`LOREKIT_CACHE=on` / config `cache: "on"`), remote mode only. Zero
// dependencies, like the rest of the CLI.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createLocalStore } from './local.mjs';
import { versionOf } from './entry-fields.mjs';

// Two outages in a row open the breaker for this long, so a long-lived
// `lorekit mcp` does not spend the remote's 10 s timeout on every call.
export const BREAKER_FAILURES = 2;
export const BREAKER_MS = 30_000;

// One cache per endpoint + token, so two accounts on one machine never see each
// other's notes. A rotated token starts a fresh cache.
export function cacheDirFor(home, endpoint, token) {
  const id = createHash('sha256').update(`${endpoint}\n${token}`).digest('hex').slice(0, 12);
  return path.join(home, 'cache', id);
}

// "The service cannot answer", as opposed to "your request is wrong".
export function isOutage(res) {
  if (!res || res.ok || res.unusable) return false;
  if (res.networkError) return true;
  return Number.isInteger(res.httpStatus) && res.httpStatus >= 500;
}

const OFFLINE_NOTE = 'LoreKit is unreachable: saved on this computer, it syncs when LoreKit is back';

// The cache's file format names the timestamps `created` / `updated`; the
// remote's rows say `created_at` / `updated_at`. The derived read fields are
// recomputed on read, so they are not stored.
function toCacheEntry(row) {
  const { created_at, updated_at, updatedAt, seenCount, ...rest } = row;
  return { ...rest, created: row.created ?? created_at, updated: row.updated ?? updated_at };
}

const slug = (s) => String(s).replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').slice(0, 60) || 'note';
const sameKey = (a, b) => a.scope === b.scope && a.key === b.key;

export function createCachedStore(remote, { dir, now = Date.now } = {}) {
  const cache = createLocalStore(path.join(dir, 'store'));
  const outboxFile = path.join(dir, 'outbox.json');
  const conflictsDir = path.join(dir, 'conflicts');

  const readOutbox = () => {
    try {
      const box = JSON.parse(fs.readFileSync(outboxFile, 'utf8'));
      return Array.isArray(box) ? box : [];
    } catch {
      return [];
    }
  };
  const writeOutbox = (box) => {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${outboxFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(box, null, 2));
    fs.renameSync(tmp, outboxFile);
  };
  const saveConflict = (item, res) => {
    fs.mkdirSync(conflictsDir, { recursive: true });
    const file = path.join(conflictsDir, `${now()}-${slug(item.key)}.json`);
    fs.writeFileSync(file, JSON.stringify({
      scope: item.scope,
      key: item.key,
      value: item.args.value,
      args: item.args,
      queued_at: item.queued_at,
      base_version: item.base_version,
      remote_version: res.error?.current_version ?? null,
      reason: res.error?.message ?? res.networkError ?? 'rejected',
    }, null, 2));
  };

  // ── Outage breaker ────────────────────────────────────────────────────────
  let failures = 0;
  let openUntil = 0;

  // Calls the remote unless the breaker is open. `offline` is true when the
  // remote could not answer; `res` is then its failure, or null if it was not asked.
  async function viaRemote(call) {
    if (now() < openUntil) return { res: null, offline: true };
    const res = await call();
    if (isOutage(res)) {
      if (++failures >= BREAKER_FAILURES) openUntil = now() + BREAKER_MS;
      return { res, offline: true };
    }
    failures = 0;
    openUntil = 0;
    return { res, offline: false };
  }

  // ── Resync ────────────────────────────────────────────────────────────────
  let flushing = false;

  async function flush() {
    if (flushing) return null;
    const box = readOutbox();
    if (!box.length) return null;
    flushing = true;
    const summary = { synced: 0, conflicts: 0 };
    try {
      let rest = [];
      for (let i = 0; i < box.length; i++) {
        const item = box[i];
        const res = await remote.write({ ...item.args, expected_version: item.base_version });
        if (res.ok) {
          summary.synced++;
          const entry = cache.getEntry({ scope: item.scope, key: item.key });
          if (entry && Number.isInteger(res.version)) cache.putEntry({ ...entry, version: res.version });
        } else if (isOutage(res) || (res.httpStatus === 429 && res.code !== 'memory_cap')) {
          rest = box.slice(i); // try again on the next successful call
          break;
        } else {
          // Another version won, or the server refuses the note: keep ours on disk.
          saveConflict(item, res);
          summary.conflicts++;
          await cache.delete({ scope: item.scope, key: item.key, force: true });
        }
      }
      writeOutbox(rest);
    } finally {
      flushing = false;
    }
    return summary;
  }

  // Say what the resync did on the answer of the call that triggered it.
  async function withSync(res) {
    let summary = null;
    try {
      summary = await flush();
    } catch { /* a resync problem never fails the caller's own call */ }
    return summary && (summary.synced || summary.conflicts)
      ? { ...res, cache: { ...summary, ...(summary.conflicts ? { conflictsDir } : {}) } }
      : res;
  }

  // ── Mirroring ─────────────────────────────────────────────────────────────
  const pending = () => readOutbox();
  const isPending = (box, e) => box.some((i) => sameKey(i, e));

  function mirror(entries) {
    const box = pending();
    for (const row of entries || []) {
      if (!row?.scope || !row?.key || isPending(box, row)) continue; // an unsent offline write outranks it
      cache.putEntry(toCacheEntry(row));
    }
  }

  const forget = (scope, key) => {
    if (!isPending(pending(), { scope, key })) cache.delete({ scope, key, force: true });
  };

  // A complete listing of one scope tells us what is gone from the remote.
  async function pruneScope(scope, entries) {
    const live = new Set(entries.map((e) => e.key));
    for (const e of (await cache.list({ scope })).entries) if (!live.has(e.key)) forget(scope, e.key);
  }

  const isWholeScope = (args, res) =>
    args.scope && !res.hasMore && Object.entries(args).every(([k, v]) => k === 'scope' || v == null);

  // ── Reads ─────────────────────────────────────────────────────────────────
  const unreachable = (res) => res ?? {
    ok: false,
    error: { message: 'LoreKit is unreachable and nothing for this request is cached yet' },
    networkError: 'offline',
  };

  async function read(name, args, { mirrorOk, fromCache, hasAnswer }) {
    const { res, offline } = await viaRemote(() => remote[name](args));
    if (!offline) {
      if (res.ok) {
        try { await mirrorOk(res); } catch { /* the cache is best-effort */ }
      }
      return res.ok ? withSync(res) : res;
    }
    let local = null;
    try { local = await fromCache(); } catch { /* an unreadable cache is no cache */ }
    return local?.ok && hasAnswer(local) ? { ...local, stale: true, source: 'cache' } : unreachable(res);
  }

  const hasEntries = (r) => (r.entries || []).length > 0;

  const methods = {
    list: (args = {}) => read('list', args, {
      mirrorOk: async (res) => {
        mirror(res.entries);
        if (isWholeScope(args, res)) await pruneScope(args.scope, res.entries);
      },
      fromCache: () => cache.list(args),
      hasAnswer: hasEntries,
    }),

    search: (args = {}) => read('search', args, {
      mirrorOk: (res) => mirror(res.entries),
      fromCache: () => cache.search(args),
      hasAnswer: hasEntries,
    }),

    read: (args = {}) => read('read', args, {
      mirrorOk: (res) => (res.entry ? mirror([res.entry]) : args.scope && forget(args.scope, args.key)),
      fromCache: () => cache.read(args),
      hasAnswer: (r) => Boolean(r.entry),
    }),

    readMany: (refs) => read('readMany', refs, {
      mirrorOk: (res) => {
        mirror(res.entries);
        for (const ref of res.missing || []) {
          const [scope, key] = String(ref).split('::').reduce(
            (acc, part, i, all) => (i === all.length - 1 ? [all.slice(0, -1).join('::'), part] : acc), [],
          );
          if (scope && key) forget(scope, key);
        }
      },
      fromCache: () => cache.readMany(refs),
      hasAnswer: hasEntries,
    }),

    async write(args = {}) {
      const { res, offline } = await viaRemote(() => remote.write(args));
      if (!offline) {
        if (res.ok) {
          try {
            const prev = cache.getEntry({ scope: args.scope, key: args.key });
            const sent = ['value', 'tags', 'source_agent', 'trigger', 'attributes', 'content_type']
              .filter((f) => args[f] !== undefined);
            const next = { ...prev, scope: args.scope, key: args.key, updated: new Date().toISOString() };
            for (const f of sent) next[f] = args[f];
            if (Number.isInteger(res.version)) next.version = res.version;
            cache.putEntry(next);
          } catch { /* the cache is best-effort */ }
        }
        return res.ok ? withSync(res) : res;
      }

      // Offline: save it here and queue it. The version the cache last saw is
      // what the resync will insist on, so it can never overwrite a newer note.
      const box = readOutbox();
      const at = box.findIndex((i) => sameKey(i, args));
      const cached = cache.getEntry({ scope: args.scope, key: args.key });
      const base = at >= 0
        ? box[at].base_version
        : (Number.isInteger(args.expected_version) ? args.expected_version : (cached ? versionOf(cached) : 0));
      const saved = await cache.write(args);
      if (!saved.ok) return saved;
      const { expected_version: _ignored, ...queuedArgs } = args;
      const item = { scope: args.scope, key: args.key, args: queuedArgs, base_version: base, queued_at: new Date().toISOString() };
      if (at >= 0) box[at] = item; else box.push(item);
      writeOutbox(box);
      return {
        ok: true,
        entry: saved.entry,
        error: null,
        httpStatus: null,
        retryAfter: null,
        networkError: null,
        unusable: false,
        version: null,
        seen_count: null,
        code: null,
        queued: true,
        offline: true,
        source: 'cache',
        note: OFFLINE_NOTE,
      };
    },

    // What an operator or a test can ask without reading files.
    cacheStatus: () => ({
      dir,
      pending: readOutbox().length,
      conflicts: (() => {
        try { return fs.readdirSync(conflictsDir).length; } catch { return 0; }
      })(),
    }),
  };

  // Everything not overridden (orgs, quota, groom, delete, archive, `mode`, …) is the remote's own.
  return new Proxy(remote, {
    get(target, prop) {
      if (Object.hasOwn(methods, prop)) return methods[prop];
      const v = target[prop];
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}
