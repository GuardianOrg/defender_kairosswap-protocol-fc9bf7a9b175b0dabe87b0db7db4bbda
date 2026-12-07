#!/bin/bash

# Deploys the keeper Lambda using a ZIP (esbuild bundle) and
# creates/updates an EventBridge Scheduler to run every 15 minutes.

set -euo pipefail

# -------- Config --------
ENVIRONMENT=${1:-dev}
ENV_MODE=${2:-merge}               # merge | code | replace. merge (default) folds the
                                   # managed vars (incl. CONTRACT_WRITES_ENABLED) into
                                   # the existing set so redeploys apply the write guard;
                                   # code = skip env updates; replace = keep ONLY the four
                                   # managed vars and delete every other one. `replace`
                                   # lists what it would delete and refuses unless
                                   # CONFIRM_REPLACE=1. An unknown mode is rejected.
REGION="us-east-1"
PROFILE="kairos"
LAMBDA_FUNCTION_NAME="${ENVIRONMENT}-keeper"
LAMBDA_RUNTIME="nodejs22.x"
LAMBDA_HANDLER="dist/keeper.lambdaHandler"
LAMBDA_TIMEOUT=300
LAMBDA_MEMORY=512
# Signing lambdas run on a dedicated role that is the ONLY principal the KMS signer
# key policies allow to call kms:Sign. Never move a public/internet-reachable lambda
# onto this role — those belong on kairos-lambda-public-role.
LAMBDA_ROLE_NAME="kairos-lambda-kms-signer-role"

# EventBridge Scheduler — every 15 minutes
SCHEDULER_NAME="${LAMBDA_FUNCTION_NAME}-schedule"
SCHEDULER_TIMEZONE="America/New_York"
# dev runs 6 minutes after prod (:06/:21/:36/:51 vs :00/:15/:30/:45): every environment shares one
# QuikNode account with a per-second request cap, and the quarter-hour cluster of keeper + oracle +
# market-data jobs from BOTH environments is what tripped it on 2026-09-17. Keep the offsets here so a
# redeploy cannot put dev back on prod's minute.
# RateUpDown checkpoints (rate_updown.ts) only land in the first 20 minutes of each hour: prod gets two
# tries per hour (:00, which waits for the hour's first block, and :15), dev one (:06). Keep at least one
# run inside :00-:19 when moving an offset, and keep the 15-minute interval: the once-an-hour RateUpDown
# alerts and sweep run in the first run after :20 (RUN_INTERVAL_SEC in rate_updown_plan.ts).
if [ "$ENVIRONMENT" = "dev" ]; then
  SCHEDULE_EXPRESSION="cron(6/15 * ? * * *)"
else
  SCHEDULE_EXPRESSION="cron(*/15 * ? * * *)"
fi

SCHEDULER_ROLE_NAME="kairos-eventbridge-scheduler-role"

S3_BUCKET="kairos-lambda-deployments"
S3_KEY="keeper/lambda-deployment.zip"

SECRET_NAME="kairos/lambda/keeper/${ENVIRONMENT}"

# Contract writes: prod runs live; every other environment defaults to no-op
# (override per invocation with event {"enable_writes": true}). An explicit
# CONTRACT_WRITES_ENABLED in the deploy environment overrides the derivation —
# e.g. bring up a NEW prod function with writes disabled for verification.
if [[ -z "${CONTRACT_WRITES_ENABLED:-}" ]]; then
  if [[ "$ENVIRONMENT" == "prod" ]]; then
    CONTRACT_WRITES_ENABLED="true"
  else
    CONTRACT_WRITES_ENABLED="false"
  fi
fi

# KMS signing key for the keeper wallet (isolated from other lambdas).
# Provide a key UUID, a key ARN, or an alias as `alias/<name>` (a bare alias name
# without the `alias/` prefix is NOT accepted by `aws kms describe-key`).
KMS_KEEPER_SIGNER_KEY_ID="${KMS_KEEPER_SIGNER_KEY_ID:-}"

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m'

# An unrecognised ENV_MODE used to fall through both branches below and silently skip the
# env update entirely — indistinguishable from the legitimate `code` mode, so a typo left
# the write guard unapplied with a success exit. Fail closed instead.
case "$ENV_MODE" in
  merge|code|replace) ;;
  *)
    echo -e "${RED}✖ ENV_MODE must be one of: merge | code | replace (got '${ENV_MODE}')${NC}"
    echo -e "${RED}  Usage: deploy.sh [dev|prod] [merge|code|replace]${NC}"
    exit 1
    ;;
esac

echo -e "${GREEN}Deploying ${LAMBDA_FUNCTION_NAME} (ZIP) and scheduler ${SCHEDULER_NAME}... [env_mode=${ENV_MODE}]${NC}"

if ! command -v aws >/dev/null 2>&1; then
  echo -e "${RED}AWS CLI not found. Install AWS CLI v2 first.${NC}"; exit 1
fi

if ! aws sts get-caller-identity --profile "$PROFILE" >/dev/null 2>&1; then
  echo -e "${RED}Not logged in with profile '$PROFILE'. Run: aws configure --profile $PROFILE${NC}"; exit 1
fi

if [ -z "$KMS_KEEPER_SIGNER_KEY_ID" ]; then
  echo -e "${RED}KMS_KEEPER_SIGNER_KEY_ID is not set. Export the keeper's KMS key id/alias before deploying:${NC}"
  echo -e "${YELLOW}  export KMS_KEEPER_SIGNER_KEY_ID=<key-uuid-or-alias>${NC}"; exit 1
fi

ACCOUNT_ID=$(aws sts get-caller-identity --profile "$PROFILE" --query Account --output text)

# -------- Helpers --------
wait_for_lambda_ready() {
  local fn="$1"
  local max_attempts=60
  for i in $(seq 1 $max_attempts); do
    STATE=$(aws lambda get-function-configuration --function-name "$fn" --profile "$PROFILE" --region "$REGION" --query 'State' --output text 2>/dev/null || echo "NotFound")
    UPDATE=$(aws lambda get-function-configuration --function-name "$fn" --profile "$PROFILE" --region "$REGION" --query 'LastUpdateStatus' --output text 2>/dev/null || echo "Unknown")
    if [[ "$STATE" == "Active" && ("$UPDATE" == "Successful" || "$UPDATE" == "None") ]]; then
      return 0
    fi
    echo "  Waiting for Lambda ready (state=$STATE, update=$UPDATE)... attempt $i/$max_attempts"
    sleep 2
  done
  echo -e "${RED}Lambda did not become ready in time${NC}"
  return 1
}

# The function's current env vars as JSON ({} when it has none). Exits on a failed read: falling back
# to {} would let merge write back only the managed vars, deleting every unmanaged one (KEEPER_CHAINS,
# KEEPER_ORDERBOOKS, ...), and let replace skip its confirmation.
existing_env_vars() {
  local vars
  if ! vars=$(aws lambda get-function-configuration --function-name "$LAMBDA_FUNCTION_NAME" --profile "$PROFILE" --region "$REGION" --query 'Environment.Variables' --output json); then
    echo -e "${RED}✖ Could not read ${LAMBDA_FUNCTION_NAME}'s env vars; not touching them. Re-run the deploy.${NC}" >&2
    exit 1
  fi
  [[ "$vars" == "null" ]] && vars='{}'
  echo "$vars"
}

# -------- Build --------
echo -e "${GREEN}Building...${NC}"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR/.."

npm install
npm run build

# Verify build output
if [ ! -f "dist/keeper.js" ]; then
  echo -e "${RED}Build failed: dist/keeper.js not found${NC}"; exit 1
fi

BUNDLE_SIZE=$(wc -c < dist/keeper.js)
echo -e "${GREEN}Bundle size: ${BUNDLE_SIZE} bytes${NC}"

# -------- Package --------
echo -e "${GREEN}Creating ZIP...${NC}"
rm -f lambda-deployment.zip
zip -j lambda-deployment.zip dist/keeper.js

ZIP_SIZE=$(wc -c < lambda-deployment.zip)
echo -e "${GREEN}ZIP size: ${ZIP_SIZE} bytes${NC}"

# -------- Upload to S3 --------
echo -e "${GREEN}Uploading to S3...${NC}"
aws s3 cp lambda-deployment.zip "s3://${S3_BUCKET}/${S3_KEY}" --profile "$PROFILE" --region "$REGION"

# -------- Lambda Role --------
LAMBDA_ROLE_ARN="arn:aws:iam::${ACCOUNT_ID}:role/${LAMBDA_ROLE_NAME}"

# -------- Create or Update Lambda --------
echo -e "${GREEN}Deploying Lambda function...${NC}"

if aws lambda get-function --function-name "$LAMBDA_FUNCTION_NAME" --profile "$PROFILE" --region "$REGION" >/dev/null 2>&1; then
  echo "Updating existing function..."
  aws lambda update-function-code \
    --function-name "$LAMBDA_FUNCTION_NAME" \
    --s3-bucket "$S3_BUCKET" \
    --s3-key "$S3_KEY" \
    --profile "$PROFILE" \
    --region "$REGION" \
    --no-cli-pager

  wait_for_lambda_ready "$LAMBDA_FUNCTION_NAME"

  # Re-bind the execution role on EVERY deploy, outside the ENV_MODE branches (env_mode=code
  # runs neither of them). --role is otherwise only passed on create, so an existing function
  # keeps whatever role it was created with and LAMBDA_ROLE_NAME above is silently a no-op —
  # which is how the public triage lambda ended up holding kms:Sign on the signer keys.
  echo "Re-binding execution role to ${LAMBDA_ROLE_NAME}..."
  aws lambda update-function-configuration \
    --function-name "$LAMBDA_FUNCTION_NAME" \
    --role "$LAMBDA_ROLE_ARN" \
    --profile "$PROFILE" \
    --region "$REGION" \
    --no-cli-pager >/dev/null
  wait_for_lambda_ready "$LAMBDA_FUNCTION_NAME"

  # Update env vars based on mode
  if [[ "$ENV_MODE" == "replace" ]]; then
    # `replace` keeps ONLY the four managed vars and deletes everything else on the
    # function. Runtime knobs are routinely set out of band (KEEPER_CHAINS,
    # KEEPER_SLACK_WEBHOOK_URL, KEEPER_LOW_BALANCE_ETH, KEEPER_SETTLEMENT_ENABLED,
    # KEEPER_POOL_HEALTH_PCT), and losing one changes keeper behaviour on the very next
    # tick with nothing in the deploy output to say so — dropping KEEPER_CHAINS silently
    # reverts the chain set to the `base,sepolia` default. Name the casualties and fail
    # closed; the operator has to opt in to losing them.
    REPLACE_EXISTING=$(existing_env_vars)
    DROPPED=$(echo "$REPLACE_EXISTING" | python3 -c "
import sys, json
MANAGED = {'SECRET_NAME', 'ENVIRONMENT', 'KMS_KEEPER_SIGNER_KEY_ID', 'CONTRACT_WRITES_ENABLED'}
d = json.load(sys.stdin) or {}
print('\n'.join(sorted(k for k in d if k not in MANAGED)))
")
    if [[ -n "$DROPPED" ]]; then
      echo -e "${RED}✖ env_mode=replace would DELETE these unmanaged variables from ${LAMBDA_FUNCTION_NAME}:${NC}"
      echo "$DROPPED" | sed 's/^/      /'
      if [[ "${CONFIRM_REPLACE:-0}" != "1" ]]; then
        echo -e "${RED}  Refusing. Use the default merge mode to keep them, or re-run with${NC}"
        echo -e "${RED}  CONFIRM_REPLACE=1 if deleting them is genuinely what you want.${NC}"
        exit 1
      fi
      echo -e "${YELLOW}  CONFIRM_REPLACE=1 set — deleting them.${NC}"
    fi
    aws lambda update-function-configuration \
      --function-name "$LAMBDA_FUNCTION_NAME" \
      --environment "Variables={SECRET_NAME=${SECRET_NAME},ENVIRONMENT=${ENVIRONMENT},KMS_KEEPER_SIGNER_KEY_ID=${KMS_KEEPER_SIGNER_KEY_ID},CONTRACT_WRITES_ENABLED=${CONTRACT_WRITES_ENABLED}}" \
      --profile "$PROFILE" \
      --region "$REGION" \
      --no-cli-pager
  elif [[ "$ENV_MODE" == "merge" ]]; then
    EXISTING=$(existing_env_vars)
    MERGED=$(echo "$EXISTING" | python3 -c "
import sys, json
d = json.load(sys.stdin) or {}
d['SECRET_NAME'] = '${SECRET_NAME}'
d['ENVIRONMENT'] = '${ENVIRONMENT}'
d['KMS_KEEPER_SIGNER_KEY_ID'] = '${KMS_KEEPER_SIGNER_KEY_ID}'
d['CONTRACT_WRITES_ENABLED'] = '${CONTRACT_WRITES_ENABLED}'
print(json.dumps(d))
")
    aws lambda update-function-configuration \
      --function-name "$LAMBDA_FUNCTION_NAME" \
      --environment "{\"Variables\": $MERGED}" \
      --profile "$PROFILE" \
      --region "$REGION" \
      --no-cli-pager
  fi
else
  echo "Creating new function..."
  aws lambda create-function \
    --function-name "$LAMBDA_FUNCTION_NAME" \
    --runtime "$LAMBDA_RUNTIME" \
    --role "$LAMBDA_ROLE_ARN" \
    --handler "$LAMBDA_HANDLER" \
    --code "S3Bucket=${S3_BUCKET},S3Key=${S3_KEY}" \
    --timeout "$LAMBDA_TIMEOUT" \
    --memory-size "$LAMBDA_MEMORY" \
    --environment "Variables={SECRET_NAME=${SECRET_NAME},ENVIRONMENT=${ENVIRONMENT},KMS_KEEPER_SIGNER_KEY_ID=${KMS_KEEPER_SIGNER_KEY_ID},CONTRACT_WRITES_ENABLED=${CONTRACT_WRITES_ENABLED}}" \
    --profile "$PROFILE" \
    --region "$REGION" \
    --no-cli-pager

  wait_for_lambda_ready "$LAMBDA_FUNCTION_NAME"
fi

echo -e "${GREEN}Lambda deployed successfully${NC}"

# -------- KMS Signing Permission --------
echo -e "${YELLOW}Adding KMS signing permission to Lambda execution role...${NC}"
# Resolve to the backing key ARN — KMS_KEEPER_SIGNER_KEY_ID may be a key UUID OR
# an alias (alias/foo). Hand-building arn:...:key/${id} would yield an invalid
# arn:...:key/alias/foo for aliases and silently grant no access.
KMS_KEY_ARN=$(aws kms describe-key --key-id "$KMS_KEEPER_SIGNER_KEY_ID" --profile "$PROFILE" --region "$REGION" --query 'KeyMetadata.Arn' --output text)
if [ -z "$KMS_KEY_ARN" ] || [ "$KMS_KEY_ARN" = "None" ]; then
  echo -e "${RED}Could not resolve KMS key ARN for '${KMS_KEEPER_SIGNER_KEY_ID}'. Check the key id/alias.${NC}"; exit 1
fi
echo "  KMS key ARN: ${KMS_KEY_ARN}"
KMS_POLICY=$(cat <<EOF
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["kms:Sign", "kms:GetPublicKey"],
      "Resource": ["${KMS_KEY_ARN}"]
    }
  ]
}
EOF
)
echo "$KMS_POLICY" > /tmp/kms-keeper-signer-policy.json
aws iam put-role-policy \
  --role-name "$LAMBDA_ROLE_NAME" \
  --policy-name "KmsKeeperSigner" \
  --policy-document file:///tmp/kms-keeper-signer-policy.json \
  --profile "$PROFILE" >/dev/null

# -------- EventBridge Scheduler --------
echo -e "${GREEN}Setting up EventBridge scheduler...${NC}"
LAMBDA_ARN="arn:aws:lambda:${REGION}:${ACCOUNT_ID}:function:${LAMBDA_FUNCTION_NAME}"
SCHEDULER_ROLE_ARN="arn:aws:iam::${ACCOUNT_ID}:role/${SCHEDULER_ROLE_NAME}"

# Check if scheduler role exists, create trust policy if needed
if ! aws iam get-role --role-name "$SCHEDULER_ROLE_NAME" --profile "$PROFILE" >/dev/null 2>&1; then
  echo "Creating scheduler role..."
  TRUST_POLICY='{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"scheduler.amazonaws.com"},"Action":"sts:AssumeRole"}]}'
  aws iam create-role --role-name "$SCHEDULER_ROLE_NAME" --assume-role-policy-document "$TRUST_POLICY" --profile "$PROFILE" --no-cli-pager
fi

# Ensure invoke permission exists
POLICY_DOC="{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Action\":\"lambda:InvokeFunction\",\"Resource\":\"${LAMBDA_ARN}\"}]}"
aws iam put-role-policy \
  --role-name "$SCHEDULER_ROLE_NAME" \
  --policy-name "${LAMBDA_FUNCTION_NAME}-invoke" \
  --policy-document "$POLICY_DOC" \
  --profile "$PROFILE" \
  --no-cli-pager 2>/dev/null || true

# Create or update scheduler (retry for IAM propagation)
for attempt in 1 2 3 4 5; do
  if aws scheduler get-schedule --name "$SCHEDULER_NAME" --profile "$PROFILE" --region "$REGION" >/dev/null 2>&1; then
    aws scheduler update-schedule \
      --name "$SCHEDULER_NAME" \
      --schedule-expression "$SCHEDULE_EXPRESSION" \
      --schedule-expression-timezone "$SCHEDULER_TIMEZONE" \
      --flexible-time-window '{"Mode":"OFF"}' \
      --target "{\"Arn\":\"${LAMBDA_ARN}\",\"RoleArn\":\"${SCHEDULER_ROLE_ARN}\"}" \
      --profile "$PROFILE" \
      --region "$REGION" \
      --no-cli-pager && break
  else
    aws scheduler create-schedule \
      --name "$SCHEDULER_NAME" \
      --schedule-expression "$SCHEDULE_EXPRESSION" \
      --schedule-expression-timezone "$SCHEDULER_TIMEZONE" \
      --flexible-time-window '{"Mode":"OFF"}' \
      --target "{\"Arn\":\"${LAMBDA_ARN}\",\"RoleArn\":\"${SCHEDULER_ROLE_ARN}\"}" \
      --profile "$PROFILE" \
      --region "$REGION" \
      --no-cli-pager && break
  fi
  echo "  Scheduler creation attempt $attempt failed (IAM propagation?), retrying..."
  sleep $((attempt * 2))
done

echo -e "${GREEN}Deployment complete!${NC}"
echo "  Lambda: ${LAMBDA_FUNCTION_NAME}"
echo "  Scheduler: ${SCHEDULER_NAME} (${SCHEDULE_EXPRESSION})"
echo "  Signer: AWS KMS key ${KMS_KEEPER_SIGNER_KEY_ID}"

rm -f lambda-deployment.zip
