#!/bin/bash

# Deploys the Risk Premium Oracle Lambda as a Docker container image and
# creates ONE EventBridge Scheduler schedule PER CHAIN from the checked-in
# schedule file deploy/schedules.<env>.json. Each schedule's payload lists that
# chain's oracles ({riskPremiumContract, modelKey, tenors, …}); the handler runs
# them in order, so same-chain sends from the single signer are serialized by
# construction and chains run in parallel. Source lives at
# packages/lambdas/pricing_oracle_victory/; the deployed function name keeps its
# historical `<env>-risk-premium-oracle-aave-v3-usdc-borrow` so alarms, IAM
# trust and dashboards stay put.
#
# Usage: bash deploy.sh [dev|prod] [merge|code]
#
# Image tags are PER-ENVIRONMENT and content-addressed: `<env>-<short-sha>`
# (matching the kairos-indexer convention), never a shared `:latest`. The ECR
# repo is IMMUTABLE, so a tag always names exactly one artifact for its whole
# life — `prod-abc1234` cannot silently come to mean different bits later.
#
# Two ways to put code in prod:
#
#   1. PROMOTE (preferred) — re-tag the EXACT digest dev already verified:
#          PROMOTE_FROM=dev bash deploy.sh prod
#      No rebuild: the `dev-<sha>` manifest is re-tagged `prod-<sha>`, so prod
#      provably runs the bits dev ran. Requires `dev-<sha>` to exist for the
#      CURRENT commit — i.e. deploy dev first, verify it, then promote.
#      Opt-in by design: nothing auto-resolves a digest behind your back.
#
#   2. BUILD — omit PROMOTE_FROM and prod builds from the local working tree.
#      Fine for a first bring-up, but note the artifact is then NOT the one dev
#      tested unless the tree is byte-identical.
#
# Re-running on an already-pushed tag is idempotent, not an error: the existing
# digest is reused and the build/push is skipped (this is what makes an IMMUTABLE
# repo comfortable to hand-run). A DIRTY working tree gets a
# `<env>-<sha>-dirty.<treehash>` tag so uncommitted edits can never masquerade as
# the committed sha — deterministic for a given tree, so it stays idempotent too.
#
# Required env vars before running:
#   KMS_ORACLE_SIGNER_KEY_ID      — KMS key UUID whose derived address is in every
#                                    enabled oracle's signer set (checked on deploy).
#
# Optional:
#   SCHEDULES_FILE=<path>         — default deploy/schedules.<env>.json. The image
#                                    always carries the checked-in file, which the
#                                    daily digest reads for its market list, so an
#                                    override here should be a temporary experiment.
#   DEPLOY_PLAN=1                 — validate + print what WOULD change (payloads,
#                                    schedule/alarm create/delete sets) and exit;
#                                    touches neither AWS nor Docker
#   KEEP_SCHEDULES=1 / KEEP_ALARMS=1 — print instead of deleting stale ones
#   RESERVED_CONCURRENCY=<n|off>  — set/clear the function's reserved concurrency
#                                    (default: leave as is; see README, "Scaling")
#
# Which oracles run, with which model, tenors and knobs, is DATA in the schedule
# file — adding an oracle is an entry there, never an edit to this script.
set -euo pipefail

# -------- Config --------
ENVIRONMENT=${1:-dev}
ENV_MODE=${2:-merge}               # merge | code. merge (default) folds the managed
                                   # env vars (SECRET_NAME, ENVIRONMENT,
                                   # CONTRACT_WRITES_ENABLED, KMS key) into the
                                   # existing set WITHOUT clobbering console-set vars
                                   # like SLACK_WEBHOOK_URL — required so existing
                                   # functions actually receive the write-guard flag.
                                   # code = skip env updates entirely (legacy).
REGION="us-east-1"
PROFILE="kairos"
LAMBDA_FUNCTION_NAME="${ENVIRONMENT}-risk-premium-oracle-aave-v3-usdc-borrow"
LAMBDA_TIMEOUT=600          # 10 min. Must stay BELOW the 15-min schedule so a
                            # stalled run can never overlap the next tick (which
                            # would double-read state and race a duplicate post).
                            # A normal gate+post is seconds; sized so the poster's
                            # worst-case retry ladder (MAX_RETRIES × 120s receipt
                            # waits ≈ 370s, see output/poster.py) fits with room
                            # for a second market — 300s did not, so a slow-to-mine
                            # tx guaranteed a hard kill (2026-08-30 prod incident).
LAMBDA_MEMORY=3008          # 3 GB — default AWS account cap. Bump to 10240 only
                            # after requesting a Lambda memory limit increase from
                            # AWS Support (existing dev-pricing-oracle runs fine
                            # at 3008 with 5000 MC paths).
ECR_REPO_NAME="kairos-risk-premium-oracle-aave-v3-usdc-borrow"
ALERTS_SNS_TOPIC_ARN="arn:aws:sns:us-east-1:453229563488:kairos-alerts"  # → AWS Chatbot → Slack #log-aws

SCHEDULES_FILE="${SCHEDULES_FILE:-$(cd "$(dirname "$0")/.." && pwd)/deploy/schedules.${ENVIRONMENT}.json}"

# KMS oracle signer key (must be set per environment before running deploy)
KMS_ORACLE_SIGNER_KEY_ID="${KMS_ORACLE_SIGNER_KEY_ID:?KMS_ORACLE_SIGNER_KEY_ID env var is required}"

# EventBridge Scheduler — one schedule per chain, in a per-environment group so
# the AWS/Scheduler metrics (and the alarm on them) are scoped to this function.
# Cadence comes from the schedule file (default rate(15 minutes)). The lambda
# self-gates each tick (posting bars / heartbeat), so a tight schedule costs RPC
# reads + model compute, not a tx per tick.
# PREREQUISITE, enforced below per enabled oracle: the oracle's
# `minUpdateIntervalSec` must sit ≤ (period − JITTER_MARGIN_SEC), or drift posts
# closer together than the interval revert `UpdateTooFrequent`.
SCHEDULE_GROUP="kairos-victory-${ENVIRONMENT}"
SCHEDULER_TIMEZONE="UTC"
LEGACY_SCHEDULER_NAME="${LAMBDA_FUNCTION_NAME}-schedule"   # pre-per-chain single schedule (group default)

# IAM roles
# The Victory oracle runs on its OWN execution role: it is the only principal the
# oracle signer key policy allows to call kms:Sign, and its trust policy is pinned
# to the Victory function ARNs (deploy/iam/victory-oracle-role-trust.json) so no
# other lambda can assume it. Its permissions are exactly what this lambda needs —
# oracle key, crank-oracles secrets, run-archive bucket — and nothing else
# (deploy/iam/victory-oracle-role-policy.json, re-applied on every deploy).
# Never share this role with another function; the keeper has its own
# (kairos-lambda-kms-signer-role) and public lambdas use kairos-lambda-public-role.
LAMBDA_ROLE_NAME="kairos-lambda-victory-oracle-role"
LAMBDA_ROLE_POLICY_NAME="VictoryOracleAccess"
SCHEDULER_ROLE_NAME="kairos-eventbridge-scheduler-role"

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m'

echo -e "${GREEN}🚀 Deploying ${LAMBDA_FUNCTION_NAME} (Docker) and scheduler...${NC}"

if ! command -v aws >/dev/null 2>&1; then
  echo -e "${RED}❌ AWS CLI not found.${NC}"; exit 1
fi

if ! aws sts get-caller-identity --profile "$PROFILE" >/dev/null 2>&1; then
  echo -e "${RED}❌ Not logged in with profile '$PROFILE'.${NC}"; exit 1
fi

# -------- Schedule file (the source of truth for what runs) --------
PKG_DIR="$(cd "$(dirname "$0")/.." && pwd)"

# SwapCore proxy per chain, read from the hardhat deployment artifacts
# (packages/hardhat/deployments/<net>/SwapCore.json) and set as SWAP_CORE_<NET>
# on create and on every merge. An entry with a settlementGate or an
# inventoryLean block refuses to build without it, so a function that lacked
# it would drop those entries at every tick. A chain with no artifact is
# skipped; an explicit SWAP_CORE_<NET> in the deploy environment wins. The
# same values are exported into this shell for the schedule validation.
SWAP_CORE_JSON=$(python3 - "$PKG_DIR/../../hardhat/deployments" <<'PY'
import json, os, sys
root = sys.argv[1]
out = {}
for net in ("mainnet", "base", "sepolia"):
    key = f"SWAP_CORE_{net.upper()}"
    if os.environ.get(key):
        out[key] = os.environ[key]
        continue
    path = os.path.join(root, net, "SwapCore.json")
    if os.path.exists(path):
        out[key] = json.load(open(path))["address"]
print(json.dumps(out))
PY
)
# Export them here too: the schedule validation below resolves every entry the
# way the lambda does, and an entry with a gate or a lean needs the address.
eval "$(python3 -c 'import json, shlex, sys
for k, v in json.loads(sys.argv[1]).items(): print(f"export {k}={shlex.quote(v)}")' "$SWAP_CORE_JSON")"
if [ ! -f "$SCHEDULES_FILE" ]; then
  echo -e "${RED}✖ schedule file not found: ${SCHEDULES_FILE}${NC}"; exit 1
fi
echo -e "${YELLOW}📋 Validating ${SCHEDULES_FILE}...${NC}"
if ! (cd "$PKG_DIR" && python3 -m schedules validate "$SCHEDULES_FILE" --timeout "$LAMBDA_TIMEOUT"); then
  echo -e "${RED}✖ schedule file failed validation — nothing deployed.${NC}"; exit 1
fi
# TSVs: chains = network, period_sec, expression, payload-json (enabled entries only)
#       oracles = network, address, label, public-rpc (enabled entries only)
CHAINS_TSV="$(cd "$PKG_DIR" && python3 -m schedules chains "$SCHEDULES_FILE")"
ORACLES_TSV="$(cd "$PKG_DIR" && python3 -m schedules oracles "$SCHEDULES_FILE")"
LABELS="$(cd "$PKG_DIR" && python3 -m schedules labels "$SCHEDULES_FILE")"
if [ -z "$CHAINS_TSV" ]; then
  echo -e "${RED}✖ ${SCHEDULES_FILE} has no enabled oracles — nothing to deploy.${NC}"; exit 1
fi
N_CHAINS=$(printf '%s\n' "$CHAINS_TSV" | grep -c .)
# bash 3.2 (macOS) has no associative arrays: look the period up in the TSV.
period_for() { printf '%s\n' "$CHAINS_TSV" | awk -F'\t' -v n="$1" '$1 == n {print $2; exit}'; }
while IFS=$'\t' read -r NETWORK PERIOD EXPR PAYLOAD; do
  if [ "$LAMBDA_TIMEOUT" -ge "$PERIOD" ]; then
    echo -e "${RED}✖ ${NETWORK}: Lambda timeout ${LAMBDA_TIMEOUT}s must be < schedule period ${PERIOD}s (ticks would overlap).${NC}"; exit 1
  fi
done <<< "$CHAINS_TSV"

# -------- Guard: oracle cadence must allow the schedule (with margin) --------
# A drift-triggered post that lands sooner than the oracle's minUpdateIntervalSec
# reverts `UpdateTooFrequent`. Two consecutive ticks are only ~period apart by
# wall clock, but EventBridge delivery latency + L2 block-timestamp drift can
# shrink the gap the contract actually sees — so the live interval must sit a
# margin BELOW the period. Fail fast (before the Docker build) if ANY enabled
# oracle exceeds it. Best-effort: if a read can't be made (no cast / RPC) we
# WARN and continue rather than block.
JITTER_MARGIN_SEC=300                                           # EventBridge + L2 block-time variance
check_oracle_cadence() {
  local label="$1" oracle_addr="$2" rpc_url="$3" max_safe="$4"
  if ! command -v cast >/dev/null 2>&1 || [ -z "$oracle_addr" ] || [ -z "$rpc_url" ]; then
    echo -e "${YELLOW}⚠ cast/RPC/addr unavailable for ${label} — skipping cadence guard (verify manually).${NC}"
    return 0
  fi
  local live
  if ! live=$(cast call "$oracle_addr" "minUpdateIntervalSec()(uint256)" --rpc-url "$rpc_url" 2>/dev/null); then
    echo -e "${YELLOW}⚠ Could not read minUpdateIntervalSec from ${label} ${oracle_addr} — skipping cadence guard (verify manually).${NC}"
    return 0
  fi
  live="${live%% *}"   # strip any trailing unit hint
  if [ -n "$live" ] && [ "$live" -gt "$max_safe" ] 2>/dev/null; then
    echo -e "${RED}✖ ${label} oracle minUpdateIntervalSec=${live}s > safe max ${max_safe}s${NC}"
    echo -e "${RED}  (schedule period − ${JITTER_MARGIN_SEC}s jitter margin). Lower it${NC}"
    echo -e "${RED}  (queueMinUpdateIntervalChange), confirm it activated, then redeploy.${NC}"
    exit 1
  fi
  echo -e "${GREEN}✓ ${label} oracle minUpdateIntervalSec=${live}s ≤ safe max ${max_safe}s${NC}"
}
# The single most likely launch-day failure, invisible until the first live post:
# the KMS key we sign with is not one the oracle trusts (review/TODO.md F2).
SIGNER_ADDR="$(cd "$PKG_DIR" && AWS_PROFILE="$PROFILE" AWS_REGION="$REGION" python3 -c \
  'import sys; from output.kms_signer import KmsSigner; print(KmsSigner(sys.argv[1], region=sys.argv[2]).get_ethereum_address())' \
  "$KMS_ORACLE_SIGNER_KEY_ID" "$REGION" 2>/dev/null || true)"
check_oracle_signer() {
  local label="$1" oracle_addr="$2" rpc_url="$3"
  if ! command -v cast >/dev/null 2>&1 || [ -z "$SIGNER_ADDR" ] || [ -z "$rpc_url" ]; then
    echo -e "${YELLOW}⚠ cast/RPC/signer unavailable for ${label} — skipping isSigner guard (verify manually).${NC}"
    return 0
  fi
  local ok
  if ! ok=$(cast call "$oracle_addr" "isSigner(address)(bool)" "$SIGNER_ADDR" --rpc-url "$rpc_url" 2>/dev/null); then
    echo -e "${YELLOW}⚠ Could not read isSigner on ${label} ${oracle_addr} — skipping isSigner guard (verify manually).${NC}"
    return 0
  fi
  if [ "${ok%% *}" != "true" ]; then
    echo -e "${RED}✖ ${label}: signer ${SIGNER_ADDR} is NOT in the oracle's signer set — every post would revert.${NC}"
    exit 1
  fi
  echo -e "${GREEN}✓ ${label} trusts signer ${SIGNER_ADDR}${NC}"
}
while IFS=$'\t' read -r NETWORK ADDR LABEL RPC; do
  check_oracle_cadence "$LABEL" "$ADDR" "$RPC" $(( $(period_for "$NETWORK") - JITTER_MARGIN_SEC ))
  check_oracle_signer "$LABEL" "$ADDR" "$RPC"
done <<< "$ORACLES_TSV"

# -------- DEPLOY_PLAN: show what would change, touch nothing --------
if [ "${DEPLOY_PLAN:-0}" = "1" ]; then
  echo -e "${YELLOW}📝 DEPLOY_PLAN=1 — no AWS writes, no Docker build.${NC}"
  echo "Function: ${LAMBDA_FUNCTION_NAME}  timeout=${LAMBDA_TIMEOUT}s memory=${LAMBDA_MEMORY}MB"
  echo "Schedule group: ${SCHEDULE_GROUP}"
  while IFS=$'\t' read -r NETWORK PERIOD EXPR PAYLOAD; do
    echo "--- ${LAMBDA_FUNCTION_NAME}-${NETWORK}  ${EXPR}"
    printf '%s' "$PAYLOAD" | python3 -m json.tool
  done <<< "$CHAINS_TSV"
  EXISTING=$(aws scheduler list-schedules --group-name "$SCHEDULE_GROUP" --name-prefix "${LAMBDA_FUNCTION_NAME}-" \
    --region "$REGION" --profile "$PROFILE" --query 'Schedules[].Name' --output text 2>/dev/null | tr '\t' '\n')
  echo "Existing schedules in group: ${EXISTING:-(none)}"
  aws scheduler get-schedule --name "$LEGACY_SCHEDULER_NAME" --region "$REGION" --profile "$PROFILE" >/dev/null 2>&1 \
    && echo "Legacy schedule ${LEGACY_SCHEDULER_NAME} exists → would be DELETED" || true
  echo "Liveness alarms wanted:"; printf '%s\n' "$LABELS" | sed "s/^/  ${LAMBDA_FUNCTION_NAME}-not-running-/"
  echo "Existing liveness alarms:"
  aws cloudwatch describe-alarms --alarm-name-prefix "${LAMBDA_FUNCTION_NAME}-not-running-" \
    --region "$REGION" --profile "$PROFILE" --query 'MetricAlarms[].AlarmName' --output text 2>/dev/null | tr '\t' '\n' | sed 's/^/  /'
  exit 0
fi

ACCOUNT_ID=$(aws sts get-caller-identity --profile "$PROFILE" --query Account --output text)
ECR_URI="${ACCOUNT_ID}.dkr.ecr.${REGION}.amazonaws.com/${ECR_REPO_NAME}"

# -------- Helpers --------
wait_for_lambda_ready() {
  local fn="$1"
  local max_attempts=60
  local attempt=1
  local sleep_seconds=5
  while [ $attempt -le $max_attempts ]; do
    local state
    local last_update
    state=$(aws lambda get-function-configuration \
      --function-name "$fn" \
      --region "$REGION" \
      --profile "$PROFILE" \
      --query 'State' --output text 2>/dev/null || echo "")
    last_update=$(aws lambda get-function-configuration \
      --function-name "$fn" \
      --region "$REGION" \
      --profile "$PROFILE" \
      --query 'LastUpdateStatus' --output text 2>/dev/null || echo "")
    if [ "$state" = "Active" ] && [ "$last_update" = "Successful" ]; then
      return 0
    fi
    echo -e "${YELLOW}  Waiting for ${fn} to be ready (state=${state}, update=${last_update})...${NC}"
    attempt=$((attempt + 1))
    sleep $sleep_seconds
  done
  echo -e "${RED}❌ Timeout waiting for ${fn} to become Active/Successful${NC}"
  return 1
}

# -------- Resolve this deploy's image tag --------
# `<env>-<short-sha>`, so dev and prod NEVER share a tag and every tag names the
# commit it was built from. A dirty tree appends `-dirty.<treehash>`: the sha
# alone would be a lie about the contents, and the tree hash keeps the tag
# deterministic (same edits → same tag → still idempotent).
cd "$(dirname "$0")/.."
GIT_SHA="$(git rev-parse --short HEAD)"
# "Dirty" must mean "the IMAGE differs from the commit", so this mirrors the
# Docker build context: scoped to `.` (unrelated monorepo edits are irrelevant)
# and excluding the tracked paths `.dockerignore` drops. Editing deploy tooling
# therefore does NOT produce a `-dirty` image tag — the artifact is unchanged.
# Keep these exclusions in sync with .dockerignore (only its tracked entries
# matter; __pycache__/*.pyc/.pytest_cache are already gitignored).
# Untracked files count too — a new module changes the image as much as an edit.
DIRTY_STATUS="$(git status --porcelain -- . \
  ':(exclude)deploy' ':(exclude)run_local.py' 2>/dev/null || true)"
TREE_HASH=""
if [ -n "$DIRTY_STATUS" ]; then
  TREE_HASH="$( { git diff HEAD -- . ':(exclude)deploy' ':(exclude)run_local.py'; \
                  printf '%s' "$DIRTY_STATUS"; } | shasum | cut -c1-8)"
  IMAGE_TAG="${ENVIRONMENT}-${GIT_SHA}-dirty.${TREE_HASH}"
  echo -e "${YELLOW}⚠ Working tree is DIRTY — tagging ${IMAGE_TAG}${NC}"
  echo -e "${YELLOW}  (commit first if this is meant to be a reproducible deploy)${NC}"
else
  IMAGE_TAG="${ENVIRONMENT}-${GIT_SHA}"
fi
IMAGE_URI="${ECR_URI}:${IMAGE_TAG}"

# Create repo if not exists (IMMUTABLE: a tag is bound to one artifact forever).
aws ecr describe-repositories --repository-names "$ECR_REPO_NAME" \
  --region "$REGION" --profile "$PROFILE" >/dev/null 2>&1 || \
aws ecr create-repository --repository-name "$ECR_REPO_NAME" \
  --image-tag-mutability IMMUTABLE \
  --region "$REGION" --profile "$PROFILE" >/dev/null

# Digest currently behind a tag, or empty if the tag does not exist.
tag_digest() {
  aws ecr describe-images --repository-name "$ECR_REPO_NAME" \
    --image-ids imageTag="$1" --region "$REGION" --profile "$PROFILE" \
    --query 'imageDetails[0].imageDigest' --output text 2>/dev/null | grep -E '^sha256:' || true
}

EXISTING_DIGEST="$(tag_digest "$IMAGE_TAG")"

if [ -n "${PROMOTE_FROM:-}" ]; then
  # -------- Promote: re-tag a verified digest, never rebuild --------
  # Mirror the dirty suffix so a dirty dev deploy promotes the matching artifact
  # (plain `&&` here would return non-zero on a clean tree and trip `set -e`).
  SRC_TAG="${PROMOTE_FROM}-${GIT_SHA}"
  if [ -n "$TREE_HASH" ]; then
    SRC_TAG="${SRC_TAG}-dirty.${TREE_HASH}"
  fi
  echo -e "${YELLOW}🔁 Promoting ${SRC_TAG} → ${IMAGE_TAG} (no rebuild)...${NC}"
  SRC_DIGEST="$(tag_digest "$SRC_TAG")"
  if [ -z "$SRC_DIGEST" ]; then
    echo -e "${RED}✖ No image tagged ${SRC_TAG} in ${ECR_REPO_NAME}.${NC}"
    echo -e "${RED}  Deploy ${PROMOTE_FROM} at THIS commit first, verify it, then promote.${NC}"
    exit 1
  fi
  if [ -n "$EXISTING_DIGEST" ]; then
    # Target tag already exists — fine only if it is already the same artifact.
    if [ "$EXISTING_DIGEST" = "$SRC_DIGEST" ]; then
      echo -e "${GREEN}✓ ${IMAGE_TAG} already points at ${SRC_DIGEST} — nothing to promote.${NC}"
    else
      echo -e "${RED}✖ ${IMAGE_TAG} already exists on a DIFFERENT digest (repo is IMMUTABLE).${NC}"
      echo -e "${RED}    existing: ${EXISTING_DIGEST}${NC}"
      echo -e "${RED}    promoting: ${SRC_DIGEST}${NC}"
      echo -e "${RED}  Commit the change so it gets its own tag.${NC}"
      exit 1
    fi
  else
    # Re-tag by re-registering the SAME manifest under the new tag. Immutability
    # is per-tag, not per-manifest, so this is allowed and copies no layers.
    MANIFEST="$(aws ecr batch-get-image --repository-name "$ECR_REPO_NAME" \
      --image-ids imageTag="$SRC_TAG" --region "$REGION" --profile "$PROFILE" \
      --query 'images[0].imageManifest' --output text)"
    aws ecr put-image --repository-name "$ECR_REPO_NAME" \
      --image-tag "$IMAGE_TAG" --image-manifest "$MANIFEST" \
      --region "$REGION" --profile "$PROFILE" >/dev/null
    echo -e "${GREEN}✓ Promoted digest ${SRC_DIGEST}${NC}"
  fi
elif [ -n "$EXISTING_DIGEST" ]; then
  # -------- Already pushed: reuse, don't rebuild --------
  # What makes an IMMUTABLE repo safe to hand-run: re-running the same command on
  # the same commit is a no-op that redeploys the identical artifact.
  echo -e "${GREEN}✓ ${IMAGE_TAG} already in ECR (${EXISTING_DIGEST}) — skipping build/push.${NC}"
else
  # -------- Build + push --------
  echo -e "${YELLOW}📦 Building Docker image (${IMAGE_TAG})...${NC}"
  docker build --platform linux/amd64 \
    --build-arg GIT_COMMIT="$GIT_SHA" \
    -t "${ECR_REPO_NAME}:${IMAGE_TAG}" .

  # The daily digest reads deploy/schedules.<env>.json INSIDE the image to know
  # which oracles should have ticked (.dockerignore exempts the schedule files
  # from the deploy/ exclusion). Fail here, not as a warning in tomorrow's logs.
  if ! docker run --rm --platform linux/amd64 --entrypoint test \
      "${ECR_REPO_NAME}:${IMAGE_TAG}" -f "/var/task/deploy/schedules.${ENVIRONMENT}.json"; then
    echo -e "${RED}❌ deploy/schedules.${ENVIRONMENT}.json is not in the image — check .dockerignore${NC}"
    exit 1
  fi

  echo -e "${YELLOW}📤 Pushing to ECR...${NC}"
  aws ecr get-login-password --region "$REGION" --profile "$PROFILE" | \
    docker login --username AWS --password-stdin "${ACCOUNT_ID}.dkr.ecr.${REGION}.amazonaws.com"

  docker tag "${ECR_REPO_NAME}:${IMAGE_TAG}" "$IMAGE_URI"
  docker push "$IMAGE_URI"
fi

# -------- Create or Update Lambda --------
ROLE_ARN="arn:aws:iam::${ACCOUNT_ID}:role/${LAMBDA_ROLE_NAME}"
FUNCTION_EXISTS=false
if aws lambda get-function --function-name "$LAMBDA_FUNCTION_NAME" \
  --region "$REGION" --profile "$PROFILE" >/dev/null 2>&1; then
  FUNCTION_EXISTS=true
fi

# Environment variables — ONLY used for initial create; updates MERGE the managed
# set (below, plus SWAP_CORE_<NET> from the deployment artifacts) into the existing
# one so console-set vars (SLACK_WEBHOOK_URL, tuned POST_*_THRESHOLD_BPS) survive. HEARTBEAT_HOURS and TENOR_MARKUP_* were removed
# from dev/prod on 2026-10-21 (in-code defaults apply) — never add them here. Everything
# per-oracle (addresses, IRM ack baseline, posting bars, signal tuning) lives in
# the schedule file, not here.
# Contract writes: prod runs live; every other environment defaults to dry-run
# (override per invocation with event {"enable_writes": true} or {"dry_run": false}).
# An explicit CONTRACT_WRITES_ENABLED in the deploy environment overrides the
# derivation — e.g. bring up a NEW prod function in dry-run for verification.
if [[ -z "${CONTRACT_WRITES_ENABLED:-}" ]]; then
  if [[ "$ENVIRONMENT" == "prod" ]]; then
    CONTRACT_WRITES_ENABLED="true"
  else
    CONTRACT_WRITES_ENABLED="false"
  fi
fi

# Read-integrity / archival (optional): RPC_QUORUM_MODE defaults IN CODE from
# CONTRACT_WRITES_ENABLED (live→require, dry-run→warn) — only set to override.
# RUN_ARCHIVE_BUCKET enables the per-run S3 forensic record; empty → disabled.
# Both runtime-tunable later via update-function-configuration (see README).
# Built as JSON, not CLI shorthand: shorthand rejects an empty trailing value
# (`RUN_ARCHIVE_BUCKET=}`), and unset knobs are omitted so the in-code defaults apply.
ENV_VARS=$(python3 -c "
import json
d = {
    'SECRET_NAME': 'kairos/lambda/crank-oracles/${ENVIRONMENT}',
    'KMS_ORACLE_SIGNER_KEY_ID': '${KMS_ORACLE_SIGNER_KEY_ID}',
    'ENVIRONMENT': '${ENVIRONMENT}',
    'CONTRACT_WRITES_ENABLED': '${CONTRACT_WRITES_ENABLED}',
}
if '${RPC_QUORUM_MODE:-}':
    d['RPC_QUORUM_MODE'] = '${RPC_QUORUM_MODE:-}'
if '${RUN_ARCHIVE_BUCKET:-}':
    d['RUN_ARCHIVE_BUCKET'] = '${RUN_ARCHIVE_BUCKET:-}'
d.update(json.loads('${SWAP_CORE_JSON}'))
print(json.dumps(d))
")

if [ "$FUNCTION_EXISTS" = true ]; then
  echo -e "${YELLOW}🔄 Updating Lambda code...${NC}"
  aws lambda update-function-code \
    --function-name "$LAMBDA_FUNCTION_NAME" \
    --image-uri "$IMAGE_URI" \
    --region "$REGION" --profile "$PROFILE" >/dev/null

  wait_for_lambda_ready "$LAMBDA_FUNCTION_NAME"

  if [[ "$ENV_MODE" == "merge" ]]; then
    # Fold the deploy-managed env vars into the existing set, preserving
    # console-set vars (SLACK_WEBHOOK_URL, tuned POST_* thresholds).
    echo -e "${YELLOW}⚙️  Updating Lambda configuration (merging managed env vars)...${NC}"
    EXISTING=$(aws lambda get-function-configuration \
      --function-name "$LAMBDA_FUNCTION_NAME" \
      --region "$REGION" --profile "$PROFILE" \
      --query 'Environment.Variables' --output json 2>/dev/null || echo '{}')
    MERGED=$(echo "$EXISTING" | python3 -c "
import sys, json
d = json.load(sys.stdin) or {}
d['SECRET_NAME'] = 'kairos/lambda/crank-oracles/${ENVIRONMENT}'
d['ENVIRONMENT'] = '${ENVIRONMENT}'
d['CONTRACT_WRITES_ENABLED'] = '${CONTRACT_WRITES_ENABLED}'
d['KMS_ORACLE_SIGNER_KEY_ID'] = '${KMS_ORACLE_SIGNER_KEY_ID}'
# Fold in the optional read-integrity/archival knobs only when the deployer
# passed them — an unset knob preserves whatever the function already has
# (console-tuned or absent → the in-code default).
if '${RUN_ARCHIVE_BUCKET:-}':
    d['RUN_ARCHIVE_BUCKET'] = '${RUN_ARCHIVE_BUCKET:-}'
if '${RPC_QUORUM_MODE:-}':
    d['RPC_QUORUM_MODE'] = '${RPC_QUORUM_MODE:-}'
# SwapCore proxy per chain, from the deployment artifacts (see SWAP_CORE_JSON).
d.update(json.loads('${SWAP_CORE_JSON}'))
print(json.dumps(d))
")
    aws lambda update-function-configuration \
      --function-name "$LAMBDA_FUNCTION_NAME" \
      --role "$ROLE_ARN" \
      --timeout "$LAMBDA_TIMEOUT" \
      --memory-size "$LAMBDA_MEMORY" \
      --environment "{\"Variables\": $MERGED}" \
      --region "$REGION" --profile "$PROFILE" >/dev/null
  else
    echo -e "${YELLOW}⚙️  Updating Lambda configuration (code-only, preserving env vars)...${NC}"
    aws lambda update-function-configuration \
      --function-name "$LAMBDA_FUNCTION_NAME" \
      --role "$ROLE_ARN" \
      --timeout "$LAMBDA_TIMEOUT" \
      --memory-size "$LAMBDA_MEMORY" \
      --region "$REGION" --profile "$PROFILE" >/dev/null
  fi

  wait_for_lambda_ready "$LAMBDA_FUNCTION_NAME"
else
  echo -e "${YELLOW}🆕 Creating Lambda function...${NC}"
  aws lambda create-function \
    --function-name "$LAMBDA_FUNCTION_NAME" \
    --package-type Image \
    --code ImageUri="$IMAGE_URI" \
    --role "$ROLE_ARN" \
    --timeout "$LAMBDA_TIMEOUT" \
    --memory-size "$LAMBDA_MEMORY" \
    --architectures x86_64 \
    --environment "{\"Variables\": $ENV_VARS}" \
    --region "$REGION" --profile "$PROFILE" >/dev/null

  wait_for_lambda_ready "$LAMBDA_FUNCTION_NAME"
fi

FUNCTION_ARN="arn:aws:lambda:${REGION}:${ACCOUNT_ID}:function:${LAMBDA_FUNCTION_NAME}"

# -------- Disable async retries --------
# The scheduler invokes this function ASYNCHRONOUSLY, and Lambda's default for
# async invocations is 2 automatic re-runs on error. For a stateless 15-minute
# metronome those retries are strictly worse than waiting for the next tick:
# each re-run recomputes from live state anyway, re-executes markets that
# already posted, and — when the error was an `UpdateTooFrequent` cadence
# bounce — lands inside the oracle's `minUpdateIntervalSec` window again,
# turning one benign race into three identical crash alerts (observed
# 2026-08-26 23:51Z on prod mainnet). Idempotent. `update` rather than `put`:
# put replaces the whole config, wiping any OnFailure destination or event-age
# setting added outside this script; update touches only the retry count. On a
# function with NO existing config (first deploy) update 404s with
# ResourceNotFoundException, and there is nothing to wipe — fall back to put
# ONLY in that case. Any other failure (throttle, auth, transient) fails the
# deploy rather than letting put clobber an existing config.
# A tick that cannot START within ASYNC_MAX_EVENT_AGE_SEC (throttled, queued) is
# dropped rather than run late into the next tick's window; the drop is visible
# on AWS/Lambda AsyncEventsDropped (alarmed below). Must stay < every period.
ASYNC_MAX_EVENT_AGE_SEC=300
echo -e "${YELLOW}⚙️  Disabling async invoke retries (next tick supersedes)...${NC}"
if ! UPDATE_ERR=$(aws lambda update-function-event-invoke-config \
  --function-name "$LAMBDA_FUNCTION_NAME" \
  --maximum-retry-attempts 0 \
  --maximum-event-age-in-seconds "$ASYNC_MAX_EVENT_AGE_SEC" \
  --region "$REGION" --profile "$PROFILE" 2>&1 >/dev/null); then
  if echo "$UPDATE_ERR" | grep -q "ResourceNotFoundException"; then
    aws lambda put-function-event-invoke-config \
      --function-name "$LAMBDA_FUNCTION_NAME" \
      --maximum-retry-attempts 0 \
      --maximum-event-age-in-seconds "$ASYNC_MAX_EVENT_AGE_SEC" \
      --region "$REGION" --profile "$PROFILE" >/dev/null
  else
    echo -e "${RED}❌ update-function-event-invoke-config failed:${NC}" >&2
    echo "$UPDATE_ERR" >&2
    exit 1
  fi
fi

# -------- Ensure Scheduler Role exists --------
echo -e "${YELLOW}🔐 Ensuring Scheduler role exists...${NC}"
if ! aws iam get-role --role-name "$SCHEDULER_ROLE_NAME" --profile "$PROFILE" >/dev/null 2>&1; then
  TRUST_POLICY=$(cat <<EOF
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": { "Service": "scheduler.amazonaws.com" },
      "Action": "sts:AssumeRole"
    }
  ]
}
EOF
)
  echo "$TRUST_POLICY" > /tmp/scheduler-trust.json
  aws iam create-role \
    --role-name "$SCHEDULER_ROLE_NAME" \
    --assume-role-policy-document file:///tmp/scheduler-trust.json \
    --profile "$PROFILE" >/dev/null
else
  TRUST_POLICY=$(cat <<EOF
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": { "Service": "scheduler.amazonaws.com" },
      "Action": "sts:AssumeRole"
    }
  ]
}
EOF
)
  echo "$TRUST_POLICY" > /tmp/scheduler-trust.json
  aws iam update-assume-role-policy \
    --role-name "$SCHEDULER_ROLE_NAME" \
    --policy-document file:///tmp/scheduler-trust.json \
    --profile "$PROFILE" >/dev/null || true
fi

# Small wait for IAM role propagation
sleep 5

# Attach inline policy allowing invoke of this Lambda (idempotent)
INVOKE_POLICY=$(cat <<EOF
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["lambda:InvokeFunction"],
      "Resource": ["${FUNCTION_ARN}"]
    }
  ]
}
EOF
)
echo "$INVOKE_POLICY" > /tmp/scheduler-invoke-policy.json
aws iam put-role-policy \
  --role-name "$SCHEDULER_ROLE_NAME" \
  --policy-name "Invoke-${LAMBDA_FUNCTION_NAME}" \
  --policy-document file:///tmp/scheduler-invoke-policy.json \
  --profile "$PROFILE" >/dev/null

SCHEDULER_ROLE_ARN="arn:aws:iam::${ACCOUNT_ID}:role/${SCHEDULER_ROLE_NAME}"

# -------- Execution role permissions --------
# Re-apply the checked-in policy so the repo stays the source of truth for what
# this role can do (oracle key sign, crank-oracles secrets, run archive + alert
# state in S3). Trust policy and key policy are one-time admin setup — see README.
#
# The policy names the oracle key by ARN on purpose: the key's own policy (also
# checked in) is per-key too, so a signer rotation is an admin change to BOTH
# files, never something a deploy infers from an env var. Refuse to deploy a
# KMS_ORACLE_SIGNER_KEY_ID the checked-in policy does not grant — otherwise the
# lambda would start and fail every post with AccessDenied.
ROLE_POLICY_FILE="${PKG_DIR}/deploy/iam/victory-oracle-role-policy.json"
CONFIGURED_KEY_ARN=$(aws kms describe-key --key-id "$KMS_ORACLE_SIGNER_KEY_ID" \
  --region "$REGION" --profile "$PROFILE" --query 'KeyMetadata.Arn' --output text)
if [ -z "$CONFIGURED_KEY_ARN" ] || [ "$CONFIGURED_KEY_ARN" = "None" ]; then
  echo -e "${RED}❌ KMS_ORACLE_SIGNER_KEY_ID=${KMS_ORACLE_SIGNER_KEY_ID} does not resolve to a key${NC}"
  exit 1
fi
if ! grep -qF "\"${CONFIGURED_KEY_ARN}\"" "$ROLE_POLICY_FILE"; then
  echo -e "${RED}❌ KMS_ORACLE_SIGNER_KEY_ID resolves to ${CONFIGURED_KEY_ARN}, which ${ROLE_POLICY_FILE##*/} does not grant.${NC}"
  echo -e "${RED}   Rotating the oracle signer is a deliberate change: update deploy/iam/victory-oracle-role-policy.json${NC}"
  echo -e "${RED}   AND apply deploy/iam/oracle-signer-key-policy.json to the new key (see README, 'IAM: execution role').${NC}"
  exit 1
fi
echo -e "${YELLOW}🔐 Applying ${LAMBDA_ROLE_POLICY_NAME} to ${LAMBDA_ROLE_NAME} (oracle key ${CONFIGURED_KEY_ARN##*/})...${NC}"
aws iam put-role-policy \
  --role-name "$LAMBDA_ROLE_NAME" \
  --policy-name "$LAMBDA_ROLE_POLICY_NAME" \
  --policy-document "file://${ROLE_POLICY_FILE}" \
  --profile "$PROFILE" >/dev/null

# -------- Reserved concurrency (optional knob) --------
# Left alone unless RESERVED_CONCURRENCY is set. OFF is the recommendation: with N
# chains on identical rate() schedules all ticks fire together, and a reserved
# concurrency of 1 would serialize chains and drop the later one's tick behind a
# long post ladder. The poster's nonce hardening is the overlap defence.
if [ -n "${RESERVED_CONCURRENCY:-}" ]; then
  if [ "$RESERVED_CONCURRENCY" = "off" ] || [ "$RESERVED_CONCURRENCY" = "0" ]; then
    aws lambda delete-function-concurrency --function-name "$LAMBDA_FUNCTION_NAME" \
      --region "$REGION" --profile "$PROFILE" >/dev/null 2>&1 || true
    echo -e "${YELLOW}⚙️  Reserved concurrency cleared${NC}"
  else
    aws lambda put-function-concurrency --function-name "$LAMBDA_FUNCTION_NAME" \
      --reserved-concurrent-executions "$RESERVED_CONCURRENCY" \
      --region "$REGION" --profile "$PROFILE" >/dev/null
    echo -e "${YELLOW}⚙️  Reserved concurrency set to ${RESERVED_CONCURRENCY}${NC}"
  fi
fi

# -------- EventBridge Scheduler: one schedule per chain --------
echo -e "${YELLOW}🕒 Creating/updating EventBridge schedules in group ${SCHEDULE_GROUP}...${NC}"
aws scheduler get-schedule-group --name "$SCHEDULE_GROUP" --region "$REGION" --profile "$PROFILE" >/dev/null 2>&1 || \
  aws scheduler create-schedule-group --name "$SCHEDULE_GROUP" --region "$REGION" --profile "$PROFILE" >/dev/null
WANTED_SCHEDULES=""
while IFS=$'\t' read -r NETWORK PERIOD EXPR PAYLOAD; do
  SCHED_NAME="${LAMBDA_FUNCTION_NAME}-${NETWORK}"
  WANTED_SCHEDULES="${WANTED_SCHEDULES}${SCHED_NAME}"$'\n'
  # Target JSON built in Python so the payload is a correctly escaped Input
  # string. RetryPolicy here is the Scheduler's own DELIVERY retry (API-call
  # failures), bounded to 60s so a delivery retry can never land as a late tick;
  # Lambda-side async retries stay 0.
  TARGET=$(python3 -c 'import json,sys; print(json.dumps({"Arn":sys.argv[1],"RoleArn":sys.argv[2],"Input":sys.argv[3],"RetryPolicy":{"MaximumRetryAttempts":3,"MaximumEventAgeInSeconds":60}}))' \
    "$FUNCTION_ARN" "$SCHEDULER_ROLE_ARN" "$PAYLOAD")
  attempt=1
  max_attempts=5
  while [ $attempt -le $max_attempts ]; do
    if aws scheduler get-schedule --name "$SCHED_NAME" --group-name "$SCHEDULE_GROUP" --region "$REGION" --profile "$PROFILE" >/dev/null 2>&1; then
      VERB=update-schedule
    else
      VERB=create-schedule
    fi
    if aws scheduler "$VERB" \
      --name "$SCHED_NAME" \
      --group-name "$SCHEDULE_GROUP" \
      --schedule-expression "$EXPR" \
      --schedule-expression-timezone "$SCHEDULER_TIMEZONE" \
      --flexible-time-window Mode=OFF \
      --target "$TARGET" \
      --region "$REGION" --profile "$PROFILE" >/dev/null; then
      echo -e "${GREEN}   ${SCHED_NAME}: ${EXPR} (${VERB})${NC}"
      break
    fi
    echo -e "${YELLOW}  Waiting for IAM propagation (attempt $attempt/$max_attempts)...${NC}"
    attempt=$((attempt+1))
    sleep 5
  done
  if [ $attempt -gt $max_attempts ]; then
    echo -e "${RED}❌ Failed to create/update ${SCHED_NAME} due to IAM propagation or role trust issues.${NC}"
    exit 1
  fi
done <<< "$CHAINS_TSV"

# Prune schedules for chains no longer in the file, and the legacy single
# no-payload schedule (its empty event now fails closed and pages every tick).
EXISTING_SCHEDULES=$(aws scheduler list-schedules --group-name "$SCHEDULE_GROUP" --name-prefix "${LAMBDA_FUNCTION_NAME}-" \
  --region "$REGION" --profile "$PROFILE" --query 'Schedules[].Name' --output text 2>/dev/null | tr '\t' '\n')
for NAME in $EXISTING_SCHEDULES; do
  if ! printf '%s' "$WANTED_SCHEDULES" | grep -qx "$NAME"; then
    if [ "${KEEP_SCHEDULES:-0}" = "1" ]; then
      echo -e "${YELLOW}   stale schedule kept (KEEP_SCHEDULES=1): ${NAME}${NC}"
    else
      aws scheduler delete-schedule --name "$NAME" --group-name "$SCHEDULE_GROUP" --region "$REGION" --profile "$PROFILE" >/dev/null
      echo -e "${YELLOW}   stale schedule deleted: ${NAME}${NC}"
    fi
  fi
done
if aws scheduler get-schedule --name "$LEGACY_SCHEDULER_NAME" --region "$REGION" --profile "$PROFILE" >/dev/null 2>&1; then
  if [ "${KEEP_SCHEDULES:-0}" = "1" ]; then
    echo -e "${YELLOW}   legacy schedule kept (KEEP_SCHEDULES=1): ${LEGACY_SCHEDULER_NAME} — it will page every tick${NC}"
  else
    aws scheduler delete-schedule --name "$LEGACY_SCHEDULER_NAME" --region "$REGION" --profile "$PROFILE" >/dev/null
    echo -e "${YELLOW}   legacy single schedule deleted: ${LEGACY_SCHEDULER_NAME}${NC}"
  fi
fi

# -------- CloudWatch Alarms --------
echo -e "${YELLOW}🔔 Setting up CloudWatch alarms...${NC}"

# Alarm: Lambda errors
aws cloudwatch put-metric-alarm \
  --alarm-name "${LAMBDA_FUNCTION_NAME}-errors" \
  --alarm-description "Aave V3 USDC Borrow Risk Premium Oracle Lambda invocation errors" \
  --namespace "AWS/Lambda" \
  --metric-name Errors \
  --dimensions Name=FunctionName,Value="$LAMBDA_FUNCTION_NAME" \
  --statistic Sum \
  --period 86400 \
  --evaluation-periods 1 \
  --threshold 1 \
  --comparison-operator GreaterThanOrEqualToThreshold \
  --treat-missing-data notBreaching \
  --alarm-actions "$ALERTS_SNS_TOPIC_ARN" \
  --ok-actions "$ALERTS_SNS_TOPIC_ARN" \
  --region "$REGION" --profile "$PROFILE" >/dev/null

# Alarm: Lambda duration approaching timeout. Threshold derived from
# LAMBDA_TIMEOUT (80%, in ms) so it can never go stale against the real limit.
DURATION_ALARM_MS=$((LAMBDA_TIMEOUT * 800))
aws cloudwatch put-metric-alarm \
  --alarm-name "${LAMBDA_FUNCTION_NAME}-duration" \
  --alarm-description "Aave V3 USDC Borrow Risk Premium Oracle Lambda approaching timeout (>$((DURATION_ALARM_MS / 1000))s of ${LAMBDA_TIMEOUT}s)" \
  --namespace "AWS/Lambda" \
  --metric-name Duration \
  --dimensions Name=FunctionName,Value="$LAMBDA_FUNCTION_NAME" \
  --statistic Maximum \
  --period 86400 \
  --evaluation-periods 1 \
  --threshold "$DURATION_ALARM_MS" \
  --comparison-operator GreaterThanOrEqualToThreshold \
  --treat-missing-data notBreaching \
  --alarm-actions "$ALERTS_SNS_TOPIC_ARN" \
  --ok-actions "$ALERTS_SNS_TOPIC_ARN" \
  --region "$REGION" --profile "$PROFILE" >/dev/null

# Alarm: the lambda has stopped running at all.
# Errors and Duration only emit a datapoint when there IS an invocation, and both
# treat missing data as notBreaching — so a deleted schedule, a throttled account
# or an image-pull failure produces no metric, no alarm, and no Slack message
# (every in-lambda alert is raised from inside a run). The on-chain quote then
# simply ages until it crosses the consumer's staleness window, at which point it
# looks like a contract fault rather than a lambda that quietly stopped.
# This alarms on the ABSENCE of invocations — the one condition the other two
# structurally cannot see. A 15-minute schedule is ~4/hour; fire if an hour has none.
aws cloudwatch put-metric-alarm \
  --alarm-name "${LAMBDA_FUNCTION_NAME}-not-running" \
  --alarm-description "Risk Premium Oracle Lambda: fewer than ${N_CHAINS} invocation(s) in the last hour (one per chain per period expected; a single dead chain is caught by its per-oracle alarms)" \
  --namespace "AWS/Lambda" \
  --metric-name Invocations \
  --dimensions Name=FunctionName,Value="$LAMBDA_FUNCTION_NAME" \
  --statistic Sum \
  --period 3600 \
  --evaluation-periods 1 \
  --threshold "$N_CHAINS" \
  --comparison-operator LessThanThreshold \
  --treat-missing-data breaching \
  --alarm-actions "$ALERTS_SNS_TOPIC_ARN" \
  --ok-actions "$ALERTS_SNS_TOPIC_ARN" \
  --region "$REGION" --profile "$PROFILE" >/dev/null

# Per-oracle liveness. The function-level alarm above cannot tell oracles apart:
# one chain's traffic holds it green while another chain's schedule is dead —
# and a dead schedule is precisely what that alarm exists to catch. The handler
# emits a MarketTick datapoint per oracle per tick (monitoring/metrics.py,
# dimension Market=<network>-<modelKey>), giving each oracle its own alarm.
#
# Threshold is 1/hour whatever the cadence: a 15-minute schedule delivers ~4 and
# an hourly one delivers 1, so both clear it while a stopped schedule delivers
# none. Alarms are created for every ENABLED oracle; alarms for oracles no longer
# enabled are pruned (KEEP_ALARMS=1 prints instead) so a disabled oracle does not
# leave a permanently breaching alarm behind.
WANTED_ALARMS=""
while IFS= read -r LABEL; do
  [ -z "$LABEL" ] && continue
  ALARM="${LAMBDA_FUNCTION_NAME}-not-running-${LABEL}"
  WANTED_ALARMS="${WANTED_ALARMS}${ALARM}"$'\n'
  aws cloudwatch put-metric-alarm \
    --alarm-name "$ALARM" \
    --alarm-description "Risk Premium Oracle '${LABEL}' has not ticked in the last hour" \
    --namespace "KairosSwap/RiskPremiumOracle" \
    --metric-name MarketTick \
    --dimensions Name=Market,Value="$LABEL" Name=Environment,Value="$ENVIRONMENT" \
    --statistic Sum \
    --period 3600 \
    --evaluation-periods 1 \
    --threshold 1 \
    --comparison-operator LessThanThreshold \
    --treat-missing-data breaching \
    --alarm-actions "$ALERTS_SNS_TOPIC_ARN" \
    --ok-actions "$ALERTS_SNS_TOPIC_ARN" \
    --region "$REGION" --profile "$PROFILE" >/dev/null
  echo -e "${GREEN}   Liveness alarm: ${ALARM}${NC}"
done <<< "$LABELS"
EXISTING_ALARMS=$(aws cloudwatch describe-alarms --alarm-name-prefix "${LAMBDA_FUNCTION_NAME}-not-running-" \
  --region "$REGION" --profile "$PROFILE" --query 'MetricAlarms[].AlarmName' --output text 2>/dev/null | tr '\t' '\n')
for NAME in $EXISTING_ALARMS; do
  if ! printf '%s' "$WANTED_ALARMS" | grep -qx "$NAME"; then
    if [ "${KEEP_ALARMS:-0}" = "1" ]; then
      echo -e "${YELLOW}   stale alarm kept (KEEP_ALARMS=1): ${NAME}${NC}"
    else
      aws cloudwatch delete-alarms --alarm-names "$NAME" --region "$REGION" --profile "$PROFILE" >/dev/null
      echo -e "${YELLOW}   stale alarm deleted: ${NAME}${NC}"
    fi
  fi
done

# Alarm: the Scheduler could not deliver (target error / dropped) — the tick never
# reached Lambda, so no in-lambda alert and no Invocations datapoint can report it.
for METRIC in TargetErrorCount InvocationDroppedCount; do
  aws cloudwatch put-metric-alarm \
    --alarm-name "${LAMBDA_FUNCTION_NAME}-scheduler-${METRIC}" \
    --alarm-description "EventBridge Scheduler group ${SCHEDULE_GROUP}: ${METRIC} >= 1 in the last hour" \
    --namespace "AWS/Scheduler" \
    --metric-name "$METRIC" \
    --dimensions Name=ScheduleGroup,Value="$SCHEDULE_GROUP" \
    --statistic Sum \
    --period 3600 \
    --evaluation-periods 1 \
    --threshold 1 \
    --comparison-operator GreaterThanOrEqualToThreshold \
    --treat-missing-data notBreaching \
    --alarm-actions "$ALERTS_SNS_TOPIC_ARN" \
    --ok-actions "$ALERTS_SNS_TOPIC_ARN" \
    --region "$REGION" --profile "$PROFILE" >/dev/null
done

# Alarm: a queued async tick was dropped because it could not start within
# ASYNC_MAX_EVENT_AGE_SEC (the visible side of that setting).
aws cloudwatch put-metric-alarm \
  --alarm-name "${LAMBDA_FUNCTION_NAME}-async-dropped" \
  --alarm-description "Risk Premium Oracle Lambda: an async tick was dropped (could not start within ${ASYNC_MAX_EVENT_AGE_SEC}s)" \
  --namespace "AWS/Lambda" \
  --metric-name AsyncEventsDropped \
  --dimensions Name=FunctionName,Value="$LAMBDA_FUNCTION_NAME" \
  --statistic Sum \
  --period 3600 \
  --evaluation-periods 1 \
  --threshold 1 \
  --comparison-operator GreaterThanOrEqualToThreshold \
  --treat-missing-data notBreaching \
  --alarm-actions "$ALERTS_SNS_TOPIC_ARN" \
  --ok-actions "$ALERTS_SNS_TOPIC_ARN" \
  --region "$REGION" --profile "$PROFILE" >/dev/null

echo -e "${GREEN}✅ Deployed ${LAMBDA_FUNCTION_NAME} (${N_CHAINS} chain schedule(s) in ${SCHEDULE_GROUP})${NC}"
echo -e "${GREEN}   Lambda ARN: ${FUNCTION_ARN}${NC}"
echo -e "${GREEN}   Schedules:  $(printf '%s' "$WANTED_SCHEDULES" | tr '\n' ' ')${NC}"
echo -e "${GREEN}   Alarms:     ${LAMBDA_FUNCTION_NAME}-{errors,duration,not-running,not-running-<label>,scheduler-*,async-dropped}${NC}"
