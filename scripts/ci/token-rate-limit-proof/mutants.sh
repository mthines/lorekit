#!/bin/sh
# Mutation check for the per-token limit's unit spec: stub each production
# function with an inert body and expect the spec to FAIL. Exit 0 iff every
# mutant is killed. The file is restored on exit, even on a crash.
cd "$(git rev-parse --show-toplevel)" || exit 2
f=packages/mcp-core/src/limits/token-rate-limit.ts
bak=$(mktemp)
cp "$f" "$bak"
trap 'cp "$bak" "$f"; rm -f "$bak"' EXIT
run() { npx vitest run --root packages/mcp-core src/limits/token-rate-limit.spec.ts >/dev/null 2>&1; }
stub() { # stub <signature line> <inert first line>
  node -e '
    const fs = require("fs"); const [file, sig, body] = process.argv.slice(1);
    const s = fs.readFileSync(file, "utf8");
    if (!s.includes(sig)) { console.error("signature not found: " + sig); process.exit(2); }
    fs.writeFileSync(file, s.replace(sig, sig + "\n  " + body));
  ' "$f" "$1" "$2"
}
run || { echo "spec red on the unmutated file"; exit 1; }
stub 'export function decideTokenRateLimit(row: unknown): TokenRateLimitDecision {' 'return { allowed: true };' || exit 2
run && { echo "mutant 1 (decideTokenRateLimit stubbed) survived"; exit 1; }
cp "$bak" "$f"
stub 'export function tokenRateLimitMessage(blocked: BlockedTokenRateLimit, appUrl: string): string {' "return 'rate limited';" || exit 2
run && { echo "mutant 2 (tokenRateLimitMessage stubbed) survived"; exit 1; }
echo "both mutants killed"
