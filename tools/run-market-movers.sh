#!/usr/bin/env bash
# ============================================================================
# Finds the day's biggest movers among about 500 large companies
# (large-companies.js) and stores them in market_movers, each with a real
# headline where there is one.
#
# Started after each close by sync-server.sh (run_movers_if_due), not by a
# launchd job of its own. Takes about a quarter of an hour, because it asks for
# one price at a time. Run on the SERVER MACHINE only.
#
# Exits 0 when the last finished trading day is stored, 3 when it should be
# tried again later, and anything else for a crash.
#
# Usage:
#   ./tools/run-market-movers.sh
#   DRY_RUN=1 ./tools/run-market-movers.sh   # no writes, still asks for prices
#
# Requires: node 18+ and tools/.env.deal-agent.
# ============================================================================
set -euo pipefail
cd "$(dirname "$0")"

# A job started by launchd gets a PATH without Homebrew's node on it. See
# run-price-agent.sh for what that once cost.
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"

ENV_FILE=".env.deal-agent"
if [ -f "$ENV_FILE" ]; then
  set -a
  # shellcheck disable=SC1090
  source "$ENV_FILE"
  set +a
else
  echo "Missing $ENV_FILE - copy .env.deal-agent.example and fill in real values." >&2
  exit 1
fi

export MOVERS_ONLY=1
node price-agent.js
