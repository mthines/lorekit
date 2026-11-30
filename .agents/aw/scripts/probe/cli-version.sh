#!/bin/sh
# Installs the released @lorekit/cli under test and the release before it, and prints both binaries as fixtures.
# CLI_PROBE_VERSION / CLI_PROBE_BASELINE override the versions; the default pair is npm's latest and the one before it.
set -e
versions=$(npm view @lorekit/cli versions --json)
new="${CLI_PROBE_VERSION:-$(npm view @lorekit/cli version)}"
old="${CLI_PROBE_BASELINE:-$(printf '%s' "$versions" | jq -r --arg v "$new" 'index($v) as $i | if $i and $i > 0 then .[$i - 1] else empty end')}"
[ -n "$old" ] || { echo "no release before $new" >&2; exit 1; }
cache="${XDG_CACHE_HOME:-$HOME/.cache}/lorekit-cli-probe"
for v in "$new" "$old"; do
  [ -x "$cache/$v/node_modules/.bin/lorekit" ] || npm install --silent --no-save --prefix "$cache/$v" "@lorekit/cli@$v" >&2
done
printf '{"version":"%s","baseline":"%s","bin":"%s","baseline_bin":"%s"}\n' \
  "$new" "$old" "$cache/$new/node_modules/.bin/lorekit" "$cache/$old/node_modules/.bin/lorekit"
