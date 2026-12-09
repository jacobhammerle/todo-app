#!/usr/bin/env bash
# Thin wrapper for the intake jobs: picks the tokens, runs the intake
# script for one source, and publishes its result as step outputs.
#   INTAKE_SOURCE=testflight  scripts/agent/intake-testflight.mjs
#                             (testflight-feedback.yml, testflight-crash.yml)
#   INTAKE_SOURCE=observe     scripts/agent/intake-observe.mjs
#                             (observe-error.yml)
# Requires: INTAKE_SOURCE, GITHUB_TOKEN, BASE_BRANCH, and the source's own
#           variables (see the script's header)
# Optional: GH_REPO (owner/repo; default: package.json "repository"),
#           EXPO_TOKEN_SIMULATOR (used first when set; comment-lib.sh),
#           the agent runner's credentials (agent triage; run-agent.sh)
set -euo pipefail

case "${INTAKE_SOURCE:-}" in
  testflight|observe) ;;
  *) echo "intake.sh: INTAKE_SOURCE must be testflight or observe (got '${INTAKE_SOURCE:-}')."; exit 1 ;;
esac

# shellcheck disable=SC1091
. scripts/agent/comment-lib.sh
# The personal token can read credentials and dispatch workflows, so it is
# preferred here too; the intake still runs on the worker's own token.
use_simulator_token optional
require_env GITHUB_TOKEN "add a GitHub token with issues write access as a secret env var in the production EAS environment."
# Without agent credentials the issue is filed from the report alone.
use_agent_token optional

node "scripts/agent/intake-${INTAKE_SOURCE}.mjs"

RESULT=/tmp/intake/result.json
if [ ! -s "$RESULT" ]; then
  echo "intake-${INTAKE_SOURCE}.mjs wrote no result file."
  exit 1
fi
field() { node -e "console.log(JSON.parse(require('fs').readFileSync('$RESULT','utf8')).$1 ?? '')"; }

set-output issue_number "$(field issue_number)"
set-output issue_url "$(field issue_url)"
set-output run_url "$(field run_url)"
set-output kind "$(field kind)"

# A duplicate report was added to the existing issue; nothing to
# dispatch, and the job is green.
if [ "$(field duplicate)" = "true" ]; then
  echo "Duplicate of issue #$(field issue_number); no new issue or triage run."
  exit 0
fi

# Nothing dispatched on purpose (the app's own test error): green too.
if [ -n "$(field skipped)" ]; then
  echo "Issue #$(field issue_number) filed; replication skipped ($(field skipped))."
  exit 0
fi

# A filed issue with no triage run is a partial success: the issue
# comment says how to retry, and the job goes red so it is noticed.
if [ -z "$(field run_url)" ]; then
  echo "Issue filed but the expo-bot dispatch failed; see above."
  exit 1
fi
