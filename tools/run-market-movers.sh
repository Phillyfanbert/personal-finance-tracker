#!/usr/bin/env bash
# ============================================================================
# Fetches the day's biggest movers across the whole US market (market_movers,
# 58_market_movers.sql), with a company name and a real headline for each.
#
# Started overnight by sync-server.sh (run_movers_if_due), not by a launchd job
# of its own. A day's list is published late that evening, New York time, so
# asking any earlier returns the day before's. The day each list is stored
# under comes from the list itself, so running this at any hour is safe.
# Run on the SERVER MACHINE only.
#
# Exits 0 when the last finished trading day is stored, 3 when it should be
# tried again later, and anything else for a crash.
#
# Usage:
#   ./tools/run-market-movers.sh
#   DRY_RUN=1 ./tools/run-market-movers.sh   # no writes, still one real call
#
# Requires: node 18+ and tools/.env.deal-agent. ALPHA_VANTAGE_API_KEY in that
# file is optional: without it this does nothing and the card stays as it is.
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
