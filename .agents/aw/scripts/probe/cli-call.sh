#!/bin/sh
# Runs one lorekit command with --json and exits non-zero unless the remote answered with data.
# The CLI exits 0 when the remote times out (search and list then report 0 results), so the exit code alone is not enough.
# The control arm runs as deployment environment `test-baseline` so the version check does not read it as a stale deploy.
# Usage: cli-call.sh <lorekit binary> <deployment environment> <jq assertion on the JSON> <command args...>
bin=$1; env=$2; assertion=$3; shift 3
out=$(DEPLOYMENT_ENVIRONMENT="$env" "$bin" "$@" --json 2>/dev/null) || exit 1
printf '%s' "$out" | jq -e "$assertion" >/dev/null
