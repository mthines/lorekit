// `lorekit write --personal` (migration 00140's CLI side): keep one record out
// of the org a scope is bound to, and say where every write landed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { write } from '../src/commands/write.mjs';
import { setWriters } from '../src/shared/util.mjs';
import { withRemote } from './helpers.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lk-destination-'));

async function run(flags, answer) {
  const lines = [];
  const restore = setWriters({ out: (l) => lines.push(String(l)), err: (l) => lines.push(String(l)) });
  try {
    const { result, calls } = await withRemote(
      () => write({
        _: ['write', 'project::p', 'user::k', 'v'], remote: true, 'no-origin': true, ...flags,
        dir: tmp(), endpoint: 'https://ref.supabase.co/functions/v1/mcp', token: 'lk_rw_test',
      }),
      { respond: () => ({ status: 201, body: { id: 'x', scope: 'project::p', key: 'user::k', version: 1, ...answer } }) },
    );
    return {
      code: typeof result === 'object' ? result.exitCode : result,
      body: calls.find((c) => c.method === 'POST')?.body,
      output: lines.join('\n'),
    };
  } finally {
    restore();
  }
}

test('--personal sends personal: true and says the record is personal', async () => {
  const r = await run({ personal: true }, { org: null });
  assert.equal(r.code, 0);
  assert.equal(r.body.personal, true);
  assert.match(r.output, /saved to +personal/);
});

test('a plain write sends no personal key and names the org it was routed to', async () => {
  const r = await run({}, { org: { id: 'o', slug: 'acme', name: 'Acme' } });
  assert.equal('personal' in r.body, false);
  assert.match(r.output, /saved to +org acme/);
});

test('--json carries the destination', async () => {
  const r = await run({ json: true }, { org: { id: 'o', slug: 'acme', name: 'Acme' } });
  assert.equal(JSON.parse(r.output).org, 'acme');
});

test('--personal with --org is refused before anything is sent', async () => {
  const r = await run({ personal: true, org: 'acme' }, { org: null });
  assert.equal(r.code, 2);
  assert.equal(r.body, undefined);
});

test('--personal against a server that ignores it exits 1', async () => {
  const r = await run({ personal: true }, {});
  assert.equal(r.code, 1);
  assert.match(r.output, /does not support --personal/);
});
