// `memory.list` with `group_by: "sig"` through `lorekit mcp`: lessons whose key
// differs only in its `@<glob>` suffix fold into one group, on the local store
// and over the remote store's pages.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { listWithFilters } from '../src/commands/mcp-server.mjs';
import { createLocalStore } from '../src/store/local.mjs';
import { createRemoteStore } from '../src/store/remote.mjs';
import { withRemote } from './helpers.mjs';

const SCOPE = 'repo::acme/x';
const SIG = 'reviewer::consumer-impact:contract-break';

test('local: sibling globs fold into one group with summed sightings and distinct PRs', async () => {
  const store = createLocalStore(fs.mkdtempSync(path.join(os.tmpdir(), 'lk-group-')));
  await store.write({ scope: SCOPE, key: `${SIG}@packages/billing/**`, value: 'a', origin_pr: 10 });
  await store.write({ scope: SCOPE, key: `${SIG}@packages/tax/**`, value: 'b', origin_pr: 11 });
  await store.write({ scope: SCOPE, key: `${SIG}@packages/tax/**`, value: 'b again', origin_pr: 11 });
  await store.write({ scope: SCOPE, key: `${SIG}@packages/ledger/**`, value: 'c', origin_pr: 11 });
  await store.write({ scope: SCOPE, key: 'ci::fence@docs/**', value: 'd' });

  const res = await listWithFilters(store, { scope: SCOPE, group_by: 'sig' });
  assert.deepEqual(res, {
    ok: true,
    groups: [
      {
        scope: SCOPE,
        sig: SIG,
        records: 3,
        seen_count: 4,
        prs: 2,
        globs: ['packages/billing/**', 'packages/ledger/**', 'packages/tax/**'],
      },
      { scope: SCOPE, sig: 'ci::fence', records: 1, seen_count: 1, prs: 0, globs: ['docs/**'] },
    ],
    truncated: false,
  });
});

test('remote: pages by cursor at 100 rows, and says truncated when the 1000-lesson read cap cut it short', async () => {
  const remote = createRemoteStore({ endpoint: 'https://x.supabase.co/functions/v1/mcp', token: 'lk_rw_test' });
  const page = (n) =>
    Array.from({ length: 100 }, (_, i) => ({ scope: SCOPE, key: `s::${n * 100 + i}@a/**`, seen_count: 1, origin_pr: null, updated_at: '2026-12-01T00:00:00.000Z' }));
  let n = 0;
  const { result, calls } = await withRemote(
    () => listWithFilters(remote, { group_by: 'sig', limit: 5, cursor: 'ignored' }),
    { respond: () => ({ body: { entries: page(n++), hasMore: true, nextCursor: `c${n}` } }) },
  );
  assert.equal(calls.length, 10);
  assert.match(calls[0].url, /limit=100/);
  assert.equal(calls[0].url.includes('cursor='), false);
  assert.match(calls[1].url, /cursor=c1/);
  assert.equal(result.truncated, true);
  assert.equal(result.groups.length, 1000);

  const short = await withRemote(() => listWithFilters(remote, { group_by: 'sig' }), {
    respond: () => ({ body: { entries: page(0).slice(0, 3), hasMore: false, nextCursor: null } }),
  });
  assert.equal(short.calls.length, 1);
  assert.equal(short.result.truncated, false);
});

test('an unknown group_by is refused, and a list without it is unchanged', async () => {
  const store = createLocalStore(fs.mkdtempSync(path.join(os.tmpdir(), 'lk-group-')));
  await store.write({ scope: SCOPE, key: 'a@x/**', value: 'v' });
  await assert.rejects(() => listWithFilters(store, { group_by: 'glob' }), /group_by/);
  const plain = await listWithFilters(store, { scope: SCOPE });
  assert.equal('groups' in plain, false);
  assert.equal(plain.entries.length, 1);
});
