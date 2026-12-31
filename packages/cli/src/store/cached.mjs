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
// The outbox is one file per note (`outbox/<hash>.json`), so queueing a note
// and replaying another never rewrite each other, in this process or a second
// one sharing the folder. A note leaves the outbox only when the remote has
// taken it or it was saved in `conflicts/`.
//
// Opt-in (`LOREKIT_CACHE=on` / config `cache: true`), remote mode only. Zero
// dependencies, like the rest of the CLI.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createLocalStore } from './local.mjs';
import { versionOf } from './entry-fields.mjs';
import { FIELDS, mergeAttributes } from './format.mjs';

// Two outages in a row open the breaker for this long, so a long-lived
// `lorekit mcp` does not spend the remote's 10 s timeout on every call.
export const BREAKER_FAILURES = 2;
export const BREAKER_MS = 30_000;

// One cache per endpoint + token, so two accounts on one machine never see each
// other's notes. A new token starts a fresh cache; the old folder is left as it is.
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

// What the cache file format keeps of a remote row: its own field list, with
// the remote's `created_at` / `updated_at` under the file's `created` / `updated`.
// Server-only columns and the derived read fields are left out.
const KEPT = new Set([...FIELDS, 'value']);
function toCacheEntry(row) {
  const out = {};
  for (const [k, v] of Object.entries(row)) if (KEPT.has(k) && v !== undefined) out[k] = v;
  out.created = row.created ?? row.created_at;
  out.updated = row.updated ?? row.updated_at;
  return out;
}

const slug = (s) => String(s).replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').slice(0, 60) || 'note';
const sameKey = (a, b) => a.scope === b.scope && a.key === b.key;
const outboxName = (scope, key) => `${createHash('sha256').update(`${scope}\n${key}`).digest('hex').slice(0, 24)}.json`;

// What a cached answer can honour. A request with any other argument (a
// cursor, a `kind` filter) is not answered from a cache that would silently
// ignore it.
const LIST_ARGS = new Set(['scope', 'tags', 'tags_mode', 'limit', 'key_prefix']);
const SEARCH_ARGS = new Set(['q', 'scopes', 'tags', 'limit', 'timeoutMs', 'paths', 'perGlobLimit', 'walkLimit']);
const onlyArgs = (args, allowed) => Object.entries(args).every(([k, v]) => v == null || allowed.has(k));

export function createCachedStore(remote, { dir, now = Date.now } = {}) {
  const cache = createLocalStore(path.join(dir, 'store'));
  const outboxDir = path.join(dir, 'outbox');
  const conflictsDir = path.join(dir, 'conflicts');

  // ── Outbox ────────────────────────────────────────────────────────────────
  const outboxFile = (scope, key) => path.join(outboxDir, outboxName(scope, key));

  function readOutbox() {
    let names;
    try {
      names = fs.readdirSync(outboxDir);
    } catch {
      return [];
    }
    const items = [];
    for (const n of names) {
      if (!n.endsWith('.json')) continue;
      try {
        items.push(JSON.parse(fs.readFileSync(path.join(outboxDir, n), 'utf8')));
      } catch { /* a half-written file is not a note */ }
    }
    return items.sort((a, b) => String(a.queued_at).localeCompare(String(b.queued_at)));
  }
  const getQueued = (scope, key) => {
    try {
      return JSON.parse(fs.readFileSync(outboxFile(scope, key), 'utf8'));
    } catch {
      return null;
    }
  };
  function putQueued(item) {
    fs.mkdirSync(outboxDir, { recursive: true });
    const file = outboxFile(item.scope, item.key);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(item, null, 2));
    fs.renameSync(tmp, file);
  }
  // Remove a queued note, but only the one the caller replayed: a note queued
  // again meanwhile (another `id`) stays.
  function dropQueued(scope, key, id) {
    const current = getQueued(scope, key);
    if (!current || (id !== undefined && current.id !== id)) return;
    try {
      fs.unlinkSync(outboxFile(scope, key));
    } catch { /* already gone */ }
  }
  const isPending = (scope, key) => Boolean(getQueued(scope, key));

  function saveConflict(item, res) {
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
  }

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

  // ── Mirroring ─────────────────────────────────────────────────────────────
  function mirror(entries) {
    for (const row of entries || []) {
      if (!row?.scope || !row?.key || isPending(row.scope, row.key)) continue; // an unsent offline write outranks it
      cache.putEntry(toCacheEntry(row));
    }
  }

  const forget = (scope, key) => {
    if (!isPending(scope, key)) cache.delete({ scope, key, force: true });
  };

  // A complete listing of one scope tells us what is gone from the remote.
  async function pruneScope(scope, entries) {
    const live = new Set(entries.map((e) => e.key));
    for (const e of (await cache.list({ scope })).entries) if (!live.has(e.key)) forget(scope, e.key);
  }

  const isWholeScope = (args, res) =>
    args.scope && !res.hasMore && Object.entries(args).every(([k, v]) => k === 'scope' || v == null);

  // ── Resync ────────────────────────────────────────────────────────────────
  let flushing = false;

  // A resync and the queueing of an offline write each read the outbox, then
  // change it after an await. Run them one at a time so neither works from a
  // picture the other has already changed. (A second process sharing the folder
  // is covered by `settleReplayed` and the conflict file, never by this.)
  let lock = Promise.resolve();
  const exclusive = (fn) => {
    const run = lock.then(fn, fn);
    lock = run.catch(() => {});
    return run;
  };

  // The remote's current copy of a note we could not write: `{ ok, entry }`, or the failed read.
  const remoteCopy = (item) => remote.read({ scope: item.scope, key: item.key });

  // The remote took a queued note. If the same note was queued again while it
  // was in flight, that newer one now builds on the version the remote just made.
  function settleReplayed(item, version) {
    const current = getQueued(item.scope, item.key);
    if (current && current.id !== item.id) {
      if (Number.isInteger(version)) putQueued({ ...current, base_version: version });
    } else {
      dropQueued(item.scope, item.key, item.id);
    }
  }

  function flush() {
    if (flushing) return Promise.resolve(null);
    flushing = true;
    return exclusive(runFlush).finally(() => { flushing = false; });
  }

  async function runFlush() {
    const box = readOutbox();
    if (!box.length) return null;
    const summary = { synced: 0, conflicts: 0 };
    for (const item of box) {
      const res = await remote.write({ ...item.args, expected_version: item.base_version });
      if (res.ok) {
        summary.synced++;
        settleReplayed(item, res.version);
        const entry = cache.getEntry({ scope: item.scope, key: item.key });
        if (entry && !isPending(item.scope, item.key) && Number.isInteger(res.version)) cache.putEntry({ ...entry, version: res.version });
        continue;
      }
      // Nothing here is the note's fault: keep the queue and try on the next successful call.
      if (isOutage(res) || res.unusable || res.httpStatus === 401 || res.httpStatus === 403
        || (res.httpStatus === 429 && res.code !== 'memory_cap')) break;

      // Another version won, or the server refuses the note. A twin write that
      // already landed (the replay itself timed out earlier) is a success.
      const got = await remoteCopy(item);
      if (isOutage(got) || got.unusable) break; // cannot tell yet: keep it queued
      const theirs = got.ok ? got.entry : null;
      // The hosted write trims the value, so compare trimmed.
      if (theirs && String(theirs.value ?? '').trim() === String(item.args.value ?? '').trim()) {
        summary.synced++;
        settleReplayed(item, versionOf(theirs));
        if (!isPending(item.scope, item.key)) cache.putEntry(toCacheEntry(theirs));
        continue;
      }
      saveConflict(item, res);
      summary.conflicts++;
      dropQueued(item.scope, item.key, item.id);
      if (!isPending(item.scope, item.key)) {
        if (theirs) cache.putEntry(toCacheEntry(theirs));
        else await cache.delete({ scope: item.scope, key: item.key, force: true });
      }
    }
    return summary;
  }

  // Say what the resync did on the answer of the call that triggered it.
  async function withSync(res) {
    let summary = null;
    try {
      summary = await flush();
    } catch { /* a resync problem never fails the caller's own call */ }
    return reportSync(res, summary);
  }

  function reportSync(res, summary) {
    return summary && (summary.synced || summary.conflicts)
      ? { ...res, cache: { ...summary, ...(summary.conflicts ? { conflictsDir } : {}) } }
      : res;
  }

  // ── Reads ─────────────────────────────────────────────────────────────────
  const unreachable = (res) => res ?? {
    ok: false,
    error: { message: 'LoreKit is unreachable and nothing for this request is cached yet' },
    networkError: 'offline',
  };

  const personalNotQueued = {
    ok: false,
    error: { message: 'LoreKit is unreachable, and a personal write is not queued offline: retry when it is back' },
    networkError: 'offline',
  };

  async function read(name, args, { mirrorOk, fromCache, hasAnswer, cacheable = true }) {
    const { res, offline } = await viaRemote(() => remote[name](args));
    if (!offline) {
      if (res.ok) {
        try { await mirrorOk(res); } catch { /* the cache is best-effort */ }
      }
      return res.ok ? withSync(res) : res;
    }
    let local = null;
    try { local = cacheable ? await fromCache() : null; } catch { /* an unreadable cache is no cache */ }
    return local?.ok && hasAnswer(local) ? { ...local, stale: true, source: 'cache' } : unreachable(res);
  }

  const hasEntries = (r) => (r.entries || []).length > 0;

  // After the remote took (or removed) a note, nothing queued for it is still true.
  const settle = (scope, key) => {
    dropQueued(scope, key);
    cache.delete({ scope, key, force: true });
  };

  async function removal(name, args) {
    // An unsent note meant for another place is older than this call, so it goes
    // first: replayed afterwards, it could bring back what this call removes.
    const unsent = getQueued(args.scope, args.key);
    let sent = null;
    if (unsent && unsent.args.org !== args.org && now() >= openUntil) {
      try {
        sent = await exclusive(runFlush);
      } catch { /* a resync problem never fails the caller's own call */ }
    }
    const { res, offline } = await viaRemote(() => remote[name](args));
    if (offline) return unreachable(res);
    if (!res.ok) return res;
    // Removing one record says nothing about an unsent note meant for another place.
    const queued = getQueued(args.scope, args.key);
    if (!queued || queued.args.org === args.org) settle(args.scope, args.key);
    return sent ? reportSync(res, sent) : withSync(res);
  }

  async function enqueue(args) {
    const queued = getQueued(args.scope, args.key);
    const cached = cache.getEntry({ scope: args.scope, key: args.key });
    const base = queued
      ? queued.base_version
      : (Number.isInteger(args.expected_version) ? args.expected_version : (cached ? versionOf(cached) : 0));
    const saved = await cache.write(args);
    if (!saved.ok) return saved;
    const { expected_version: _ignored, ...queuedArgs } = args;
    putQueued({ id: randomUUID(), scope: args.scope, key: args.key, args: queuedArgs, base_version: base, queued_at: new Date().toISOString() });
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
  }

  const methods = {
    list: (args = {}) => read('list', args, {
      mirrorOk: async (res) => {
        mirror(res.entries);
        if (isWholeScope(args, res)) await pruneScope(args.scope, res.entries);
      },
      cacheable: onlyArgs(args, LIST_ARGS),
      fromCache: () => cache.list(args),
      hasAnswer: hasEntries,
    }),

    search: (args = {}) => read('search', args, {
      mirrorOk: (res) => mirror(res.entries),
      cacheable: onlyArgs(args, SEARCH_ARGS) && !args.cursor,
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
        // `missing` names refs as `scope::key`, and keys hold `::` too: match against what was asked.
        const missing = new Set(res.missing || []);
        for (const ref of refs || []) if (missing.has(`${ref.scope}::${ref.key}`)) forget(ref.scope, ref.key);
      },
      fromCache: () => cache.readMany(refs),
      hasAnswer: hasEntries,
    }),

    async write(args = {}) {
      const { res, offline } = await viaRemote(() => remote.write(args));
      if (!offline) {
        if (res.ok) {
          // The remote has the newest word: an older queued copy of this note is
          // moot, when both were meant for the same place. `res.org` says where
          // this one landed.
          const named = getQueued(args.scope, args.key)?.args.org;
          if (named ? named === (args.org ?? res.org) : !args.org) dropQueued(args.scope, args.key);
          try {
            const prev = cache.getEntry({ scope: args.scope, key: args.key });
            const next = { ...prev, scope: args.scope, key: args.key, updated: new Date().toISOString() };
            for (const f of ['value', 'tags', 'source_agent', 'trigger', 'content_type']) {
              if (args[f] !== undefined) next[f] = args[f];
            }
            if (args.attributes !== undefined) next.attributes = mergeAttributes(prev?.attributes, args.attributes);
            if (Number.isInteger(res.version)) next.version = res.version;
            cache.putEntry(next);
          } catch { /* the cache is best-effort */ }
        }
        return res.ok ? withSync(res) : res;
      }

      // `personal` is never queued: the server must record the choice before
      // any later call can rely on it, so a write it did not take just fails.
      if (args.personal) return personalNotQueued;

      // Offline: save it here and queue it. The version the cache last saw is
      // what the resync will insist on, so it can never overwrite a newer note.
      return exclusive(() => enqueue(args));
    },

    // A note removed on the remote must not come back from the cache, or be re-sent from the queue.
    delete: (args = {}) => removal('delete', args),
    archive: (args = {}) => removal('archive', args),

    // What an operator or a test can ask without reading files.
    cacheStatus: () => ({
      dir,
      pending: readOutbox().length,
      conflicts: (() => {
        try { return fs.readdirSync(conflictsDir).length; } catch { return 0; }
      })(),
    }),
  };

  // Everything not overridden (orgs, quota, groom, restore, `mode`, …) is the remote's own.
  return new Proxy(remote, {
    get(target, prop) {
      if (Object.hasOwn(methods, prop)) return methods[prop];
      const v = target[prop];
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}
