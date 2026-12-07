#!/usr/bin/env bash
# Parameter + pool sweep for OnchainRateModel backtest using REAL
# DefiLlama-sourced historical borrow rates (not synthetic).
#
# Fetches 500 days of history for each pool, then runs the Foundry
# backtest with a few ewmaDecay settings per pool to see which
# configuration best tracks real market dynamics.
#
# Usage (from packages/hardhat/):
#   bash scripts/run_backtest_sweep_real.sh
#
# Outputs:
#   test-foundry/fixtures/backtest_<pool>.json     (one per pool)
#   test-foundry/results/backtest_<pool>_<cfg>.json

set -euo pipefail

cd "$(dirname "$0")/.."

FIX_DIR=test-foundry/fixtures
RES_DIR=test-foundry/results
mkdir -p "$FIX_DIR" "$RES_DIR"

# Real pools — same IDs the production pricing lambda uses
declare -a POOLS=(
  "aave_usdc_mainnet:aa70268e-4b52-42bf-a116-608b370f9501"
  "aave_usdc_base:7e0661bf-8cf3-45e6-9424-31916d4c7b84"
  "compound_usdc_mainnet:7da72d09-56ca-4ec5-a45f-59114353e487"
  "compound_usdc_base:0c8567f8-ba5b-41ad-80de-00a71895eb19"
)

# Fetch each pool's real history (skip if fixture already exists)
for entry in "${POOLS[@]}"; do
  name=${entry%%:*}
  pool_id=${entry#*:}
  fixture="$FIX_DIR/backtest_${name}.json"
  if [ -f "$fixture" ]; then
    echo "[fixture] $name already exists, skipping fetch"
    continue
  fi
  echo ""
  echo "=== [fetch] $name pool=$pool_id"
  python3 scripts/fetch_backtest_fixture.py \
    --pool-id "$pool_id" --name "$name" --days 500 \
    --out "$fixture"
done

# For each (pool, decay) combo, run the backtest with env overrides
run_one () {
  local name=$1
  local decay_name=$2
  local decay_wad=$3
  local fixture="$FIX_DIR/backtest_${name}.json"
  local output="$RES_DIR/backtest_${name}_${decay_name}.json"

  echo ""
  echo "=== [$name / $decay_name] decay=$decay_wad"
  FIXTURE_PATH_OVERRIDE="$fixture" \
  OUTPUT_PATH_OVERRIDE="$output" \
  EWMA_DECAY_WAD="$decay_wad" \
    forge test --match-test test_backtest_synthetic_accuracy -vv 2>&1 \
    | grep -E "(Fixture|ewmaDecay|tenor_days|rmse_bps|mae_bps|bias_bps|premium95|PASS|FAIL)" \
    || true
}

for entry in "${POOLS[@]}"; do
  name=${entry%%:*}
  run_one "$name" "decay099" 990000000000000000
  run_one "$name" "decay090" 900000000000000000
  run_one "$name" "decay080" 800000000000000000
done

echo ""
echo "Sweep complete. Result files:"
ls -la "$RES_DIR"/backtest_*.json | awk '{print $9, $5}'
