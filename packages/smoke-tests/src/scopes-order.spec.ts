import { describe, expect, it } from 'vitest';
import { isScopesOrderValid } from './scopes-order';

describe('isScopesOrderValid — GET /memories/scopes contract (count desc, then scope asc)', () => {
  it('accepts count-desc order even when scope names are not ascending', () => {
    expect(isScopesOrderValid([
      { scope: 'global', count: 5 },
      { scope: 'branch::a::main', count: 2 },
      { scope: 'repo::a/b', count: 1 },
    ])).toBe(true);
  });
  it('breaks ties by scope ascending', () => {
    expect(isScopesOrderValid([{ scope: 'a', count: 1 }, { scope: 'b', count: 1 }])).toBe(true);
    expect(isScopesOrderValid([{ scope: 'b', count: 1 }, { scope: 'a', count: 1 }])).toBe(false);
  });
  it('rejects an ascending-count list', () => {
    expect(isScopesOrderValid([{ scope: 'a', count: 1 }, { scope: 'b', count: 2 }])).toBe(false);
  });
  it('accepts empty and single-row lists', () => {
    expect(isScopesOrderValid([])).toBe(true);
    expect(isScopesOrderValid([{ scope: 'a', count: 1 }])).toBe(true);
  });
});
