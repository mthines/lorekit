import { describe, it, expect } from 'vitest';
import { weakListEtag, ifNoneMatchMatches, cacheValidationOf, READ_TELEMETRY_FIELDS } from './conditional-get';

const entry = (over: Record<string, unknown> = {}) => ({
  id: '00000000-0000-4000-8000-000000000001', scope: 'global', key: 'k', value: 'v',
  updated_at: '2026-01-01T00:00:00.000Z', version: 1, seen_count: 1,
  read_count: 0, opened_count: 0, last_read_at: null, last_opened_at: null, cited_count: 0, last_cited_at: null,
  ...over,
});
const page = (entries: Record<string, unknown>[] = [entry()], over: Record<string, unknown> = {}) => ({
  entries, hasMore: false, nextCursor: null, total: entries.length, ...over,
});

describe('weakListEtag', () => {
  it('is a weak validator: W/ and a quoted opaque tag', async () => {
    expect(await weakListEtag(page())).toMatch(/^W\/"[0-9a-f]{32}"$/);
  });

  it('is stable for the same list and different for a different one', async () => {
    expect(await weakListEtag(page())).toBe(await weakListEtag(page()));
    expect(await weakListEtag(page([entry({ value: 'v2' })]))).not.toBe(await weakListEtag(page()));
  });

  it('changes with every part of the page a client renders', async () => {
    const base = await weakListEtag(page());
    expect(await weakListEtag(page([entry({ updated_at: '2026-02-01T00:00:00.000Z' })]))).not.toBe(base);
    expect(await weakListEtag(page([entry(), entry({ id: 'b' })]))).not.toBe(base);
    expect(await weakListEtag(page([], {}))).not.toBe(base);
    expect(await weakListEtag(page([entry()], { hasMore: true }))).not.toBe(base);
    expect(await weakListEtag(page([entry()], { nextCursor: 'abc' }))).not.toBe(base);
    expect(await weakListEtag(page([entry()], { total: 99 }))).not.toBe(base);
  });

  it('ignores every read-telemetry counter, which each bulk read moves', async () => {
    const base = await weakListEtag(page());
    expect([...READ_TELEMETRY_FIELDS].sort()).toEqual(
      ['cited_count', 'last_cited_at', 'last_opened_at', 'last_read_at', 'opened_count', 'read_count'],
    );
    for (const field of READ_TELEMETRY_FIELDS) {
      expect(await weakListEtag(page([entry({ [field]: field.endsWith('_at') ? '2030-01-01T00:00:00.000Z' : 7 })]))).toBe(base);
    }
  });

  it('does not ignore seen_count or version, which a write changes', async () => {
    const base = await weakListEtag(page());
    expect(await weakListEtag(page([entry({ seen_count: 2 })]))).not.toBe(base);
    expect(await weakListEtag(page([entry({ version: 2 })]))).not.toBe(base);
  });

  it('leaves the page it was given untouched', async () => {
    const p = page([entry({ read_count: 5 })]);
    await weakListEtag(p);
    expect((p.entries[0] as Record<string, unknown>)['read_count']).toBe(5);
  });
});

describe('ifNoneMatchMatches', () => {
  const tag = 'W/"abc123"';

  it('matches the same validator, and weakly a strong form of it', () => {
    expect(ifNoneMatchMatches(tag, tag)).toBe(true);
    expect(ifNoneMatchMatches('"abc123"', tag)).toBe(true);
    expect(ifNoneMatchMatches('W/"abc123"', '"abc123"')).toBe(true);
  });

  it('finds the tag anywhere in a list, tolerating whitespace', () => {
    expect(ifNoneMatchMatches('"x" ,  W/"abc123",W/"y"', tag)).toBe(true);
    expect(ifNoneMatchMatches('"x", W/"y"', tag)).toBe(false);
  });

  it('never matches on a prefix or a substring of the tag', () => {
    expect(ifNoneMatchMatches('W/"abc12"', tag)).toBe(false);
    expect(ifNoneMatchMatches('W/"abc1234"', tag)).toBe(false);
  });

  it('treats * as any current representation', () => {
    expect(ifNoneMatchMatches('*', tag)).toBe(true);
  });

  it('does not match an absent, empty or unparsable header', () => {
    expect(ifNoneMatchMatches(null, tag)).toBe(false);
    expect(ifNoneMatchMatches('', tag)).toBe(false);
    expect(ifNoneMatchMatches('abc123', tag)).toBe(false);
    expect(ifNoneMatchMatches('garbage, ,,', tag)).toBe(false);
  });
});

describe('cacheValidationOf', () => {
  it('names a 304 as not_modified', () => {
    expect(cacheValidationOf('GET', 304, 'W/"a"', true)).toBe('not_modified');
  });

  it('names a 200 that answered a validator and carries its own ETag as modified', () => {
    expect(cacheValidationOf('GET', 200, 'W/"a"', true)).toBe('modified');
  });

  it('does not count a 200 from a route that issues no ETag', () => {
    expect(cacheValidationOf('GET', 200, 'W/"a"', false)).toBeNull();
  });

  it('says nothing about a request that sent no validator, or a non-GET, or an error', () => {
    expect(cacheValidationOf('GET', 200, null, true)).toBeNull();
    expect(cacheValidationOf('POST', 200, 'W/"a"', true)).toBeNull();
    expect(cacheValidationOf('GET', 404, 'W/"a"', true)).toBeNull();
    expect(cacheValidationOf('GET', 500, 'W/"a"', true)).toBeNull();
  });
});
