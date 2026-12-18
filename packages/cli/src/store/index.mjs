// Store factory: build the store the resolved control model selects.
// Returns null for `off` — callers short-circuit `off` before reaching here,
// so a no-op store object is unnecessary.
import { createLocalStore, createTwoTierStore } from './local.mjs';
import { createRemoteStore } from './remote.mjs';
import { createCachedStore, cacheDirFor } from './cached.mjs';

export function createStore(control) {
  if (!control || control.mode === 'off') return null;
  // Local mode is two-tier: control.storeTarget is { home, project }.
  if (control.mode === 'local') return createTwoTierStore(control.storeTarget);
  if (control.mode === 'remote') {
    const conn = control.connection || {};
    const remote = createRemoteStore({ endpoint: conn.endpoint, token: conn.token });
    // Opt-in: keep a local copy and fall back to it when LoreKit is unreachable.
    if (control.cache && control.home && remote.usable()) {
      return createCachedStore(remote, { dir: cacheDirFor(control.home, conn.endpoint, conn.token) });
    }
    return remote;
  }
  return null;
}

export { createLocalStore, createTwoTierStore, createRemoteStore };
