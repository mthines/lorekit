#!/bin/sh
# `red-first`: the per-token limit's specs must FAIL on origin/main, where neither
# the module nor the REST and MCP wiring exists. Exit 0 iff they do.
cd "$(git rev-parse --show-toplevel)" || exit 2
root=$PWD
d=$(mktemp -d)
git worktree add -q --detach "$d" origin/main || exit 2
trap 'cd "$root"; git worktree remove --force "$d"' EXIT
ln -s "$root/node_modules" "$d/node_modules"
ln -s "$root/packages/mcp-core/node_modules" "$d/packages/mcp-core/node_modules"
cp packages/mcp-core/src/limits/token-rate-limit.spec.ts packages/mcp-core/src/limits/token-rate-limit-wiring.spec.ts "$d/packages/mcp-core/src/limits/"
cd "$d" || exit 2
if npx vitest run --root packages/mcp-core src/limits/token-rate-limit.spec.ts src/limits/token-rate-limit-wiring.spec.ts >/dev/null 2>&1; then
  echo "specs pass on base: not red-first"; exit 1
fi
echo "specs fail on base"
