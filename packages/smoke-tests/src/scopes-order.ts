/**
 * The documented order of `GET /memories/scopes`: count descending, then scope
 * ascending (`supabase/functions/memories/handlers/scopes.ts`). The smoke test
 * used to assert scope-name ascending, which only held while every scope had
 * the same count — any scope with a different count (e.g. a branch scope left
 * by a concurrent run) failed the Deploy pipeline on a correct response.
 */
export interface ScopeCount { scope: string; count: number }

export function isScopesOrderValid(rows: readonly ScopeCount[]): boolean {
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1];
    const b = rows[i];
    if (a.count < b.count) return false;
    if (a.count === b.count && a.scope > b.scope) return false;
  }
  return true;
}
