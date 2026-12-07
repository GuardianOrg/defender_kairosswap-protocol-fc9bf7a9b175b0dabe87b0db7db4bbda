#!/usr/bin/env bash
# Parameter sweep for OnchainRateModel backtest.
#
# For each config, regenerates (or reuses) a fixture, runs the Foundry
# backtest with the chosen ewmaDecay, and writes a per-config result JSON
# that the notebook can load and compare.
#
# Usage (from packages/hardhat/):
#   bash scripts/run_backtest_sweep.sh
#
# Outputs:
#   test-foundry/fixtures/backtest_<config>.json
#   test-foundry/results/backtest_<config>.json

set -euo pipefail

cd "$(dirname "$0")/.."

FIX_DIR=test-foundry/fixtures
RES_DIR=test-foundry/results
mkdir -p "$FIX_DIR" "$RES_DIR"

run_one () {
  local name=$1
  local ewma_decay_wad=$2   # WAD int, e.g. 990000000000000000 for 0.99
  local fixture_args=$3     # extra args to build_synthetic_fixture.py

  local fixture="$FIX_DIR/backtest_${name}.json"
  local output="$RES_DIR/backtest_${name}.json"

  echo ""
  echo "=== [$name] decay=$ewma_decay_wad fixture_args='$fixture_args'"

  # 1. Generate fixture (deterministic per seed — only rebuild if needed)
  python3 scripts/build_synthetic_fixture.py --out "$fixture" $fixture_args

  # 2. Run forge backtest with env overrides
  FIXTURE_PATH_OVERRIDE="$fixture" \
  OUTPUT_PATH_OVERRIDE="$output" \
  EWMA_DECAY_WAD="$ewma_decay_wad" \
    forge test --match-test test_backtest_synthetic_accuracy 2>&1 \
    | tail -3
}

# ── Baseline: original config (r0=8% drifting to θ=5%, one-sided) ─────
run_one "baseline" 990000000000000000 \
  "--days 500 --dt-hours 24 --theta 0.05 --kappa 2.0 --sigma 0.04 --r0 0.08 --seed 42"

# ── Faster decay: θ adapts quicker to drift ───────────────────────────
run_one "decay_095" 950000000000000000 \
  "--days 500 --dt-hours 24 --theta 0.05 --kappa 2.0 --sigma 0.04 --r0 0.08 --seed 42"

run_one "decay_090" 900000000000000000 \
  "--days 500 --dt-hours 24 --theta 0.05 --kappa 2.0 --sigma 0.04 --r0 0.08 --seed 42"

# ── r0 starts AT θ (no initial drift — pure noise test) ───────────────
run_one "r0_at_theta" 990000000000000000 \
  "--days 500 --dt-hours 24 --theta 0.05 --kappa 2.0 --sigma 0.04 --r0 0.05 --seed 42"

# ── Different seed (path crosses θ multiple times — two-sided errors) ─
run_one "seed_7" 990000000000000000 \
  "--days 500 --dt-hours 24 --theta 0.05 --kappa 2.0 --sigma 0.04 --r0 0.05 --seed 7"

# ── Higher volatility regime ──────────────────────────────────────────
run_one "hi_vol" 990000000000000000 \
  "--days 500 --dt-hours 24 --theta 0.05 --kappa 2.0 --sigma 0.10 --r0 0.05 --seed 42"

echo ""
echo "Sweep complete. Result files:"
ls -la "$RES_DIR"/backtest_*.json
