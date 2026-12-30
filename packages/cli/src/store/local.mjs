// Local file store: markdown lessons under a store directory (default
// `.lorekit/`). One file per scope+key. Implements the common store contract
// over the filesystem. Zero-dependency (node built-ins only).
//
// A `TwoTierStore` (below) composes two `LocalStore`s — a per-user `home` tier
// and an opt-in per-repo `project` tier — behind the same contract, so callers
// (`core/lessons`, `hook`, `doctor`, `migrate`) keep talking to one interface.
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  serializeEntry, parseEntry, slugify, scopeToDir, extraFields, mergeAttributes, recordFieldsIssue, ATTRIBUTES_MAX_KEYS,
} from './format.mjs';
import { normalizeCreatedAt } from './created-at.mjs';
import { isLive, parseTtlDays, resolveExpiresAt } from './ttl.mjs';
import { seenCountOf, withReadFields, updatedAtOf, versionOf } from './entry-fields.mjs';
import { pickScopeWinner } from '../shared/scope-precedence.mjs';
import { matchesTags } from '../shared/lessons-pure.mjs';
import { rankByPaths } from '../shared/lesson-paths-pure.mjs';

// The shared tail of a path-scoped search, so both store classes answer alike.
function rankPathScoped(entries, { paths, limit, perGlobLimit }) {
  // The hosted tool's page: default 20, at most 100.
  const opts = { limit: Number.isInteger(limit) && limit > 0 ? Math.min(limit, 100) : 20 };
  if (Number.isInteger(perGlobLimit) && perGlobLimit > 0) opts.perGlobLimit = perGlobLimit;
  return rankByPaths(entries, paths, opts);
}

export function createLocalStore(baseDir) {
  return new LocalStore(baseDir);
}

class LocalStore {
  constructor(baseDir) {
    this.baseDir = baseDir;
    this.mode = 'local';
  }

  _dir(scope) {
    return scopeToDir(this.baseDir, scope);
  }

  _files(scope) {
    const dir = this._dir(scope);
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      return [];
    }
    return names.filter((n) => n.endsWith('.md')).map((n) => path.join(dir, n));
  }

  _readAll(scope) {
    const out = [];
    for (const file of this._files(scope)) {
      try {
        const entry = parseEntry(fs.readFileSync(file, 'utf8'));
        if (entry) out.push({ entry, file });
      } catch {
        // Skip an unreadable file rather than fail the whole listing.
      }
    }
    return out;
  }

  _findByKey(scope, key) {
    return this._readAll(scope).find((r) => r.entry.key === key) || null;
  }

  // Every LIVE entry carrying `key`, across every scope in this store — the
  // candidate set for a read that named no scope.
  //
  // Walks the whole tree rather than one scope directory, because `_files`
  // resolves a single scope→directory and there is no directory for "any".
  // That is more IO than a scoped read, which is exactly why a caller that
  // knows its scope should still pass it.
  _findAllByKey(key) {
    const now = new Date();
    return this._walkEntries()
      .map((r) => r.entry)
      .filter((e) => e && e.key === key && e.scope && isLive(e, now));
  }

  // Raw lookup by scope+key — returns the stored entry regardless of archived
  // state (unlike read(), which hides archived). Synchronous; used by migrate
  // to classify ADD / UPDATE / NOOP without reviving archived entries.
  getEntry({ scope, key } = {}) {
    const found = this._findByKey(scope, key);
    return found ? found.entry : null;
  }

  // list({ scope, tags, limit }) → { ok, entries } — newest-first, tag-filtered,
  // archived hidden, expired hidden (lazily, mirroring the remote read paths).
  // `tags_mode` defaults to `all` here — what this store has always done with
  // `tags`, and what `search()` below relies on. The read commands pass the
  // mode explicitly (`any` unless told otherwise), matching the hosted list.
  async list({ scope, tags, tags_mode = 'all', limit, key_prefix } = {}) {
    const now = new Date();
    // As `GET /memories?key_prefix=` reads it: trimmed, any letter case, literal.
    const prefix = key_prefix?.trim().toLowerCase();
    // No scope lists every scope, as the hosted `memory.list` does.
    let rows = (scope ? this._readAll(scope) : this._walkEntries())
      .map((r) => r.entry)
      .filter((e) => (scope || e.scope) && isLive(e, now) && (!prefix || String(e.key).toLowerCase().startsWith(prefix)));
    if (Array.isArray(tags) && tags.length) {
      rows = rows.filter((e) => matchesTags(e.tags, tags, tags_mode));
    }
    rows.sort((a, b) => String(b.updated || '').localeCompare(String(a.updated || '')));
    if (limit) rows = rows.slice(0, limit);
    // The same additive projection the remote store applies, so a caller that
    // ranks entries never has to ask which store produced them.
    return { ok: true, entries: rows.map(projectEntry) };
  }

  // read({ scope, key }) → { ok, entry } — null when absent, archived, or expired.
  //
  // `scope` is OPTIONAL. Without one the key is resolved across every scope in
  // this store and the winner picked by the shared `scope-precedence` rule —
  // the SAME rule the hosted MCP and REST surfaces apply, so `lorekit show
  // <key>` offline and `memory.read { key }` online cannot resolve the same key
  // to different lessons.
  //
  // A found entry carries `superseded_by` (00120) when any live record in this
  // store names it in `supersedes` — see `attachSupersededBy`.
  async read({ scope, key } = {}) {
    const entry = this._read({ scope, key });
    return { ok: true, entry: entry ? attachSupersededBy([entry], [this])[0] : null };
  }

  // `read` without the `superseded_by` lookup, so `TwoTierStore` can resolve
  // the entry per tier and look successors up once, across both tiers.
  _read({ scope, key } = {}) {
    if (!scope) return this._readUnscoped(key);
    const found = this._findByKey(scope, key);
    return found && isLive(found.entry) ? projectEntry(found.entry) : null;
  }

  // The unscoped half of `read`, split out so `TwoTierStore` can reuse the
  // candidate gathering without re-deciding the precedence rule.
  _readUnscoped(key) {
    const winner = pickScopeWinner(this._findAllByKey(key).map(scopeCandidate));
    return winner ? projectEntry(winner.entry) : null;
  }

  // readMany(refs) → { ok, entries, missing } — batch lookup for an array of
  // `{ scope, key }` refs, mirroring the REST/MCP batch read's shape: found
  // entries in `entries` (same projection `read()` applies), unresolved refs
  // (absent, archived, or expired) reported as `scope::key` strings in
  // `missing` rather than silently dropped. A thin loop over `_findByKey` —
  // this store has no query engine to batch against, so there is no cheaper
  // shape than one lookup per ref.
  async readMany(refs = []) {
    const entries = [];
    const missing = [];
    for (const { scope, key } of refs) {
      const found = this._findByKey(scope, key);
      if (found && isLive(found.entry)) {
        entries.push(projectEntry(found.entry));
      } else {
        missing.push(`${scope}::${key}`);
      }
    }
    return { ok: true, entries: attachSupersededBy(entries, [this]), missing };
  }

  // write(...) → { ok, entry } — upsert by scope+key. Preserves `created` and
  // refreshes `updated`; writing an archived key revives it.
  //
  // `created_at` is an optional ISO 8601 override for migrating a pre-existing
  // memory (mirrors the hosted memory.write param). It applies only when the
  // entry is first created — on both `created` and `updated`, so a migrated
  // memory is dated by its original time everywhere — and is ignored for an
  // existing key (a creation date never moves). Returns { ok:false, error } on
  // an invalid or future-dated value rather than throwing, matching the store
  // contract's error surfacing.
  async write({
    scope, key, value, tags, source_agent, trigger, created_at, ttl_days, clear_ttl,
    origin_repo, origin_branch, origin_commit, origin_pr, kind, host,
    attributes, content_type, supersedes, expected_version, edit, _resolved,
  } = {}) {
    const now = new Date().toISOString();
    const existing = this._findByKey(scope, key);
    // Record extensions keep their stored value when omitted, like origin
    // below; attributes MERGE. The effective content type is checked against
    // the value even when only the value changed, as the hosted CHECK is.
    // Normalised as the server normalises: a content type is matched lowercase
    // and a supersedes id is stored lowercase.
    // A write to an ARCHIVED key starts a fresh record on the server (every
    // conflict target is partial on `archived_at is null`), so the record
    // extensions start empty here too rather than inheriting the archived ones.
    const live = existing && !existing.entry.archived_at ? existing.entry : null;
    // A non-string is an error here as on the server (`parseRecordFields`),
    // never silently dropped: `supersedes: 42` must not succeed offline only
    // to fail remotely.
    if (content_type != null && content_type !== '' && typeof content_type !== 'string') {
      return { ok: false, error: 'content_type must be a string' };
    }
    if (supersedes != null && supersedes !== '' && typeof supersedes !== 'string') {
      return { ok: false, error: `supersedes must be a memory id (uuid): ${String(supersedes)}` };
    }
    const contentType = (typeof content_type === 'string' && content_type.trim()
      ? content_type.trim().toLowerCase()
      : null) ?? live?.content_type ?? null;
    const supersedesId = typeof supersedes === 'string' && supersedes.trim()
      ? supersedes.trim().toLowerCase()
      : null;
    const mergedAttributes = mergeAttributes(live?.attributes, attributes);
    const issue = recordFieldsIssue({ attributes, content_type: contentType, supersedes: supersedesId, value })
      ?? (Object.keys(mergedAttributes).length > ATTRIBUTES_MAX_KEYS
        ? `attributes must have <= ${ATTRIBUTES_MAX_KEYS} keys`
        : null)
      ?? (supersedesId && supersedesId === live?.id ? 'a memory cannot supersede itself' : null);
    if (issue) return { ok: false, error: issue };
    // The record a READ resolves for this scope+key — what the caller last saw.
    // Standalone, that is this store's own copy when it is live. Under a
    // TwoTierStore the caller passes `_resolved` (internal): the two-tier
    // read's answer, which can be the OTHER tier's copy when this tier holds
    // none (a home record seen through an active project tier).
    const visible = _resolved !== undefined
      ? _resolved
      : (live && isLive(live) ? live : null);
    // Optimistic concurrency (00120), the local twin of the hosted check in
    // `memory_write`: the write lands only when the record is still at the
    // version the caller last read, and `0` means "must not exist yet". The
    // check is against the record a read resolves, so it uses the same
    // liveness reads do: an archived OR expired record is not read, so like
    // the server it counts as absent (version 0).
    // Omitted → no check, exactly as before.
    if (expected_version != null) {
      if (!Number.isInteger(expected_version) || expected_version < 0) {
        return { ok: false, error: 'expected_version must be a non-negative integer' };
      }
      const current = visible ? versionOf(visible) : 0;
      if (expected_version !== current) {
        return {
          ok: false,
          code: 'version_conflict',
          current_version: current,
          error: `version_conflict: expected_version ${expected_version} does not match the stored version ${current}`
            + `${current === 0 ? ' (the memory does not exist)' : ''}. Re-read the memory, then retry with its current version.`,
        };
      }
    }
    // A maintenance edit (00126), the local twin of `memory_write(p_edit)`: it
    // changes this store's LIVE copy and never creates one, so a key that is
    // absent, archived, or expired here is refused, exactly as on the server.
    const editTarget = live && isLive(live) ? live : null;
    if (edit && !editTarget) {
      return {
        ok: false,
        code: 'not_found',
        error: `memory_not_found: no live memory ${scope}::${key} to edit. An edit only changes an existing memory; write without edit to create it.`,
      };
    }
    let override, expires_at;
    try {
      override = normalizeCreatedAt(created_at);
      // A write that passed expected_version against an EXPIRED copy revives
      // it in place; naming no TTL would keep the past expires_at, leaving the
      // record hidden and purgeable. Clear it, as the hosted memory_write does
      // (00120) — what a fresh record with no TTL gets.
      const revivesExpired = expected_version != null && live != null && !isLive(live)
        && parseTtlDays(ttl_days) == null;
      expires_at = resolveExpiresAt({
        clearTtl: clear_ttl || revivesExpired, ttlDays: ttl_days, now, current: existing?.entry.expires_at,
      });
    } catch (e) {
      return { ok: false, error: e.message };
    }
    const dir = this._dir(scope);
    fs.mkdirSync(dir, { recursive: true });
    const created = existing ? existing.entry.created || now : override || now;
    // An edit keeps the stored tags when it names none; a plain write replaces them.
    const nextTags = Array.isArray(tags) ? tags : (edit ? (editTarget.tags ?? []) : []);
    const nextValue = value == null ? '' : String(value);
    const nextSupersedes = supersedesId ?? live?.supersedes ?? null;
    const entry = {
      // Fields this version does not know survive the rewrite (lossless).
      ...extraFields(existing?.entry),
      scope,
      key,
      tags: nextTags,
      source_agent: source_agent || (edit ? editTarget.source_agent ?? null : null),
      trigger: trigger || (edit ? editTarget.trigger ?? null : null),
      // Provenance keeps the last KNOWN value per field, mirroring the hosted
      // memory_write upsert: a write that does not know a field must not erase
      // what a previous write recorded.
      origin_repo: origin_repo ?? existing?.entry.origin_repo ?? null,
      origin_branch: origin_branch ?? existing?.entry.origin_branch ?? null,
      origin_commit: origin_commit ?? existing?.entry.origin_commit ?? null,
      origin_pr: origin_pr ?? existing?.entry.origin_pr ?? null,
      // Taxonomy, same last-known-wins provenance as origin above: an
      // omitted --kind/--host on a re-write must not erase a prior value.
      kind: kind ?? existing?.entry.kind ?? null,
      host: host ?? existing?.entry.host ?? null,
      created,
      updated: existing ? now : override || now,
      archived_at: null,
      expires_at,
      // Recurrence, counted the way the hosted `memory_write` RPC counts it
      // (migration 00059): a write against a key this store already holds IS
      // the next sighting. `seenCountOf` floors an absent/hand-edited value to
      // 0, so a file written before this column existed resumes at 1 on its
      // next write rather than throwing or restarting the tally at 2.
      //
      // Reviving an ARCHIVED entry restarts at 1, matching the hosted RPC.
      // The two stores get there differently — every conflict predicate on
      // `memories` is partial on `archived_at is null`, so the server INSERTS a
      // fresh row, while this store revives the file in place (see the docblock
      // above) — but the count means the same thing on both: the lesson was
      // retired and is being learned again, not seen once more.
      //
      // An EDIT (00126) is not a sighting: the count stays as stored.
      seen_count: edit
        ? seenCountOf(editTarget)
        : existing && !existing.entry.archived_at
          ? seenCountOf(existing.entry) + 1
          : 1,
      // Identity: minted once, then kept, so a reference by id survives every
      // rewrite. A revive of an archived key is a NEW record, as on the server
      // (which inserts a fresh row), so it gets a new id and can supersede the
      // archived one.
      id: live?.id || randomUUID(),
      attributes: mergedAttributes,
      content_type: contentType,
      supersedes: nextSupersedes,
      // Version (00120), bumped under the hosted trigger's rule: only a change
      // a reader can see counts. A first write — or a revive of an archived
      // key, which the server inserts as a fresh row — starts at 1.
      //
      // An EXPIRED copy here still counts on (it is the same record, as the
      // server updates the expired row in place and its trigger continues
      // the count) even though the expected_version check above saw it as 0.
      //
      // With no copy in this tier, the count continues from the record the
      // two-tier read resolved: this write's copy will SHADOW that one (the
      // project tier shadows home), so a reader that saw version 2 next sees
      // 2 (identical content) or 3, never a reset to 1.
      //
      // With BOTH — an expired copy here and a live one resolved from the
      // other tier — it continues from the HIGHER of the two, so the version a
      // reader sees never goes backwards (an expired project copy at 2 under a
      // live home copy at 5 writes 6, not 3). Content is compared against what
      // the reader saw.
      version: (live || visible)
        ? Math.max(live ? versionOf(live) : 0, visible ? versionOf(visible) : 0)
          + (contentChanged(visible ?? live, {
            value: nextValue, content_type: contentType, attributes: mergedAttributes,
            tags: nextTags, supersedes: supersedesId,
          }) ? 1 : 0)
        : 1,
      value: nextValue,
    };
    const file = existing ? existing.file : this._freshPath(dir, key);
    fs.writeFileSync(file, serializeEntry(entry));
    return { ok: true, entry };
  }

  // putEntry(entry) — verbatim upsert by scope+key. Unlike write(), it does NOT
  // synthesize timestamps or clear archived_at: every field of the given entry
  // is preserved as-is. This is the lossless primitive migrate uses to relocate
  // a store (including archived entries) idempotently.
  async putEntry(entry = {}) {
    const scope = entry.scope;
    const dir = this._dir(scope);
    fs.mkdirSync(dir, { recursive: true });
    const now = new Date().toISOString();
    const existing = this._findByKey(scope, entry.key);
    const full = {
      ...extraFields(entry),
      scope,
      key: entry.key,
      tags: Array.isArray(entry.tags) ? entry.tags : [],
      source_agent: entry.source_agent ?? null,
      trigger: entry.trigger ?? null,
      origin_repo: entry.origin_repo ?? null,
      origin_branch: entry.origin_branch ?? null,
      origin_commit: entry.origin_commit ?? null,
      origin_pr: entry.origin_pr ?? null,
      kind: entry.kind ?? null,
      host: entry.host ?? null,
      created: entry.created ?? now,
      updated: entry.updated ?? now,
      archived_at: entry.archived_at ?? null,
      expires_at: entry.expires_at ?? null,
      // Verbatim, like every field here: migrate relocates a store, it does not
      // re-sight its lessons, so a relocated entry must keep the count it had.
      // An entry that never carried one lands as null and reads back as 0.
      seen_count: entry.seen_count ?? null,
      // Verbatim too; an entry from before ids existed gets one here, and a
      // relocated entry that already had one keeps it.
      id: entry.id || existing?.entry.id || randomUUID(),
      attributes: entry.attributes ?? {},
      content_type: entry.content_type ?? null,
      supersedes: entry.supersedes ?? null,
      // Verbatim: a relocated record keeps its version. One that never carried
      // one lands as null and reads back as 1.
      version: entry.version ?? null,
      value: entry.value == null ? '' : String(entry.value),
    };
    const file = existing ? existing.file : this._freshPath(dir, entry.key);
    fs.writeFileSync(file, serializeEntry(full));
    return { ok: true, entry: full };
  }

  _freshPath(dir, key) {
    const base = slugify(key);
    let name = `${base}.md`;
    let i = 2;
    while (fs.existsSync(path.join(dir, name))) name = `${base}-${i++}.md`;
    return path.join(dir, name);
  }

  // delete({ scope, key, force }) — force removes the file; soft-delete archives.
  async delete({ scope, key, force } = {}) {
    const found = this._findByKey(scope, key);
    if (!found) return { ok: true, deleted: false };
    if (force) {
      try {
        fs.unlinkSync(found.file);
      } catch {
        // Already gone — treat as deleted.
      }
      return { ok: true, deleted: true };
    }
    return this.archive({ scope, key });
  }

  async archive({ scope, key } = {}) {
    return this._setArchived(scope, key, new Date().toISOString());
  }

  async restore({ scope, key } = {}) {
    return this._setArchived(scope, key, null);
  }

  _setArchived(scope, key, ts) {
    const found = this._findByKey(scope, key);
    if (!found) return { ok: true, archived: false };
    const entry = { ...found.entry, archived_at: ts, updated: new Date().toISOString() };
    fs.writeFileSync(found.file, serializeEntry(entry));
    return { ok: true, archived: ts != null, entry };
  }

  // search({ q, scopes, tags }) → { ok, entries } — keyword over key/tags/body.
  // `q` is a single needle (string) OR a list of needles (string[]); a list
  // matches an entry when ANY needle is a substring (OR semantics). Either way
  // this walks each scope EXACTLY ONCE — the failure hook passes all its terms
  // in one call rather than one call per term, so N terms no longer re-read the
  // store N times. An empty query (or empty list) returns everything, unchanged.
  // `walkLimit` bounds the walk for hot-path callers (the per-prompt hook): a
  // local search re-reads every scope's files synchronously, which the remote
  // `timeoutMs` cannot bound, so an unbounded store would stall the prompt.
  // Once `walkLimit` matches are collected the walk stops — later scopes in
  // `scopes` are skipped entirely. Scopes are visited most-specific-first, so
  // the retained matches are the nearest-scope ones, consistent with this
  // store's precedence. Omitted → unbounded, exactly as before. Named
  // `walkLimit`, NOT `limit`, so it is local-only: `RemoteStore.search` reads
  // `limit` (→ `body.limit`) and a shared name would truncate the remote hit
  // set pre-ranking, which the per-prompt caller must not do.
  //
  // `paths` (the changed repo paths) keeps only lessons whose `@<glob>` key
  // suffix covers one, most specific first, capped by `limit` and
  // `perGlobLimit` — the same answer the hosted `memory.search` gives
  // (`lesson-paths-pure.mjs`). It needs every match to rank, so it ignores
  // `walkLimit`.
  async search({ q, scopes, tags, walkLimit, paths, limit, perGlobLimit } = {}) {
    const needles = (Array.isArray(q) ? q : [q])
      .map((n) => String(n || '').toLowerCase())
      .filter(Boolean);
    const matchAll = needles.length === 0;
    const pathScoped = Array.isArray(paths) && paths.length > 0;
    const cap = !pathScoped && Number.isInteger(walkLimit) && walkLimit > 0 ? walkLimit : Infinity;
    const out = [];
    for (const scope of scopes || []) {
      if (out.length >= cap) break;
      const { entries } = await this.list({ scope, tags });
      for (const e of entries) {
        const hay = `${e.key}\n${(e.tags || []).join(' ')}\n${e.value || ''}`.toLowerCase();
        if (matchAll || needles.some((n) => hay.includes(n))) {
          out.push(e);
          if (out.length >= cap) break;
        }
      }
    }
    if (pathScoped) return { ok: true, entries: rankPathScoped(out, { paths, limit, perGlobLimit }) };
    return { ok: true, entries: out };
  }

  // Total non-archived entries across the given scopes (doctor uses this).
  async count(scopes) {
    let n = 0;
    for (const scope of scopes || []) n += (await this.list({ scope })).entries.length;
    return n;
  }

  // Recursively collect every parsed entry under baseDir, across ALL scopes —
  // the primitive `listScopes()` builds on. Best-effort: a missing base dir or
  // an unreadable file is skipped, never thrown. Reads each file's frontmatter
  // (the authoritative scope string) rather than the directory it sits in.
  _walkEntries() {
    const out = [];
    const walk = (dir) => {
      let dirents;
      try {
        dirents = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return; // missing / unreadable directory — nothing to enumerate here
      }
      for (const d of dirents) {
        const full = path.join(dir, d.name);
        if (d.isDirectory()) {
          // `<home>/cache/` mirrors hosted records (cached.mjs), not local lore.
          if (dir === this.baseDir && d.name === 'cache') continue;
          walk(full);
        } else if (d.isFile() && d.name.endsWith('.md')) {
          try {
            const entry = parseEntry(fs.readFileSync(full, 'utf8'));
            if (entry) out.push({ entry, file: full });
          } catch {
            // Skip an unreadable file rather than fail the whole enumeration.
          }
        }
      }
    };
    walk(this.baseDir);
    return out;
  }

  // Enumerate every distinct scope present on disk with its non-archived lesson
  // count — a STORE-WIDE inventory, independent of any current directory (unlike
  // list/count, which take an explicit scope set). The scope of each lesson is
  // read from its frontmatter `scope` field, so the reconstructed scope string
  // is EXACT — never reverse-mapped from the on-disk directory layout, which is
  // lossy for `project::{name}` (stored by basename only). Returns
  // `[{ scope, count }]`, unsorted.
  async listScopes() {
    const now = new Date();
    const counts = new Map();
    for (const { entry } of this._walkEntries()) {
      if (!entry.scope || !isLive(entry, now)) continue;
      counts.set(entry.scope, (counts.get(entry.scope) || 0) + 1);
    }
    return [...counts.entries()].map(([scope, count]) => ({ scope, count }));
  }
}

/**
 * Project a stored entry into the `{ scope, updated_at }` shape
 * `scope-precedence` compares, keeping the entry itself alongside so the winner
 * can be returned without a second lookup.
 *
 * `updatedAtOf` is what maps the local `updated` spelling onto the `updated_at`
 * the shared rule expects — without it every local candidate would compare as
 * having no timestamp and the tie-break would collapse to scope-ascending.
 */
function scopeCandidate(entry) {
  return { scope: entry.scope, updated_at: updatedAtOf(entry), entry };
}

// The read projection every local read applies: the shared `withReadFields`,
// plus the record's `version` resolved through `versionOf`, so a file written
// before the column existed reads as version 1 rather than as no version.
function projectEntry(entry) {
  return withReadFields({ ...entry, version: versionOf(entry) });
}

// Did a write change what a reader reads? The local twin of the hosted
// `memories_bump_version` trigger (00120): value, content_type (null and
// text/markdown are the same type), attributes, tags, or a NEW non-null
// supersedes link. TTL, provenance, taxonomy and the sighting count do not.
// `next.supersedes` is the link the write named, null when it named none.
function contentChanged(prev, next) {
  if (String(prev.value ?? '') !== next.value) return true;
  if ((prev.content_type || 'text/markdown') !== (next.content_type || 'text/markdown')) return true;
  if (canonicalJson(prev.attributes ?? {}) !== canonicalJson(next.attributes ?? {})) return true;
  if (JSON.stringify(Array.isArray(prev.tags) ? prev.tags : []) !== JSON.stringify(next.tags)) return true;
  return next.supersedes != null && next.supersedes !== (prev.supersedes ?? null);
}

// JSON with object keys sorted, so two attribute maps that differ only in key
// order compare equal — jsonb equality, which the server's trigger relies on.
function canonicalJson(v) {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v);
}

/**
 * Attach `superseded_by` (00120) to each entry: the ids of the LIVE records,
 * across `stores`, whose `supersedes` names the entry's id — newest first.
 * Never stored, computed on read like the hosted field, and omitted when empty
 * (as the server omits it). One walk per store for the whole batch, never one
 * per entry. Only `read`/`readMany` call this: `list`/`search` would pay a
 * whole-tree walk on the hook hot path for a field nobody there reads.
 */
function attachSupersededBy(entries, stores) {
  const ids = new Set(entries.map((e) => e && e.id).filter((id) => typeof id === 'string' && id));
  if (ids.size === 0) return entries;
  const now = new Date();
  const seen = new Set();
  const successors = [];
  for (const store of stores) {
    for (const { entry } of store._walkEntries()) {
      if (!entry || !entry.id || seen.has(entry.id)) continue;
      if (!ids.has(entry.supersedes) || !isLive(entry, now)) continue;
      seen.add(entry.id);
      successors.push(entry);
    }
  }
  if (successors.length === 0) return entries;
  successors.sort((a, b) => String(b.updated || '').localeCompare(String(a.updated || '')));
  const byTarget = new Map();
  for (const s of successors) {
    if (!byTarget.has(s.supersedes)) byTarget.set(s.supersedes, []);
    byTarget.get(s.supersedes).push(s.id);
  }
  return entries.map((e) => (e && byTarget.has(e.id) ? { ...e, superseded_by: byTarget.get(e.id) } : e));
}

// A scope string is global when its type segment is `global`.
function isGlobalScope(scope) {
  return String(scope).split('::')[0] === 'global';
}

// Union two entry lists, keyed by `keyFn`. The first list (winners) shadows the
// second (losers) on a key collision — so passing the project tier first makes
// the closer scope win, mirroring the remote narrow→broad merge in fetchLessons.
function mergeByKey(winners, losers, keyFn) {
  const seen = new Set();
  const out = [];
  for (const list of [winners, losers]) {
    for (const e of list) {
      const k = keyFn(e);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(e);
    }
  }
  return out;
}

export function createTwoTierStore({ home, project } = {}) {
  return new TwoTierStore({ home, project });
}

// Two-tier local store: a per-user `home` tier (always available) and an opt-in
// per-repo `project` tier (active only when its directory exists). Presents the
// same contract as a single LocalStore:
//   - reads (list / read / search) union both tiers, project shadowing home;
//   - writes route by scope — global → home, everything else → project when
//     opted-in, else home;
//   - delete / archive / restore act on the tier that holds the visible entry
//     (project first, then home).
class TwoTierStore {
  constructor({ home, project } = {}) {
    this.mode = 'local';
    this.homeDir = home;
    this.projectDir = project || null;
    this.home = new LocalStore(home);
    this.project = this.projectDir ? new LocalStore(this.projectDir) : null;
  }

  // The project tier is opted-in when its directory exists (checked live, so a
  // freshly-created `.lorekit/` or a migrate --to project takes effect at once).
  projectActive() {
    return Boolean(this.project && this.projectDir && fs.existsSync(this.projectDir));
  }

  // The LocalStore a write for `scope` should target.
  tierFor(scope) {
    if (isGlobalScope(scope)) return this.home;
    return this.projectActive() ? this.project : this.home;
  }

  // Tags are matched AFTER the tiers merge, never per tier: filtering each
  // tier first would let a home copy through whenever the project copy that
  // shadows it fails the filter — listing a stale lesson the unfiltered view
  // hides. `tags_mode` defaults to `all`, LocalStore.list's own default.
  async list({ scope, tags, tags_mode = 'all', limit, key_prefix } = {}) {
    const homeRes = await this.home.list({ scope, key_prefix });
    const projRes = this.projectActive() ? await this.project.list({ scope, key_prefix }) : { entries: [] };
    // Project shadows home within one scope, never across scopes.
    let merged = mergeByKey(projRes.entries, homeRes.entries, (e) => JSON.stringify([e.scope, e.key]));
    if (Array.isArray(tags) && tags.length) {
      merged = merged.filter((e) => matchesTags(e.tags, tags, tags_mode));
    }
    merged.sort((a, b) => String(b.updated || '').localeCompare(String(a.updated || '')));
    return { ok: true, entries: limit ? merged.slice(0, limit) : merged };
  }

  async read({ scope, key } = {}) {
    // Unscoped: precedence has to be decided over BOTH tiers at once, not tier
    // by tier. Asking the project tier first and taking any hit would let a
    // `global` lesson in the project tier beat a `repo::…` one in the home
    // tier — tier order standing in for scope precedence, which is not what it
    // means. Within ONE scope the project tier still shadows home, exactly as
    // the scoped path below does.
    if (!scope) {
      const tiers = this.projectActive() ? [this.project, this.home] : [this.home];
      const byScope = new Map();
      for (const tier of tiers) {
        for (const entry of tier._findAllByKey(key)) {
          if (!byScope.has(entry.scope)) byScope.set(entry.scope, entry);
        }
      }
      const winner = pickScopeWinner([...byScope.values()].map(scopeCandidate));
      const entry = winner ? projectEntry(winner.entry) : null;
      return { ok: true, entry: entry ? attachSupersededBy([entry], this._tiers())[0] : null };
    }
    const entry = this._read({ scope, key });
    return { ok: true, entry: entry ? attachSupersededBy([entry], this._tiers())[0] : null };
  }

  // The tiers a read can see, project first.
  _tiers() {
    return this.projectActive() ? [this.project, this.home] : [this.home];
  }

  // A scoped read without the successor lookup: project shadows home.
  _read({ scope, key } = {}) {
    if (this.projectActive()) {
      const entry = this.project._read({ scope, key });
      if (entry) return entry;
    }
    return this.home._read({ scope, key });
  }

  // readMany(refs) → { ok, entries, missing } — per-ref `read()`, so the same
  // project-shadows-home precedence applies to every ref individually rather
  // than to the batch as a whole.
  async readMany(refs = []) {
    const entries = [];
    const missing = [];
    for (const { scope, key } of refs) {
      const entry = scope ? this._read({ scope, key }) : (await this.read({ scope, key })).entry;
      if (entry) entries.push(entry);
      else missing.push(`${scope}::${key}`);
    }
    return { ok: true, entries: attachSupersededBy(entries, this._tiers()), missing };
  }

  // The expected_version check (00120) is against the record a two-tier READ
  // resolves — project shadows home — not only the target tier's copy: with a
  // project tier active and the key held only in home, a reader saw the home
  // version, and a write naming it must land (in the project tier, where it
  // then shadows home and continues that version). See LocalStore.write.
  async write(args = {}) {
    const resolved = args.key == null ? null : this._read({ scope: args.scope, key: args.key });
    // An edit (00126) changes the copy a read resolves IN PLACE, in the tier
    // that holds it: the project tier when it has a live copy, else home. It
    // never creates a project copy that shadows home (that would be a new
    // record, which an edit must not make).
    if (args.edit) {
      const p = this.projectActive() ? this.project._findByKey(args.scope, args.key) : null;
      const tier = p && !p.entry.archived_at && isLive(p.entry) ? this.project : this.home;
      return tier.write({ ...args, _resolved: resolved });
    }
    return this.tierFor(args.scope).write({ ...args, _resolved: resolved });
  }

  async putEntry(entry = {}) {
    return this.tierFor(entry.scope).putEntry(entry);
  }

  async delete({ scope, key, force } = {}) {
    if (this.projectActive()) {
      const r = await this.project.delete({ scope, key, force });
      if (r.deleted || r.archived) return r;
    }
    return this.home.delete({ scope, key, force });
  }

  async archive({ scope, key } = {}) {
    if (this.projectActive()) {
      const r = await this.project.archive({ scope, key });
      if (r.entry) return r;
    }
    return this.home.archive({ scope, key });
  }

  async restore({ scope, key } = {}) {
    if (this.projectActive()) {
      const r = await this.project.restore({ scope, key });
      if (r.entry) return r;
    }
    return this.home.restore({ scope, key });
  }

  async search({ q, scopes, tags, walkLimit, paths, limit, perGlobLimit } = {}) {
    const id = (e) => `${e.scope}\x00${e.key}`;
    const homeRes = await this.home.search({ q, scopes, tags, walkLimit });
    const projRes = this.projectActive()
      ? await this.project.search({ q, scopes, tags, walkLimit })
      : { entries: [] };
    const merged = mergeByKey(projRes.entries, homeRes.entries, id);
    // Ranking decides over BOTH tiers at once, so it runs on the merged set; a
    // `walkLimit` budget never applies to it (see LocalStore.search).
    if (Array.isArray(paths) && paths.length > 0) {
      return { ok: true, entries: rankPathScoped(merged, { paths, limit, perGlobLimit }) };
    }
    if (!Number.isInteger(walkLimit) || walkLimit <= 0) return { ok: true, entries: merged };

    // Each tier is walked under its OWN `walkLimit` (that bound exists to stop
    // an unbounded synchronous file walk on the per-prompt hot path, so it has
    // to stay per-tier). Slicing the project-first merge to `walkLimit` would
    // then starve the home tier outright: a project tier that fills its own
    // budget occupies every slot, and no home-tier lesson survives to reach
    // `rankLessons`. Split the budget instead — each tier is guaranteed its
    // half, and whatever the other tier leaves unused is handed straight back,
    // so a single populated tier still fills the cap exactly as before.
    const projectIds = new Set(projRes.entries.map(id));
    const fromProject = merged.filter((e) => projectIds.has(id(e)));
    const fromHome = merged.filter((e) => !projectIds.has(id(e)));
    const projectTake = Math.min(
      fromProject.length,
      Math.max(Math.ceil(walkLimit / 2), walkLimit - fromHome.length),
    );
    return {
      ok: true,
      entries: [...fromProject.slice(0, projectTake), ...fromHome.slice(0, walkLimit - projectTake)],
    };
  }

  // Merged, de-duplicated non-archived count across the given scopes.
  async count(scopes) {
    let n = 0;
    for (const scope of scopes || []) n += (await this.list({ scope })).entries.length;
    return n;
  }

  // Store-wide scope inventory across both tiers, de-duplicated by scope+key so
  // a lesson present in both tiers is counted once — project shadows home, the
  // same first-wins merge `list()` uses. Returns `[{ scope, count }]`, unsorted.
  async listScopes() {
    const now = new Date();
    const seen = new Set(); // `${scope}\x00${key}` — dedup across tiers
    const counts = new Map();
    const tiers = this.projectActive() ? [this.project, this.home] : [this.home];
    for (const tier of tiers) {
      for (const { entry } of tier._walkEntries()) {
        if (!entry.scope || !isLive(entry, now)) continue;
        const id = `${entry.scope}\x00${entry.key ?? ''}`;
        if (seen.has(id)) continue;
        seen.add(id);
        counts.set(entry.scope, (counts.get(entry.scope) || 0) + 1);
      }
    }
    return [...counts.entries()].map(([scope, count]) => ({ scope, count }));
  }
}
