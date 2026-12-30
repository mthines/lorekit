// `memory.list` with `key_prefix` through `lorekit mcp`, on the local store and
// against a hosted one: the same records `GET /memories?key_prefix=` returns.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createHandler, listWithFilters } from '../src/commands/mcp-server.mjs';
import { createCachedStore } from '../src/store/cached.mjs';
import { createLocalStore, createTwoTierStore } from '../src/store/local.mjs';
import { createRemoteStore } from '../src/store/remote.mjs';
import { withRemote } from './helpers.mjs';

const SCOPE = 'repo::acme/x';
const GROUP = 'user::influences::sleep-token/drums';
const ENDPOINT = { endpoint: 'https://x.supabase.co/functions/v1/mcp', token: 'lk_rw_test' };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lk-prefix-'));
const keys = (res) => res.entries.map((e) => e.key).sort();

/** Two tiers: one group record in each, and an unrelated one written last (newest). */
async function localStore() {
  const home = tmp();
  const project = tmp();
  const store = createTwoTierStore({ home, project });
  await store.home.write({ scope: SCOPE, key: `${GROUP}/ghost-notes`, value: 'a', tags: ['drums'] });
  await store.project.write({ scope: SCOPE, key: 'USER::Influences::Sleep-Token/Drums/cymbals', value: 'b', tags: ['loop::aw-lessons'] });
  await store.home.write({ scope: SCOPE, key: `${GROUP}/linear-fills`, value: 'c' });
  await store.home.write({ scope: SCOPE, key: `old::${GROUP}/not-a-prefix`, value: 'd', tags: ['drums'] });
  await store.home.write({ scope: SCOPE, key: 'a_b', value: 'e' });
  await store.home.write({ scope: SCOPE, key: 'axb', value: 'f' });
  return store;
}

const ALL_GROUP = ['USER::Influences::Sleep-Token/Drums/cymbals', `${GROUP}/ghost-notes`, `${GROUP}/linear-fills`];

test('key_prefix local: the whole group across both tiers, any letter case, literal characters', async () => {
  const store = await localStore();
  assert.deepEqual(keys(await listWithFilters(store, { scope: SCOPE, key_prefix: `  ${GROUP.toUpperCase()} ` })), ALL_GROUP);
  assert.deepEqual(keys(await listWithFilters(store, { key_prefix: GROUP })), ALL_GROUP);
  assert.deepEqual(keys(await listWithFilters(store, { key_prefix: 'a_' })), ['a_b']);
  assert.equal((await listWithFilters(store, { key_prefix: '  ' })).entries.length, 6);

});

test('unscoped local list: every scope, the project tier shadowing home only within one scope', async () => {
  const store = await localStore();
  assert.equal((await listWithFilters(store, {})).entries.length, 6);
  await store.project.write({ scope: 'global', key: `${GROUP}/ghost-notes`, value: 'g' });
  await store.project.write({ scope: SCOPE, key: 'a_b', value: 'shadow' });
  const all = (await listWithFilters(store, {})).entries;
  assert.equal(all.length, 7);
  assert.deepEqual(all.filter((e) => e.key === `${GROUP}/ghost-notes`).map((e) => e.scope).sort(), ['global', SCOPE]);
  assert.deepEqual(all.filter((e) => e.key === 'a_b').map((e) => e.value), ['shadow']);
});

test('unscoped local list: the hosted cache mirror under the home directory is not listed', async () => {
  const store = await localStore();
  const mirror = createLocalStore(path.join(store.homeDir, 'cache', 'abc', 'store'));
  await mirror.write({ scope: SCOPE, key: 'hosted-copy', value: 'h' });
  assert.equal((await listWithFilters(store, {})).entries.length, 6);
});

test('unscoped local list: cut at the default page of 50, saying there is more', async () => {
  const store = createTwoTierStore({ home: tmp(), project: tmp() });
  for (let i = 0; i < 51; i++) await store.write({ scope: SCOPE, key: `k${i}`, value: 'v' });
  const page = await listWithFilters(store, {});
  assert.deepEqual([page.entries.length, page.hasMore, page.nextCursor], [50, true, null]);
  assert.equal((await listWithFilters(store, { limit: 51 })).entries.length, 51);
  assert.equal((await listWithFilters(store, { scope: SCOPE })).entries.length, 51);
});

test('key_prefix local: narrows before limit and combines with tags, kind/host, summary and group_by', async () => {
  const store = await localStore();
  assert.equal((await listWithFilters(store, { key_prefix: GROUP, limit: 3 })).entries.length, 3);
  assert.deepEqual(keys(await listWithFilters(store, { key_prefix: GROUP, tags: ['drums'] })), [`${GROUP}/ghost-notes`]);
  assert.deepEqual(keys(await listWithFilters(store, { key_prefix: GROUP, kind: 'lesson', host: 'aw' })), [ALL_GROUP[0]]);

  const summary = await listWithFilters(store, { key_prefix: `${GROUP}/linear`, view: 'summary' });
  assert.deepEqual(summary.entries.map((e) => [e.key, e.value, e.value_bytes]), [[`${GROUP}/linear-fills`, undefined, 1]]);

  const grouped = await listWithFilters(store, { key_prefix: 'a_', group_by: 'sig' });
  assert.deepEqual(grouped.groups.map((g) => g.sig), ['a_b']);
});

test('key_prefix remote: sent on every request, including filtered, ranked and grouped reads', async () => {
  const store = createRemoteStore(ENDPOINT);
  let page = 0;
  const { calls } = await withRemote(async () => {
    await listWithFilters(store, { key_prefix: GROUP, tags: ['drums'], limit: 5, cursor: 'c0', view: 'summary' });
    await listWithFilters(store, { key_prefix: GROUP, order: 'rank' });
    await listWithFilters(store, { key_prefix: GROUP, group_by: 'sig' });
  }, {
    respond: () => ({ body: { entries: [], hasMore: page++ === 2, nextCursor: page === 3 ? 'c1' : null } }),
  });
  assert.equal(calls.length, 4);
  for (const call of calls) assert.equal(new URL(call.url).searchParams.get('key_prefix'), GROUP);
  assert.equal(new URL(calls[0].url).searchParams.get('tags'), 'drums');
  assert.equal(new URL(calls[0].url).searchParams.get('cursor'), 'c0');
  assert.equal(new URL(calls[3].url).searchParams.get('cursor'), 'c1');
});

test('key_prefix remote: an outage is answered from the cache with only the matching notes', async () => {
  const store = createCachedStore(createRemoteStore(ENDPOINT), { dir: tmp() });
  const row = (key) => ({ scope: SCOPE, key, value: 'v', tags: [], updated_at: '2026-12-01T00:00:00.000Z' });
  let down = false;
  await withRemote(async () => {
    await store.list({ scope: SCOPE });
    // A narrowed listing must not prune the notes it did not ask for.
    await store.list({ scope: SCOPE, key_prefix: 'nothing' });
    down = true;
    const hit = await listWithFilters(store, { scope: SCOPE, key_prefix: GROUP });
    assert.deepEqual([keys(hit), hit.stale], [[`${GROUP}/ghost-notes`], true]);
    assert.equal((await store.list({ scope: SCOPE })).entries.length, 2);
  }, {
    respond: (call) => (down
      ? { status: 503, body: { error: 'down' } }
      : { body: { entries: call.url.includes('key_prefix') ? [] : [row(`${GROUP}/ghost-notes`), row('other')] } }),
  });
});

test('key_prefix invalid: empty, non-string or over 512 characters is refused', async () => {
  const store = await localStore();
  for (const key_prefix of ['', null, 7, ['a'], 'x'.repeat(513)]) {
    await assert.rejects(() => listWithFilters(store, { key_prefix }), /key_prefix/);
  }
  assert.deepEqual((await listWithFilters(store, { key_prefix: 'x'.repeat(512) })).entries, []);
});

test('key_prefix advertised: tools/list declares it on memory.list', async () => {
  const handle = createHandler({ mode: 'local', storeTarget: { home: tmp(), project: tmp() } });
  const { result } = await handle({ id: 1, method: 'tools/list' });
  const list = result.tools.find((t) => t.name === 'memory.list');
  assert.equal(list.inputSchema.properties.key_prefix?.type, 'string');
});
