// The read-through cache and offline outbox over the hosted store
// (src/store/cached.mjs): reads fall back to the last copy during an outage,
// offline writes queue and replay with the version they were based on, and the
// remote always wins a conflict without losing the offline note.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRemoteStore } from '../src/store/remote.mjs';
import { createCachedStore, cacheDirFor, BREAKER_FAILURES, BREAKER_MS } from '../src/store/cached.mjs';
import { createStore } from '../src/store/index.mjs';
import { resolveControl } from '../src/shared/control.mjs';

const ENDPOINT = 'https://example.supabase.co/functions/v1/mcp';
const SCOPE = 'project::reaper-mcp';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lk-cache-'));

const row = (key, value, version = 1) => ({
  scope: SCOPE, key, value, tags: [], version, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-02T00:00:00Z',
});

// A scripted hosted store: `handler({ method, url, body })` answers, or returns
// 'down' to fail like an unreachable network, or { status, body } for an HTTP answer.
async function withHosted(handler, fn) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const call = { url: String(url), method: init?.method ?? 'GET', body: init?.body ? JSON.parse(init.body) : undefined };
    calls.push(call);
    const answer = handler(call, calls);
    if (answer === 'down') throw new Error('fetch failed');
    const { status = 200, body = {} } = answer;
    return {
      ok: status < 300,
      status,
      statusText: 'x',
      headers: { get: () => null },
      async text() { return JSON.stringify(body); },
    };
  };
  try {
    return await fn(calls);
  } finally {
    globalThis.fetch = original;
  }
}

function make(dir = tmp()) {
  const remote = createRemoteStore({ endpoint: ENDPOINT, token: 'lk_rw_test' });
  const clock = { t: 1_000 };
  const store = createCachedStore(remote, { dir, now: () => clock.t });
  // LoreKit comes back: time passes until the outage breaker has closed.
  const recover = () => { clock.t += BREAKER_MS + 1; };
  return { store, dir, recover };
}

test('a read during an outage answers from the last copy, marked stale', async () => {
  const { store } = make();
  let down = false;
  await withHosted(() => (down ? 'down' : { body: { entries: [row('plugins::a', 'Pro-Q notes')] } }), async () => {
    const live = await store.list({ scope: SCOPE });
    assert.equal(live.stale, undefined);
    assert.equal(live.entries[0].value, 'Pro-Q notes');
    down = true;
    const out = await store.list({ scope: SCOPE });
    assert.equal(out.ok, true);
    assert.equal(out.stale, true);
    assert.equal(out.source, 'cache');
    assert.equal(out.entries[0].value, 'Pro-Q notes');
    const one = await store.read({ scope: SCOPE, key: 'plugins::a' });
    assert.equal(one.entry.value, 'Pro-Q notes');
    assert.equal(one.stale, true);
  });
});

test('an outage with nothing cached for the request is an error, not an empty answer', async () => {
  const { store } = make();
  await withHosted(() => 'down', async () => {
    const out = await store.list({ scope: SCOPE });
    assert.equal(out.ok, false);
    assert.ok(out.networkError);
  });
});

test('a 5xx is an outage but a 4xx is the caller\'s mistake and never read from the cache', async () => {
  const { store } = make();
  let status = 200;
  await withHosted(() => (status === 200 ? { body: { entries: [row('k', 'v')] } } : { status, body: { error: 'x' } }), async () => {
    await store.list({ scope: SCOPE });
    status = 503;
    assert.equal((await store.list({ scope: SCOPE })).stale, true);
    status = 400;
    const bad = await store.list({ scope: SCOPE });
    assert.equal(bad.ok, false);
    assert.equal(bad.stale, undefined);
  });
});

test('a note deleted on the remote leaves the cache the next time its scope is listed in full', async () => {
  const { store } = make();
  let entries = [row('a', '1'), row('b', '2')];
  let down = false;
  await withHosted(() => (down ? 'down' : { body: { entries } }), async () => {
    await store.list({ scope: SCOPE });
    entries = [row('a', '1')];
    await store.list({ scope: SCOPE });
    down = true;
    const out = await store.list({ scope: SCOPE });
    assert.deepEqual(out.entries.map((e) => e.key), ['a']);
  });
});

test('an offline write is saved, queued, and replayed with the version it was based on', async () => {
  const { store, dir, recover } = make();
  let down = false;
  const writes = [];
  await withHosted((call) => {
    if (down) return 'down';
    if (call.method === 'POST') { writes.push(call.body); return { body: { id: 'x', version: 4 } }; }
    return { body: { entries: [row('lesson', 'old', 3)] } };
  }, async () => {
    await store.list({ scope: SCOPE }); // the cache now holds lesson at version 3
    down = true;
    const w = await store.write({ scope: SCOPE, key: 'lesson', value: 'new' });
    assert.equal(w.ok, true);
    assert.equal(w.queued, true);
    assert.equal(store.cacheStatus().pending, 1);
    // The offline note is what a read sees in the meantime.
    assert.equal((await store.read({ scope: SCOPE, key: 'lesson' })).entry.value, 'new');

    down = false;
    recover();
    const next = await store.read({ scope: SCOPE, key: 'lesson' });
    assert.equal(writes.length, 1);
    assert.equal(writes[0].value, 'new');
    assert.equal(writes[0].expected_version, 3);
    assert.deepEqual(next.cache, { synced: 1, conflicts: 0 });
    assert.equal(store.cacheStatus().pending, 0);
  });
  assert.ok(fs.existsSync(dir));
});

test('a queued write that loses to a newer remote version is kept in conflicts/, not overwritten or dropped', async () => {
  const { store, dir, recover } = make();
  let down = false;
  await withHosted((call) => {
    if (down) return 'down';
    if (call.method === 'POST') {
      return { status: 409, body: { error: 'version conflict', code: 'version_conflict', current_version: 7 } };
    }
    return { body: { entries: [row('lesson', 'theirs', 7)] } };
  }, async () => {
    await store.list({ scope: SCOPE });
    down = true;
    await store.write({ scope: SCOPE, key: 'lesson', value: 'mine', expected_version: undefined });
    down = false;
    recover();
    const out = await store.list({ scope: SCOPE });
    assert.equal(out.cache.conflicts, 1);
    assert.equal(out.cache.synced, 0);
    assert.equal(store.cacheStatus().pending, 0);
    const [file] = fs.readdirSync(path.join(dir, 'conflicts'));
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'conflicts', file), 'utf8'));
    assert.equal(saved.value, 'mine');
    assert.equal(saved.remote_version, 7);
    // The remote copy is what readers see afterwards.
    assert.equal((await store.read({ scope: SCOPE, key: 'lesson' })).entry.value, 'theirs');
  });
});

test('writing the same note twice offline keeps one queued write and the first base version', async () => {
  const { store, recover } = make();
  const writes = [];
  let down = false;
  await withHosted((call) => {
    if (down) return 'down';
    if (call.method === 'POST') { writes.push(call.body); return { body: { version: 3 } }; }
    return { body: { entries: [row('n', 'v1', 2)] } };
  }, async () => {
    await store.list({ scope: SCOPE });
    down = true;
    await store.write({ scope: SCOPE, key: 'n', value: 'v2' });
    await store.write({ scope: SCOPE, key: 'n', value: 'v3' });
    assert.equal(store.cacheStatus().pending, 1);
    down = false;
    recover();
    await store.list({ scope: SCOPE });
    assert.equal(writes.length, 1);
    assert.equal(writes[0].value, 'v3');
    assert.equal(writes[0].expected_version, 2);
  });
});

test('a note created offline is replayed as a create (expected_version 0)', async () => {
  const { store, recover } = make();
  const writes = [];
  let down = true;
  await withHosted((call) => {
    if (down) return 'down';
    if (call.method === 'POST') { writes.push(call.body); return { body: { version: 1 } }; }
    return { body: { entries: [] } };
  }, async () => {
    assert.equal((await store.write({ scope: SCOPE, key: 'fresh', value: 'x' })).queued, true);
    down = false;
    recover();
    await store.list({ scope: SCOPE });
    assert.equal(writes[0].expected_version, 0);
  });
});

test('removing an org record still syncs the unsent note queued under the same key', async () => {
  const { store, recover } = make();
  let down = true;
  await withHosted(() => (down ? 'down' : { body: { version: 1 } }), async (calls) => {
    await store.write({ scope: SCOPE, key: 'user::a', value: 'mine' });
    down = false;
    recover();
    calls.length = 0;
    await store.archive({ scope: SCOPE, key: 'user::a', org: 'acme' });
    assert.equal(calls.find((c) => c.method === 'POST')?.body.value, 'mine');
  });
});

test('an unsent personal note stays personal when it is written again, offline or back online', async () => {
  for (const secondWriteOffline of [true, false]) {
    const { store, recover } = make();
    let down = true;
    await withHosted(() => (down ? 'down' : { body: { version: 1, org: null } }), async (calls) => {
      await store.write({ scope: SCOPE, key: 'a', value: 'mine', personal: true });
      down = secondWriteOffline;
      if (!down) recover();
      calls.length = 0;
      await store.write({ scope: SCOPE, key: 'a', value: 'mine, edited' });
      if (down) {
        down = false;
        recover();
        calls.length = 0;
        await store.list({ scope: SCOPE });
      }
      assert.equal(calls.find((c) => c.method === 'POST')?.body.personal, true);
    });
  }
});

test('a write to an org keeps the unsent personal note queued under the same key', async () => {
  const { store, recover } = make();
  let down = true;
  await withHosted(({ body }) => (down ? 'down' : { body: { version: 1, org: body?.org ? { slug: body.org } : null } }), async (calls) => {
    await store.write({ scope: SCOPE, key: 'a', value: 'mine', personal: true });
    const offline = await store.write({ scope: SCOPE, key: 'a', value: 'theirs', org: 'acme' });
    assert.equal(offline.ok, false, 'the queue holds one note per key');
    down = false;
    recover();
    calls.length = 0;
    await store.write({ scope: SCOPE, key: 'a', value: 'theirs', org: 'acme' });
    const posts = calls.filter((c) => c.method === 'POST').map((c) => [c.body.value, c.body.personal, c.body.org]);
    assert.deepEqual(posts, [['theirs', undefined, 'acme'], ['mine', true, undefined]]);
  });
});

test('a replay the server cannot keep personal is a conflict, not a sync', async () => {
  const { store, recover } = make();
  let down = true;
  // A server that predates 00140: no `org` in the answer, and the read finds the same text.
  await withHosted(() => (down ? 'down' : { body: { version: 1, entries: [row('a', 'mine')] } }), async () => {
    await store.write({ scope: SCOPE, key: 'a', value: 'mine', personal: true });
    down = false;
    recover();
    const res = await store.list({ scope: SCOPE });
    assert.equal(res.cache.synced, 0);
    assert.equal(res.cache.conflicts, 1);
    assert.equal(store.cacheStatus().pending, 0);
  });
});

test('after repeated outages the remote is not asked again until the breaker closes', async () => {
  const dir = tmp();
  let clock = 1_000;
  const remote = createRemoteStore({ endpoint: ENDPOINT, token: 'lk_rw_test' });
  const store = createCachedStore(remote, { dir, now: () => clock });
  await withHosted(() => 'down', async (calls) => {
    for (let i = 0; i < BREAKER_FAILURES; i++) await store.list({ scope: SCOPE });
    const before = calls.length;
    await store.list({ scope: SCOPE });
    assert.equal(calls.length, before, 'no request while the breaker is open');
    clock += 60_000;
    await store.list({ scope: SCOPE });
    assert.equal(calls.length, before + 1);
  });
});

test('two accounts on one machine never share a cache directory', () => {
  assert.notEqual(cacheDirFor('/h', ENDPOINT, 'lk_rw_a'), cacheDirFor('/h', ENDPOINT, 'lk_rw_b'));
  assert.equal(cacheDirFor('/h', ENDPOINT, 'lk_rw_a'), cacheDirFor('/h', ENDPOINT, 'lk_rw_a'));
});

test('LOREKIT_CACHE=on makes the remote store a cached one; the default is the plain remote', () => {
  const connection = { endpoint: ENDPOINT, token: 'lk_rw_t', usable: true };
  const base = { connection, home: tmp() };
  const off = resolveControl({ ...base, env: { LOREKIT_MODE: 'remote' } });
  const on = resolveControl({ ...base, env: { LOREKIT_MODE: 'remote', LOREKIT_CACHE: 'on' } });
  assert.equal(off.cache, false);
  assert.equal(on.cache, true);
  assert.equal(typeof createStore(off).cacheStatus, 'undefined');
  assert.equal(typeof createStore(on).cacheStatus, 'function');
  assert.equal(createStore(on).mode, 'remote');
});

test('the cache setting comes from the user config when the env is silent, and the env turns it off', () => {
  const connection = { endpoint: ENDPOINT, token: 'lk_rw_t', usable: true };
  const args = { connection, home: '/h', userConfig: { cache: true } };
  assert.equal(resolveControl({ ...args, env: {} }).cache, true);
  assert.equal(resolveControl({ ...args, env: { LOREKIT_CACHE: 'off' } }).cache, false);
});

test('a note queued while a resync is running is not lost', async () => {
  const { store, recover } = make();
  let down = true;
  let queueDuringFlush = null;
  await withHosted((call) => {
    if (down) return 'down';
    if (call.method === 'POST' && call.body.key === 'first') {
      // The first replay is in flight when a second offline-made note arrives.
      queueDuringFlush = (async () => { down = true; await store.write({ scope: SCOPE, key: 'second', value: '2' }); down = false; })();
      return { body: { version: 1 } };
    }
    if (call.method === 'POST') return { body: { version: 1 } };
    return { body: { entries: [] } };
  }, async () => {
    await store.write({ scope: SCOPE, key: 'first', value: '1' });
    down = false;
    recover();
    await store.list({ scope: SCOPE });
    await queueDuringFlush;
    assert.equal(store.cacheStatus().pending, 1, 'the second note is still queued');
  });
});

test('a replay that already landed counts as synced, not as a conflict', async () => {
  const { store, recover } = make();
  let down = false;
  await withHosted((call) => {
    if (down) return 'down';
    if (call.method === 'POST') return { status: 409, body: { error: 'version conflict', code: 'version_conflict', current_version: 2 } };
    return { body: { entries: [row('n', 'same', 2)] } };
  }, async () => {
    await store.list({ scope: SCOPE });
    down = true;
    await store.write({ scope: SCOPE, key: 'n', value: 'same' });
    down = false;
    recover();
    const out = await store.list({ scope: SCOPE });
    assert.deepEqual(out.cache, { synced: 1, conflicts: 0 });
    assert.equal(store.cacheStatus().conflicts, 0);
  });
});

test('a sign-in failure keeps the queued note instead of filing it as a conflict', async () => {
  const { store, recover } = make();
  let phase = 'down';
  await withHosted((call) => {
    if (phase === 'down') return 'down';
    if (call.method === 'POST') return { status: 401, body: { error: 'bad token' } };
    return { body: { entries: [] } };
  }, async () => {
    await store.write({ scope: SCOPE, key: 'n', value: 'x' });
    phase = 'up';
    recover();
    await store.list({ scope: SCOPE });
    assert.equal(store.cacheStatus().pending, 1);
    assert.equal(store.cacheStatus().conflicts, 0);
  });
});

test('an online write drops an older queued copy of the same note, and keeps the new value cached', async () => {
  const { store, recover } = make();
  let down = true;
  const writes = [];
  await withHosted((call) => {
    if (down) return 'down';
    if (call.method === 'POST') { writes.push(call.body.value); return { body: { version: 2 } }; }
    return { body: { entries: [] } };
  }, async () => {
    await store.write({ scope: SCOPE, key: 'n', value: 'offline' });
    down = false;
    recover();
    // The remote takes this write first (before any resync call of its own).
    const out = await store.write({ scope: SCOPE, key: 'n', value: 'online' });
    assert.equal(out.cache, undefined, 'no resync ran, so nothing was replayed');
    assert.deepEqual(writes, ['online'], 'the older queued copy is never replayed over it');
    assert.equal(store.cacheStatus().pending, 0);
    down = true;
    assert.equal((await store.read({ scope: SCOPE, key: 'n' })).entry.value, 'online');
  });
});

test('a deleted note does not come back from the cache or the queue', async () => {
  const { store, recover } = make();
  let down = false;
  await withHosted((call) => {
    if (down) return 'down';
    if (call.method === 'DELETE') return { body: { ok: true } };
    return { body: { entries: [row('n', 'v')] } };
  }, async () => {
    await store.read({ scope: SCOPE, key: 'n' });
    const gone = await store.delete({ scope: SCOPE, key: 'n' });
    assert.equal(gone.ok, true);
    down = true;
    assert.equal((await store.read({ scope: SCOPE, key: 'n' })).ok, false);
  });
  void recover;
});

test('a filtered or paged listing is not answered from a cache that would ignore the filter', async () => {
  const { store } = make();
  let down = false;
  await withHosted(() => (down ? 'down' : { body: { entries: [row('a', '1'), row('b', '2')] } }), async () => {
    await store.list({ scope: SCOPE });
    down = true;
    assert.equal((await store.list({ scope: SCOPE, key_prefix: 'zzz' })).ok, false);
    assert.equal((await store.list({ scope: SCOPE, cursor: 'next' })).ok, false);
    assert.equal((await store.list({ scope: SCOPE })).stale, true);
  });
});

test('readMany forgets a deleted note whose key contains ::', async () => {
  const { store } = make();
  let phase = 'fill';
  const key = 'ci-state::pr-review-7';
  await withHosted((call) => {
    if (phase === 'down') return 'down';
    if (call.url.includes('/memories/read')) {
      return phase === 'fill'
        ? { body: { entries: [row(key, 'v')], missing: [] } }
        : { body: { entries: [], missing: [`${SCOPE}::${key}`] } };
    }
    return { body: { entries: [] } };
  }, async () => {
    await store.readMany([{ scope: SCOPE, key }]);
    phase = 'gone';
    await store.readMany([{ scope: SCOPE, key }]);
    phase = 'down';
    assert.equal((await store.read({ scope: SCOPE, key })).ok, false);
  });
});

test('only the fields the file format knows are cached, not server-side columns', async () => {
  const { store, dir } = make();
  await withHosted(() => ({ body: { entries: [{ ...row('a', '1'), org_id: 'secret-org', read_count: 9 }] } }), async () => {
    await store.list({ scope: SCOPE });
  });
  const files = [];
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).forEach((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : files.push(path.join(d, e.name))));
  walk(path.join(dir, 'store'));
  const text = files.map((f) => fs.readFileSync(f, 'utf8')).join('\n');
  assert.ok(text.includes('1'));
  assert.ok(!text.includes('secret-org') && !text.includes('read_count'));
});

test('a repo config cannot turn the cache on, only the env or the user config', () => {
  const connection = { endpoint: ENDPOINT, token: 'lk_rw_t', usable: true };
  assert.equal(resolveControl({ connection, home: '/h', env: {}, repoConfig: { cache: true } }).cache, false);
});

test('a note edited again while its first version is being replayed is replayed on top of it, not filed as a conflict', async () => {
  const { store, recover } = make();
  let down = true;
  let again = null;
  const writes = [];
  let version = 0;
  await withHosted((call) => {
    if (down) return 'down';
    if (call.method === 'POST') {
      writes.push([call.body.value, call.body.expected_version]);
      if (call.body.value === 'A1') {
        again = (async () => { down = true; await store.write({ scope: SCOPE, key: 'n', value: 'A2' }); down = false; })();
      }
      return { body: { version: ++version } };
    }
    return { body: { entries: [] } };
  }, async () => {
    await store.write({ scope: SCOPE, key: 'n', value: 'A1' });
    down = false;
    recover();
    await store.list({ scope: SCOPE });
    await again;
    assert.equal(store.cacheStatus().pending, 1);
    recover();
    const out = await store.list({ scope: SCOPE });
    assert.deepEqual(out.cache, { synced: 1, conflicts: 0 });
    assert.deepEqual(writes, [['A1', 0], ['A2', 1]]);
  });
});

test('a landed replay whose value the server trimmed still counts as synced', async () => {
  const { store, recover } = make();
  let down = false;
  await withHosted((call) => {
    if (down) return 'down';
    if (call.method === 'POST') return { status: 409, body: { error: 'conflict', code: 'version_conflict', current_version: 2 } };
    return { body: { entries: [row('n', 'text', 2)] } };
  }, async () => {
    await store.list({ scope: SCOPE });
    down = true;
    await store.write({ scope: SCOPE, key: 'n', value: 'text\n' });
    down = false;
    recover();
    assert.deepEqual((await store.list({ scope: SCOPE })).cache, { synced: 1, conflicts: 0 });
  });
});

test('a failed follow-up read keeps the rejected note queued instead of filing a conflict', async () => {
  const { store, recover } = make();
  let phase = 'down';
  await withHosted((call) => {
    if (phase === 'down') return 'down';
    if (call.method === 'POST') { phase = 'read-fails'; return { status: 409, body: { error: 'conflict', code: 'version_conflict' } }; }
    if (phase === 'read-fails' && call.url.includes('key=')) return 'down';
    return { body: { entries: [] } };
  }, async () => {
    await store.write({ scope: SCOPE, key: 'n', value: 'x' });
    phase = 'up';
    recover();
    await store.list({ scope: SCOPE });
    assert.equal(store.cacheStatus().pending, 1);
    assert.equal(store.cacheStatus().conflicts, 0);
  });
});

test('delete does not wait out an outage once the breaker is open', async () => {
  const { store } = make();
  await withHosted(() => 'down', async (calls) => {
    for (let i = 0; i < BREAKER_FAILURES; i++) await store.list({ scope: SCOPE });
    const before = calls.length;
    const out = await store.delete({ scope: SCOPE, key: 'n' });
    assert.equal(out.ok, false);
    assert.equal(calls.length, before);
  });
});
