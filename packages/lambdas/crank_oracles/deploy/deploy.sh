#!/bin/bash

# Deploys the crank_oracles Lambda using a ZIP (no Docker), and
# creates/updates an EventBridge Scheduler to run every minute
# from 7:00 to 15:59 daily in America/New_York.

set -euo pipefail

# -------- Config --------
ENVIRONMENT=${1:-dev}              # dev or prod
ENV_MODE=${2:-merge}               # merge | code | replace. merge (default) folds the
                                   # managed vars (incl. CONTRACT_WRITES_ENABLED) into
                                   # the existing set so redeploys apply the write guard;
                                   # code = skip env updates; replace = full overwrite.
REGION="us-east-1"
PROFILE="kairos"
LAMBDA_FUNCTION_NAME="${ENVIRONMENT}-crank-oracles"
LAMBDA_RUNTIME="nodejs22.x"
LAMBDA_HANDLER="dist/crank_oracles.lambdaHandler"
LAMBDA_TIMEOUT=300
LAMBDA_MEMORY=512
LAMBDA_ROLE_NAME="kairos-lambda-execution-role"

# EventBridge Scheduler
SCHEDULER_NAME="${LAMBDA_FUNCTION_NAME}-schedule"
SCHEDULER_TIMEZONE="America/New_York"
# Every minute, 24/7, every day
SCHEDULE_EXPRESSION="cron(* * ? * * *)"

# Scheduler invocation role (assumed by scheduler.amazonaws.com to call Lambda)
SCHEDULER_ROLE_NAME="kairos-eventbridge-scheduler-role"

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m'

echo -e "${GREEN}🚀 Deploying ${LAMBDA_FUNCTION_NAME} (ZIP) and scheduler ${SCHEDULER_NAME}... [env_mode=${ENV_MODE}]${NC}"

if ! command -v aws >/dev/null 2>&1; then
  echo -e "${RED}❌ AWS CLI not found. Install AWS CLI v2 first.${NC}"; exit 1
fi

if ! aws sts get-caller-identity --profile "$PROFILE" >/dev/null 2>&1; then
  echo -e "${RED}❌ Not logged in with profile '$PROFILE'. Run: aws configure --profile $PROFILE${NC}"; exit 1
fi

ACCOUNT_ID=$(aws sts get-caller-identity --profile "$PROFILE" --query Account --output text)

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

# Env vars for --environment as full JSON ({"Variables": {...}}) — the CLI
# shorthand format ({KEY=VALUE,...}) corrupts values containing commas.
build_env_json_replace() {
  echo "{\"Variables\": {\"SECRET_NAME\": \"kairos/lambda/crank-oracles/${ENVIRONMENT}\", \"ENVIRONMENT\": \"${ENVIRONMENT}\", \"CONTRACT_WRITES_ENABLED\": \"${CONTRACT_WRITES_ENABLED}\"}}"
}

# Merge existing env vars with the managed keys. Hard-fails without jq — a
# silent fallback to replace mode would clobber console-set env vars
# (including a manually applied CONTRACT_WRITES_ENABLED).
build_env_json_merge() {
  if ! command -v jq >/dev/null 2>&1; then
    echo -e "${RED}❌ jq is required for ENV_MODE=merge (a replace fallback would clobber console-set env vars). Install jq or pass ENV_MODE=replace explicitly.${NC}" >&2
    exit 1
  fi
  local existing
  existing=$(aws lambda get-function-configuration \
    --function-name "$LAMBDA_FUNCTION_NAME" \
    --region "$REGION" --profile "$PROFILE" \
    --query 'Environment.Variables' --output json 2>/dev/null || echo '{}')

  jq -c --arg secret_name "kairos/lambda/crank-oracles/${ENVIRONMENT}" \
    --arg environment "${ENVIRONMENT}" \
    --arg writes_enabled "${CONTRACT_WRITES_ENABLED}" \
    '{Variables: (. + {SECRET_NAME: $secret_name, ENVIRONMENT: $environment, CONTRACT_WRITES_ENABLED: $writes_enabled})}' <<< "$existing"
}

# -------- Build (ts -> dist) --------
echo -e "${YELLOW}📦 Installing dependencies...${NC}"
cd "$(dirname "$0")/.."
npm install

echo -e "${YELLOW}📦 Building TypeScript...${NC}"
npm run build

if [ ! -f "dist/crank_oracles.js" ] && [ ! -f "dist/crank_oracles.ts" ]; then
  [ -d dist ] || { echo -e "${RED}❌ Build failed: dist/ not found.${NC}"; exit 1; }
fi

echo -e "${YELLOW}📦 Creating deployment ZIP (production deps only)...${NC}"
ZIP_FILE="lambda-deployment.zip"
rm -f "$ZIP_FILE"

# Stash full node_modules, install prod-only, zip, then restore
mv node_modules node_modules_dev
npm install --production
zip -r "$ZIP_FILE" dist/ node_modules/ package.json >/dev/null
ZIP_SIZE=$(wc -c < "$ZIP_FILE" | tr -d ' ')
echo -e "${YELLOW}  ZIP size: $(echo "$ZIP_SIZE / 1048576" | bc)MB${NC}"

# Restore full node_modules
rm -rf node_modules
mv node_modules_dev node_modules

# Upload ZIP to S3 (Lambda direct upload limit is ~67MB; S3 supports up to 250MB)
S3_BUCKET="kairos-lambda-deployments"
S3_KEY="crank-oracles/lambda-deployment.zip"
echo -e "${YELLOW}📤 Uploading deployment ZIP to s3://${S3_BUCKET}/${S3_KEY}...${NC}"
aws s3 cp "$ZIP_FILE" "s3://${S3_BUCKET}/${S3_KEY}" --region "$REGION" --profile "$PROFILE"

# -------- Create or Update Lambda Function --------
FUNCTION_EXISTS=false
if aws lambda get-function --function-name "$LAMBDA_FUNCTION_NAME" --region "$REGION" --profile "$PROFILE" >/dev/null 2>&1; then
  FUNCTION_EXISTS=true
fi

ROLE_ARN="arn:aws:iam::${ACCOUNT_ID}:role/${LAMBDA_ROLE_NAME}"

if [ "$FUNCTION_EXISTS" = true ]; then
  echo -e "${YELLOW}🔄 Updating Lambda code...${NC}"
  aws lambda update-function-code \
    --function-name "$LAMBDA_FUNCTION_NAME" \
    --s3-bucket "$S3_BUCKET" \
    --s3-key "$S3_KEY" \
    --region "$REGION" --profile "$PROFILE" >/dev/null

  # Wait for code update to finish
  wait_for_lambda_ready "$LAMBDA_FUNCTION_NAME"

  echo -e "${YELLOW}⚙️  Updating Lambda configuration...${NC}"
  # Base config update (no env changes by default)
  CONFIG_CMD=(aws lambda update-function-configuration \
    --function-name "$LAMBDA_FUNCTION_NAME" \
    --role "$ROLE_ARN" \
    --handler "$LAMBDA_HANDLER" \
    --runtime "$LAMBDA_RUNTIME" \
    --timeout "$LAMBDA_TIMEOUT" \
    --memory-size "$LAMBDA_MEMORY" \
    --region "$REGION" --profile "$PROFILE")

  if [ "$ENV_MODE" = "replace" ]; then
    CONFIG_CMD+=(--environment "$(build_env_json_replace)")
  elif [ "$ENV_MODE" = "merge" ]; then
    CONFIG_CMD+=(--environment "$(build_env_json_merge)")
  else
    echo -e "${YELLOW}🛑 Skipping env var changes (code-only update).${NC}"
  fi

  "${CONFIG_CMD[@]}" >/dev/null

  # Wait for configuration update to finish
  wait_for_lambda_ready "$LAMBDA_FUNCTION_NAME"
else
  echo -e "${YELLOW}🆕 Creating Lambda function...${NC}"
  aws lambda create-function \
    --function-name "$LAMBDA_FUNCTION_NAME" \
    --runtime "$LAMBDA_RUNTIME" \
    --role "$ROLE_ARN" \
    --handler "$LAMBDA_HANDLER" \
    --code S3Bucket="$S3_BUCKET",S3Key="$S3_KEY" \
    --timeout "$LAMBDA_TIMEOUT" \
    --memory-size "$LAMBDA_MEMORY" \
    --environment "$(build_env_json_replace)" \
    --region "$REGION" --profile "$PROFILE" >/dev/null
fi

FUNCTION_ARN="arn:aws:lambda:${REGION}:${ACCOUNT_ID}:function:${LAMBDA_FUNCTION_NAME}"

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
  # Ensure the trust policy is correct (idempotent)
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

# Attach/put inline policy allowing invoke of this Lambda (idempotent)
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

# -------- Create/Update EventBridge Scheduler --------
echo -e "${YELLOW}🕒 Creating/updating EventBridge Scheduler...${NC}"
attempt=1
max_attempts=5
while [ $attempt -le $max_attempts ]; do
  if aws scheduler get-schedule --name "$SCHEDULER_NAME" --region "$REGION" --profile "$PROFILE" >/dev/null 2>&1; then
    if aws scheduler update-schedule \
      --name "$SCHEDULER_NAME" \
      --schedule-expression "$SCHEDULE_EXPRESSION" \
      --schedule-expression-timezone "$SCHEDULER_TIMEZONE" \
      --flexible-time-window Mode=OFF \
      --target Arn="$FUNCTION_ARN",RoleArn="$SCHEDULER_ROLE_ARN" \
      --region "$REGION" --profile "$PROFILE" >/dev/null; then
      break
    fi
  else
    if aws scheduler create-schedule \
      --name "$SCHEDULER_NAME" \
      --schedule-expression "$SCHEDULE_EXPRESSION" \
      --schedule-expression-timezone "$SCHEDULER_TIMEZONE" \
      --flexible-time-window Mode=OFF \
      --target Arn="$FUNCTION_ARN",RoleArn="$SCHEDULER_ROLE_ARN" \
      --region "$REGION" --profile "$PROFILE" >/dev/null; then
      break
    fi
  fi
  echo -e "${YELLOW}  Waiting for IAM propagation (attempt $attempt/$max_attempts)...${NC}"
  attempt=$((attempt+1))
  sleep 5
done

if [ $attempt -gt $max_attempts ]; then
  echo -e "${RED}❌ Failed to create/update schedule due to IAM propagation or role trust issues.${NC}"
  exit 1
fi

echo -e "${GREEN}✅ Deployed ${LAMBDA_FUNCTION_NAME} and scheduled ${SCHEDULER_NAME} (${SCHEDULE_EXPRESSION} ${SCHEDULER_TIMEZONE})${NC}"
