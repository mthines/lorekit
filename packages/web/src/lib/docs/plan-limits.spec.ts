import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * The public docs state the free plan's request limits as literal numbers. The
 * real limits are whatever the migrations leave in the `plans` row, so this reads
 * them from there and fails when a public page says something else.
 */

const ROOT = fileURLToPath(new URL('../../../../../', import.meta.url));
const read = (path: string) => readFileSync(`${ROOT}${path}`, 'utf8');

function planLimits() {
  const dir = 'supabase/migrations/';
  const writers = readdirSync(`${ROOT}${dir}`)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((f) => read(`${dir}${f}`).replace(/--.*$/gm, ''))
    .filter((sql) => /\b(update|insert\s+into|alter\s+table)\s+(public\.)?plans\b/i.test(sql));
  const latest = writers.at(-1) ?? '';
  const value = (column: string) => {
    const set = new RegExp(`\\b${column}\\s*=\\s*(\\d+)`).exec(latest);
    // A newer migration that writes `plans` another way must teach this reader.
    if (!set) throw new Error(`the newest migration writing plans does not set ${column}`);
    return Number(set[1]);
  };
  return {
    accountMinute: value('requests_per_minute'),
    tokenMinute: value('token_requests_per_minute'),
    tokenDay: value('token_requests_per_day'),
  };
}

const { accountMinute, tokenMinute, tokenDay } = planLimits();
const n = (value: number) => value.toLocaleString('en-US');
const perAccountAndToken = `per account (${n(tokenMinute)} per API token)`;

const statements: Record<string, string[]> = {
  'packages/web/src/content/docs/limits.mdx': [
    `| One API token, per minute | ${n(tokenMinute)} |`,
    `| One API token, per day | ${n(tokenDay)} |`,
    `| Your account, per minute | ${n(accountMinute)} |`,
    `"limit": ${tokenDay}`,
  ],
  'packages/web/public/llms.txt': [
    `| Requests per minute per user | ${n(accountMinute)} |`,
    `| Requests per minute per API token | ${n(tokenMinute)} |`,
    `| Requests per day per API token | ${n(tokenDay)} |`,
  ],
  'packages/web/src/content/docs/remote.mdx': [`${n(tokenMinute)} requests a minute and ${n(tokenDay)} a day`],
  'packages/web/src/components/landing/WhereLoreLives.tsx': [`${n(accountMinute)} requests a minute ${perAccountAndToken}`],
  'README.md': [`${n(accountMinute)} requests a minute ${perAccountAndToken}`],
  'packages/web/src/content/blog/give-your-agent-a-memory.mdx': [`${n(accountMinute)} requests per minute ${perAccountAndToken}`],
};

describe('public docs state the real request limits', () => {
  it.each(Object.entries(statements))('%s', (path, expected) => {
    const text = read(path);
    for (const statement of expected) expect(text).toContain(statement);
  });
});
