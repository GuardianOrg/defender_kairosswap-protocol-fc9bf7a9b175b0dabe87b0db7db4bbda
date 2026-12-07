#!/usr/bin/env bash
#
# One-time env migration for the per-chain schedule cutover.
#
# Why this exists: per-oracle settings used to live in the Lambda's environment,
# keyed by the old market key — ORACLE_<KEY>, ACKNOWLEDGED_<KEY>_*,
# BASE_RATE_ORACLE_<KEY>, SIGNAL_<KEY>_* — plus the POST_NETWORK redirect. They now
# live in deploy/schedules.<env>.json and are delivered in the event payload; the
# code no longer reads the env vars. This script reads the live env, CHECKS that
# the schedule file already carries the live ACKNOWLEDGED_* baselines (the file is
# the new source of truth, so it must have absorbed any console tuning first),
# drops the dead keys, shows a diff, and (only with APPLY=1) writes it back.
# update-function-configuration --environment REPLACES the whole block, so we
# always read-modify-write — never hand-author the set.
#
# Kept (deployment-wide): SECRET_NAME, ENVIRONMENT, CONTRACT_WRITES_ENABLED,
# KMS_ORACLE_SIGNER_KEY_ID, RUN_ARCHIVE_BUCKET, RPC_QUORUM_MODE, SLACK_WEBHOOK_URL,
# POST_*_THRESHOLD_BPS, MIN_SIGNER_BALANCE_ETH_<NET>,
# ETH_NODE_URL_<NET>, ALERT_STATE_TTL_DAYS, BALANCE_ALERT_COOLDOWN_HOURS, ...
#
# Usage:
#   dry run:  bash migrate_env_schedules.sh dev
#   apply:    APPLY=1 bash migrate_env_schedules.sh dev
#   then:     repeat for prod once dev looks right
#   FORCE=1   skip the file-vs-live baseline check (you have decided the file wins)
set -euo pipefail
ENVIRONMENT="${1:?usage: migrate_env_schedules.sh <dev|prod>}"
FUNC="${ENVIRONMENT}-risk-premium-oracle-aave-v3-usdc-borrow"
REGION=us-east-1
PROFILE=kairos
HERE="$(cd "$(dirname "$0")" && pwd)"
SCHEDULES_FILE="${SCHEDULES_FILE:-$HERE/schedules.${ENVIRONMENT}.json}"

cur=$(aws lambda get-function-configuration --function-name "$FUNC" \
        --region "$REGION" --profile "$PROFILE" \
        --query 'Environment.Variables' --output json)

new=$(python3 - "$cur" "$SCHEDULES_FILE" "${FORCE:-0}" <<'PY'
import json, sys
e = json.loads(sys.argv[1])
doc = json.load(open(sys.argv[2]))
force = sys.argv[3] == "1"

# old env key → (chain, modelKey)
OLD = {
    "AAVE_MAINNET_USDC_BORROW": ("mainnet", "aaveUsdcBorrow"),
    "AAVE_MAINNET_USDC_BORROW_1D": ("mainnet", "aaveUsdcBorrow1d"),
    "AAVE_BASE_USDC_BORROW": ("base", "aaveUsdcBorrow"),
    "AAVE_MAINNET_USDC_SUPPLY": ("mainnet", "aaveUsdcSupply"),
}
FIELDS = {"U_KINK": "u_kink", "SLOPE1": "slope1", "SLOPE2": "slope2", "BASE_RATE": "base_rate"}

def entry_for(chain, model_key):
    for o in (doc.get("chains", {}).get(chain, {}).get("oracles") or []):
        if o.get("modelKey") == model_key:
            return o
    return None

problems = []
for old, (chain, mk) in OLD.items():
    live = {f: e.get(f"ACKNOWLEDGED_{old}_{suf}") for suf, f in FIELDS.items()}
    if all(v is None for v in live.values()):
        continue
    ent = entry_for(chain, mk)
    ack = (ent or {}).get("acknowledgedIrm")
    if ent is None or ack is None:
        problems.append(f"live ACKNOWLEDGED_{old}_* exists but {chain}/{mk} has no acknowledgedIrm in the file")
        continue
    for f, v in live.items():
        if v is not None and abs(float(v) - float(ack.get(f, "nan"))) > 1e-12:
            problems.append(f"{chain}/{mk}.acknowledgedIrm.{f}={ack.get(f)} != live ACKNOWLEDGED_{old}_{f.upper()}={v}")
    oracle = e.get(f"ORACLE_{old}")
    if oracle and ent.get("riskPremiumContract", "").lower() != oracle.lower():
        problems.append(f"{chain}/{mk}.riskPremiumContract={ent.get('riskPremiumContract')} != live ORACLE_{old}={oracle}")
if problems and not force:
    print("REFUSING: the schedule file does not match the live env — absorb these first "
          "(or FORCE=1 if the file is intended to win):", file=sys.stderr)
    for p in problems:
        print("  - " + p, file=sys.stderr)
    sys.exit(2)

DEAD_PREFIXES = ("ORACLE_", "ACKNOWLEDGED_", "BASE_RATE_ORACLE_", "SIGNAL_")
DEAD_EXACT = {"POST_NETWORK", "CHAIN_ID", "NETWORK", "MIN_SIGNER_BALANCE_ETH"}
for k in list(e):
    if k in DEAD_EXACT or any(k.startswith(p) for p in DEAD_PREFIXES):
        e.pop(k)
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
