#!/usr/bin/env bash
#
# One-time env migration for PR #916 (asymmetric gate + per-market IRM baselines).
#
# Why this exists: deploy.sh only writes --environment on the INITIAL create and
# skips it on updates (to preserve console-tuned vars). So a code-only redeploy of
# #916 leaves the live function with the pre-#916 env:
#   - POST_THRESHOLD_BPS           (dead name; code now reads POST_INCREASE_*)
#   - unkeyed ACKNOWLEDGED_*        (now IGNORED by the keyed-only code — a market
#                                    with no keyed vars stays disarmed, so its
#                                    IRM-change alert is simply OFF until armed)
# This script reads the live env, transforms it, shows a diff, and (only with
# APPLY=1) writes it back. update-function-configuration --environment REPLACES
# the whole block, so we always read-modify-write — never hand-author the set.
#
# Usage:
#   dry run:  bash migrate_env_916.sh dev
#   apply:    APPLY=1 bash migrate_env_916.sh dev
#   then:     repeat for prod once dev looks right
#
# ⚠ VERIFY the seeded IRM values against live on-chain before APPLY=1 — the
#   numbers below are as-of 2026-06-26 (aave-base 0.90/0.045/0.10/0,
#   aave-mainnet 0.92/0.04/0.10/0). A wrong baseline just mis-pages; pricing is
#   unaffected (pricing always uses live IRM).
set -euo pipefail
ENVIRONMENT="${1:?usage: migrate_env_916.sh <dev|prod>}"
FUNC="${ENVIRONMENT}-risk-premium-oracle-aave-v3-usdc-borrow"
REGION=us-east-1
PROFILE=kairos

cur=$(aws lambda get-function-configuration --function-name "$FUNC" \
        --region "$REGION" --profile "$PROFILE" \
        --query 'Environment.Variables' --output json)

new=$(python3 - "$cur" <<'PY'
import json, sys
e = json.loads(sys.argv[1])
# 1. carry the old up-threshold into the new name (preserve any runtime tuning),
#    then drop the dead var; ensure the new down-threshold exists.
e.setdefault("POST_INCREASE_THRESHOLD_BPS", e.pop("POST_THRESHOLD_BPS", "5"))
e.setdefault("POST_DECREASE_THRESHOLD_BPS", "15")
# 2. drop the stale unkeyed baseline (now ignored by the keyed-only code).
for s in ("U_KINK", "SLOPE1", "SLOPE2", "BASE_RATE"):
    e.pop(f"ACKNOWLEDGED_{s}", None)
# 3. arm per-market baselines (VERIFY against live IRM before applying).
e.update({
    "ACKNOWLEDGED_AAVE_BASE_USDC_BORROW_U_KINK": "0.90",
    "ACKNOWLEDGED_AAVE_BASE_USDC_BORROW_SLOPE1": "0.045",
    "ACKNOWLEDGED_AAVE_BASE_USDC_BORROW_SLOPE2": "0.10",
    "ACKNOWLEDGED_AAVE_BASE_USDC_BORROW_BASE_RATE": "0",
    "ACKNOWLEDGED_AAVE_MAINNET_USDC_BORROW_U_KINK": "0.92",
    "ACKNOWLEDGED_AAVE_MAINNET_USDC_BORROW_SLOPE1": "0.04",
    "ACKNOWLEDGED_AAVE_MAINNET_USDC_BORROW_SLOPE2": "0.10",
    "ACKNOWLEDGED_AAVE_MAINNET_USDC_BORROW_BASE_RATE": "0",
})
print(json.dumps(e))
PY
)

echo "=== env diff (current → migrated) ==="
diff <(echo "$cur" | python3 -m json.tool) \
     <(echo "$new" | python3 -m json.tool) || true

if [ "${APPLY:-0}" = "1" ]; then
  aws lambda update-function-configuration --function-name "$FUNC" \
    --environment "{\"Variables\": $new}" --region "$REGION" --profile "$PROFILE" >/dev/null
  echo "✓ applied to $FUNC"
else
  echo "dry run — re-run with APPLY=1 to apply to $FUNC"
fi
