// A failed `lorekit.cli.<command>` span carries a reason: ERROR status, a closed
// `error.type`, the HTTP status when there is one, and a bounded message that
// never contains what the command printed. Drives the REAL traceCommand, the
// real restFetch, the real `err` writer and the real `purge` command; the only
// fake is `fetch` (the OTLP exporter and the API both go through it).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { traceCommand } from '../src/telemetry/telemetry.mjs';
import { restFetch } from '../src/shared/mcp.mjs';
import { err, setWriters } from '../src/shared/util.mjs';
import { purge } from '../src/commands/purge.mjs';
import { show } from '../src/commands/show.mjs';
import {
  ERROR_TYPES,
  MAX_FAILURE_MESSAGE_LENGTH,
  failureMessage,
  classifyMessage,
} from '../src/telemetry/failure.mjs';

const SECRET_KEY = 'my-private-lesson-key-7731';
const SECRET_BODY = 'LESSON-BODY-do-not-leak-4242';
const SECRET_TOKEN = 'lk_live_SECRETTOKEN9999';
const SECRET_PATH = '/home/alice/projects/secret-repo/.lorekit/x.json';

/** Run `run` under traceCommand with fetch faked; return the exported span. */
async function spanFor(command, run, apiResponse = { ok: true, status: 200, body: '{}' }) {
  const prev = process.env.OTEL_EXPORTER_OTLP_HEADERS;
  process.env.OTEL_EXPORTER_OTLP_HEADERS = 'Authorization=Bearer test';
  const original = globalThis.fetch;
  const exported = [];
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes('/v1/traces') || String(url).includes('/v1/metrics')) {
      exported.push({ url: String(url), body: JSON.parse(opts.body) });
      return { ok: true, status: 200, async text() { return '{}'; } };
    }
    if (apiResponse.throws) throw apiResponse.throws;
    return {
      ok: apiResponse.ok,
      status: apiResponse.status,
      headers: { get: () => null },
      async text() { return apiResponse.body; },
    };
  };
  let thrown;
  try {
    await traceCommand(command, {}, '1.0.0', run).catch((e) => { thrown = e; });
  } finally {
    globalThis.fetch = original;
    if (prev === undefined) delete process.env.OTEL_EXPORTER_OTLP_HEADERS;
    else process.env.OTEL_EXPORTER_OTLP_HEADERS = prev;
  }
  const trace = exported.find((c) => c.url.endsWith('/v1/traces'));
  const span = trace.body.resourceSpans[0].scopeSpans[0].spans[0];
  const attrs = Object.fromEntries(
    span.attributes.map((a) => [a.key, a.value.stringValue ?? a.value.intValue ?? a.value.boolValue]),
  );
  return { span, attrs, thrown, raw: JSON.stringify(trace.body) };
}

const noisy = () => setWriters({ err: () => {}, out: () => {} });

// An HTTP failure as `show` would see it: the store layer calls restFetch, the
// command prints the server's words (which can echo a key) and returns 1.
async function httpFailure(command, status, body) {
  const restore = noisy();
  try {
    return await spanFor(
      command,
      async () => {
        const res = await restFetch('https://api.example.test', SECRET_TOKEN, `/memories/${SECRET_KEY}`);
        err(`Error: ${res.error?.message ?? res.networkError} (${SECRET_KEY})`);
        return 1;
      },
      { ok: false, status, body },
    );
  } finally {
    restore();
  }
}

for (const [status, type] of [
  [401, 'auth'],
  [403, 'auth'],
  [404, 'not_found'],
  [409, 'conflict'],
  [400, 'validation'],
  [429, 'rate_limited'],
  [500, 'server'],
  [503, 'server'],
  [504, 'timeout'],
]) {
  test(`AC1 HTTP ${status} → ERROR span, error.type=${type}, http.response.status_code=${status}`, async () => {
    const { span, attrs, raw } = await httpFailure('show', status, JSON.stringify({ error: `lesson ${SECRET_KEY} ${SECRET_BODY}` }));
    assert.equal(span.status.code, 2);
    assert.equal(span.status.message, `show failed: ${type} (HTTP ${status})`);
    assert.equal(attrs['error.type'], type);
    assert.equal(attrs['http.response.status_code'], String(status));
    assert.equal(attrs['lorekit.cli.outcome'], 'failure');
    assert.equal(attrs['lorekit.cli.exit_code'], '1');
    assert.ok(ERROR_TYPES.includes(attrs['error.type']));
    for (const secret of [SECRET_KEY, SECRET_BODY, SECRET_TOKEN]) assert.ok(!raw.includes(secret), `payload leaked ${secret}`);
  });
}

test('AC2 a transport abort is classified timeout; a refused connection is network (no HTTP status)', async () => {
  const restore = noisy();
  try {
    const abort = Object.assign(new Error(`aborted ${SECRET_PATH}`), { name: 'AbortError' });
    const t = await spanFor('show', async () => { await restFetch('https://api.example.test', 't', '/x'); err('Error: request failed'); return 1; }, { throws: abort });
    assert.equal(t.span.status.code, 2);
    assert.equal(t.attrs['error.type'], 'timeout');
    assert.equal(t.span.status.message, 'show failed: timeout');
    assert.equal(t.attrs['http.response.status_code'], undefined);
    assert.ok(!t.raw.includes(SECRET_PATH));

    const refused = Object.assign(new Error('fetch failed'), { code: 'ECONNREFUSED' });
    const n = await spanFor('list', async () => { await restFetch('https://api.example.test', 't', '/x'); err('Error: boom'); return 1; }, { throws: refused });
    assert.equal(n.attrs['error.type'], 'network');
    assert.equal(n.span.status.message, 'list failed: network');
  } finally {
    restore();
  }
});

test('AC3 a command that fails before any request is classified from its own message, which is never exported', async () => {
  const restore = noisy();
  try {
    const usage = await spanFor('write', async () => { err(`Error: unknown option --frobnicate for ${SECRET_KEY}`); return 1; });
    assert.equal(usage.attrs['error.type'], 'usage');
    const validation = await spanFor('purge', async () => { err(`Error: --retention-days must be between 1 and 365, got ${SECRET_BODY}`); return 1; });
    assert.equal(validation.attrs['error.type'], 'validation');
    assert.equal(validation.span.status.message, 'purge failed: validation');
    for (const r of [usage, validation]) {
      assert.equal(r.span.status.code, 2);
      assert.equal(r.attrs['http.response.status_code'], undefined);
      for (const secret of [SECRET_KEY, SECRET_BODY]) assert.ok(!r.raw.includes(secret));
    }
  } finally {
    restore();
  }
});

test('AC3b the real `purge --local` refusal is exported as a classified, zero-request failure', async () => {
  const restore = noisy();
  try {
    const r = await spanFor('purge', () => purge({ local: true, yes: true }));
    assert.equal(r.span.status.code, 2);
    assert.match(r.attrs['error.type'], /^(usage|validation)$/);
    assert.equal(r.attrs['lorekit.cli.exit_code'], '1');
    assert.equal(r.span.status.message, `purge failed: ${r.attrs['error.type']}`);
  } finally {
    restore();
  }
});

test('AC4 a failure nothing can classify falls back to unknown; a crash is classified without its message', async () => {
  const restore = noisy();
  try {
    const u = await spanFor('lint', async () => { err('3 findings'); return 1; });
    assert.equal(u.attrs['error.type'], 'unknown');
    assert.equal(u.span.status.message, 'lint failed: unknown');

    const enoent = Object.assign(new Error(`ENOENT: no such file, open '${SECRET_PATH}'`), { code: 'ENOENT' });
    const c = await spanFor('doctor', async () => { throw enoent; });
    assert.equal(c.thrown, enoent);
    assert.equal(c.span.status.code, 2);
    assert.equal(c.span.status.message, 'ENOENT');
    assert.equal(c.attrs['error.type'], 'not_found');
    assert.equal(c.attrs['lorekit.cli.outcome'], 'error');
    assert.ok(!c.raw.includes(SECRET_PATH));
  } finally {
    restore();
  }
});

test('AC5 the message is bounded and built only from the closed type, even for hostile input', () => {
  const hostile = failureMessage(`${SECRET_KEY}\n${'x'.repeat(500)}`, { type: `${SECRET_BODY}${'y'.repeat(500)}`, status: 403 });
  assert.ok(hostile.length <= MAX_FAILURE_MESSAGE_LENGTH);
  assert.equal(hostile, 'command failed: unknown (HTTP 403)');
  assert.ok(failureMessage('show', { type: 'auth', status: 403 }).length <= MAX_FAILURE_MESSAGE_LENGTH);
  assert.equal(classifyMessage(`\u001b[31mError:\u001b[0m HTTP 403 ${SECRET_TOKEN}`), 'auth');
});

test('AC6 success spans are unchanged: status OK, no message, no error.* or http.* attributes', async () => {
  const ok = await spanFor('show', async () => 0);
  assert.equal(ok.span.status.code, 1);
  assert.equal(ok.span.status.message, undefined);
  assert.equal(ok.attrs['lorekit.cli.outcome'], 'ok');
  assert.equal(ok.attrs['lorekit.cli.exit_code'], '0');
  assert.equal(ok.attrs['error.type'], undefined);
  assert.equal(ok.attrs['http.response.status_code'], undefined);
  // A request that failed earlier must not leak into a later successful run.
  await httpFailure('show', 500, '{}');
  const again = await spanFor('show', async () => 0);
  assert.equal(again.attrs['error.type'], undefined);
  assert.equal(again.span.status.code, 1);
});

/** The real `show` against an empty offline store and a faked remote answer. */
async function showSpan(refs, apiResponse, env = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lk-show-miss-'));
  const prev = { ...process.env };
  Object.assign(process.env, { LOREKIT_HOME: home, ...env });
  const restore = noisy();
  try {
    const args = { _: ['show', ...refs], dir: home, endpoint: 'https://api.example.test', token: 'lk_rw_test' };
    return await spanFor('show', () => show(args), apiResponse);
  } finally {
    restore();
    for (const key of ['LOREKIT_HOME', ...Object.keys(env)]) {
      if (prev[key] === undefined) delete process.env[key];
      else process.env[key] = prev[key];
    }
    fs.rmSync(home, { recursive: true, force: true });
  }
}

const answer = (body, status = 200) => ({ ok: status < 300, status, body: JSON.stringify(body) });

test('show miss, one ref: not_found when every store looked, the read\'s own type when one failed', async () => {
  const clean = await showSpan(['global::absent'], answer({ entries: [] }));
  assert.equal(clean.attrs['error.type'], 'not_found');
  assert.equal(clean.attrs['http.response.status_code'], undefined);
  assert.equal(clean.attrs['lorekit.cli.outcome'], 'failure');
  assert.equal(clean.attrs['lorekit.cli.exit_code'], '1');

  const broken = await showSpan(['global::absent'], answer({ error: 'boom' }, 500));
  assert.equal(broken.attrs['error.type'], 'server');

  // Both stores denied: nobody looked, so nothing was "not found".
  const unread = await showSpan(['global::absent'], answer({ entries: [] }), { LOREKIT_DENY: 'local,remote' });
  assert.equal(unread.attrs['error.type'], 'unknown');
});

test('show miss, many refs: not_found only when no ref went unread', async () => {
  const refs = ['global::absent-a', 'global::absent-b'];
  const clean = await showSpan(refs, answer({ entries: [], missing: refs }));
  assert.equal(clean.attrs['error.type'], 'not_found');
  assert.equal(clean.attrs['lorekit.cli.exit_code'], '1');

  // The remote answered for one ref only: the other was never looked up.
  const partial = await showSpan(refs, answer({ entries: [], missing: [refs[0]] }));
  assert.equal(partial.attrs['error.type'], 'unknown');

  const refused = await showSpan(refs, answer({ error: 'nope' }, 401));
  assert.equal(refused.attrs['error.type'], 'auth');
});
