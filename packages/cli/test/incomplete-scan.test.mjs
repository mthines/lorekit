// A full-scope drain (`list --all`, `lint`, `dedupe`) must never turn a failed
// or short page into a silent, error-free stop: a page error reaches the scope
// group, and a drain that returns fewer entries than the store's `listScopes`
// count is reported as incomplete — on stderr for text, as a field for --json.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { gatherStream } from '../src/shared/lessons-view.mjs';
import { list } from '../src/commands/list.mjs';
import { lint } from '../src/commands/lint.mjs';
import { dedupe } from '../src/commands/dedupe.mjs';
import { setWriters } from '../src/shared/util.mjs';
import { withHome, withRemote } from './helpers.mjs';

const SCOPE = 'repo::acme/widgets';
const ENDPOINT = 'https://ref.supabase.co/functions/v1/mcp';
const TOKEN = 'lk_rw_test';

// A fake store with `pages` pages of two entries each; `failAt(page, attempt)`
// decides which list calls fail. `listScopes` reports the full count.
function pagedStore({ pages = 3, failAt = () => false } = {}) {
  const attempts = new Map();
  const calls = [];
  return {
    calls,
    mode: 'remote',
    usable: () => true,
    listScopes: async () => ({ ok: true, scopes: [{ scope: SCOPE, count: pages * 2 }] }),
    list: async (req) => {
      calls.push(req);
      const page = req.cursor ? Number(req.cursor) : 0;
      const attempt = (attempts.get(page) ?? 0) + 1;
      attempts.set(page, attempt);
      if (failAt(page, attempt)) return { ok: false, error: { message: 'Internal server error' } };
      const last = page === pages - 1;
      return {
        ok: true,
        entries: [0, 1].map((i) => ({ scope: SCOPE, key: `k${page}-${i}`, value: `lesson body number ${page}-${i}` })),
        hasMore: !last,
        nextCursor: last ? null : String(page + 1),
      };
    },
  };
}

describe('gatherStream reports failed and short drains', () => {
  test('a page that fails twice surfaces its error and marks the scope incomplete', async () => {
    const store = pagedStore({ failAt: (page) => page === 1 });
    const { byScope } = await gatherStream(store, [SCOPE]);
    assert.equal(byScope[0].error, 'Internal server error');
    assert.deepEqual(byScope[0].incomplete, { expected: 6, got: 2 });
    assert.equal(store.calls.filter((c) => c.cursor === '1').length, 2, 'one bounded retry, no more');
  });

  test('a page that fails once is retried and the drain completes', async () => {
    const store = pagedStore({ failAt: (page, attempt) => page === 1 && attempt === 1 });
    const { byScope, surveyed } = await gatherStream(store, [SCOPE]);
    assert.equal(surveyed, 6);
    assert.equal(byScope[0].error, null);
    assert.equal(byScope[0].incomplete, null);
  });

  test('a short drain with no error is still marked incomplete', async () => {
    const store = pagedStore();
    store.listScopes = async () => ({ ok: true, scopes: [{ scope: SCOPE, count: 10 }] });
    const { byScope } = await gatherStream(store, [SCOPE]);
    assert.equal(byScope[0].error, null);
    assert.deepEqual(byScope[0].incomplete, { expected: 10, got: 6 });
  });

  test('a date or key-prefix window, or a --max cap, is not reported as incomplete', async () => {
    for (const opts of [{ since: '2024-01-01' }, { until: '2024-01-01' }, { keyPrefix: 'k0' }, { max: 2 }]) {
      const store = pagedStore();
      store.listScopes = async () => ({ ok: true, scopes: [{ scope: SCOPE, count: 99 }] });
      const { byScope } = await gatherStream(store, [SCOPE], opts);
      assert.equal(byScope[0].incomplete, null, JSON.stringify(opts));
    }
  });
});

// Run a command in-process against a stubbed REST backend whose second list
// page always fails, capturing stdout and stderr.
async function runAgainstFlakyRemote(command, extraArgs = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lk-incomplete-'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lk-incomplete-root-'));
  const prev = { LOREKIT_HOME: process.env.LOREKIT_HOME, LOREKIT_DENY: process.env.LOREKIT_DENY };
  process.env.LOREKIT_HOME = home;
  delete process.env.LOREKIT_DENY;
  let out = '';
  let errOut = '';
  const restore = setWriters({ out: (s) => { out += s; }, err: (s) => { errOut += s; } });
  try {
    await withHome(home, () =>
      withRemote(
        () => command({ dir: root, endpoint: ENDPOINT, token: TOKEN, scope: SCOPE, ...extraArgs }),
        {
          respond: ({ url }) => {
            if (url.includes('/memories/scopes')) return { body: { scopes: [{ scope: SCOPE, count: 250 }] } };
            if (url.includes('cursor=p2')) return { status: 500, body: { error: 'Internal server error' } };
            return {
              body: {
                entries: Array.from({ length: 100 }, (_, i) => ({ scope: SCOPE, key: `k${i}`, value: `a lesson body ${i}` })),
                hasMore: true,
                nextCursor: 'p2',
              },
            };
          },
        },
      ),
    );
  } finally {
    restore();
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  return { out, errOut };
}

describe('drain commands surface a failed page', () => {
  test('list --all --json carries the page error and an incomplete record', async () => {
    const { out } = await runAgainstFlakyRemote(list, { all: true, json: true });
    const remote = JSON.parse(out).remote;
    const group = remote.groups.find((g) => g.scope === SCOPE);
    assert.notEqual(group.error, null);
    assert.match(group.error, /Internal server error/);
    assert.deepEqual(group.incomplete, { expected: 250, got: 100 });
    assert.equal(remote.complete, false);
    assert.equal(remote.total, 100);
  });

  test('list --json without --all reads one page and claims no completeness', async () => {
    const { out } = await runAgainstFlakyRemote(list, { json: true });
    const remote = JSON.parse(out).remote;
    assert.equal(remote.total, 100);
    assert.equal('complete' in remote, false);
  });

  test('list --all --json is not complete when --max stopped the drain', async () => {
    const { out } = await runAgainstFlakyRemote(list, { all: true, json: true, max: 50 });
    const remote = JSON.parse(out).remote;
    assert.equal(remote.groups.find((g) => g.scope === SCOPE).incomplete, null);
    assert.equal(remote.complete, false);
  });

  test('list --all text output prints the error and warns on stderr with got X of Y', async () => {
    const { out, errOut } = await runAgainstFlakyRemote(list, { all: true });
    assert.match(out, /Internal server error/);
    assert.match(errOut, new RegExp(`${SCOPE}: scan incomplete, got 100 of 250`));
  });

  test('list --all and lint warn on stderr when the max cap stopped the drain', async () => {
    for (const command of [list, lint]) {
      const { errOut } = await runAgainstFlakyRemote(command, { all: true, max: 50 });
      assert.match(errOut, /scan stopped at 50 entries/);
    }
  });

  test('list --all with --since warns on stderr when a page fails', async () => {
    const { errOut } = await runAgainstFlakyRemote(list, { all: true, since: '2020-01-01' });
    assert.match(errOut, new RegExp(`${SCOPE}: scan failed \\(.*Internal server error`));
  });

  test('lint --json carries the page error and an incomplete record', async () => {
    const { out } = await runAgainstFlakyRemote(lint, { json: true });
    const remote = JSON.parse(out).remote;
    const group = remote.scopes.find((g) => g.scope === SCOPE);
    assert.match(group.error, /Internal server error/);
    assert.deepEqual(group.incomplete, { expected: 250, got: 100 });
    assert.equal(remote.complete, false);
  });

  test('dedupe --json lists the failed scope as errored and incomplete', async () => {
    const { out } = await runAgainstFlakyRemote(dedupe, { json: true });
    const remote = JSON.parse(out).remote;
    assert.equal(remote.errored.length, 1);
    assert.match(remote.errored[0].error, /Internal server error/);
    assert.deepEqual(remote.incomplete, [{ scope: SCOPE, expected: 250, got: 100 }]);
  });
});
