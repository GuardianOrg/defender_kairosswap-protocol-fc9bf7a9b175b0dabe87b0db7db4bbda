#!/bin/bash

# Deploys the Krystals Lambda (ZIP, esbuild bundle) and an EventBridge schedule that runs it every
# 6 hours. Each run is idempotent (run.ts), so the schedule, a retry or a manual invoke never
# double-counts.
#
#   export KMS_KRYSTALS_SIGNER_KEY_ID=alias/kairos-krystals-<env>   # the distributor root poster's key
#   export KRYSTALS_BUCKET=<bucket for state, trees and latest.json>
#   ./deploy/deploy.sh dev        # or prod
#
# Prerequisites (created by a human, never by this script):
#   - a dedicated KMS key (ECC_SECG_P256K1, SIGN_VERIFY) used by nothing else;
#   - a dedicated execution role per environment (./01-role.sh <env>: kairos-lambda-krystals-role for
#     prod, kairos-lambda-krystals-<env>-role otherwise), the only principal that env's key allows to Sign;
#   - the secret kairos/lambda/krystals/<env> (see handler.ts for its keys);
#   - the bucket, with public read on <env>/trees/* and <env>/latest.json only.

set -euo pipefail

ENVIRONMENT=${1:-dev}
REGION="us-east-1"
PROFILE="kairos"
LAMBDA_FUNCTION_NAME="${ENVIRONMENT}-krystals"
LAMBDA_RUNTIME="nodejs22.x"
LAMBDA_HANDLER="krystals.lambdaHandler"
LAMBDA_TIMEOUT=300
LAMBDA_MEMORY=1024
# One role per environment, never shared: a dev Lambda must not be able to read prod's secret,
# write prod's state or sign with prod's key. Prod keeps the original name (its key policy names it).
# Never the keeper's kms-signer role, never a public role.
if [ "$ENVIRONMENT" = "prod" ]; then
  LAMBDA_ROLE_NAME="kairos-lambda-krystals-role"
else
  LAMBDA_ROLE_NAME="kairos-lambda-krystals-${ENVIRONMENT}-role"
fi

# Every 6 hours. Off the quarter-hour cluster (keeper, oracles, market data share one RPC account):
# prod at :23, dev at :38.
SCHEDULER_NAME="${LAMBDA_FUNCTION_NAME}-schedule"
SCHEDULER_TIMEZONE="UTC"
if [ "$ENVIRONMENT" = "dev" ]; then
  SCHEDULE_EXPRESSION="cron(38 0/6 ? * * *)"
else
  SCHEDULE_EXPRESSION="cron(23 0/6 ? * * *)"
fi
SCHEDULER_ROLE_NAME="kairos-eventbridge-scheduler-role"

S3_BUCKET="kairos-lambda-deployments"
S3_KEY="krystals/${ENVIRONMENT}/lambda-deployment.zip"
SECRET_NAME="kairos/lambda/krystals/${ENVIRONMENT}"

# Writes are fail-closed: prod live, other environments no-op unless set explicitly.
if [[ -z "${CONTRACT_WRITES_ENABLED:-}" ]]; then
  if [[ "$ENVIRONMENT" == "prod" ]]; then CONTRACT_WRITES_ENABLED="true"; else CONTRACT_WRITES_ENABLED="false"; fi
fi

KMS_KRYSTALS_SIGNER_KEY_ID="${KMS_KRYSTALS_SIGNER_KEY_ID:-}"
KRYSTALS_BUCKET="${KRYSTALS_BUCKET:-}"

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; NC='\033[0m'

command -v aws >/dev/null 2>&1 || { echo -e "${RED}AWS CLI not found${NC}"; exit 1; }
aws sts get-caller-identity --profile "$PROFILE" >/dev/null 2>&1 || { echo -e "${RED}Not logged in with profile '$PROFILE'${NC}"; exit 1; }
[ -n "$KMS_KRYSTALS_SIGNER_KEY_ID" ] || { echo -e "${RED}export KMS_KRYSTALS_SIGNER_KEY_ID=<key-uuid-or-alias/name> first${NC}"; exit 1; }
[ -n "$KRYSTALS_BUCKET" ] || { echo -e "${RED}export KRYSTALS_BUCKET=<bucket> first${NC}"; exit 1; }

ACCOUNT_ID=$(aws sts get-caller-identity --profile "$PROFILE" --query Account --output text)
LAMBDA_ROLE_ARN="arn:aws:iam::${ACCOUNT_ID}:role/${LAMBDA_ROLE_NAME}"

aws iam get-role --role-name "$LAMBDA_ROLE_NAME" --profile "$PROFILE" >/dev/null 2>&1 \
  || { echo -e "${RED}Role ${LAMBDA_ROLE_NAME} does not exist. Create it first (see the header).${NC}"; exit 1; }
aws secretsmanager describe-secret --secret-id "$SECRET_NAME" --profile "$PROFILE" --region "$REGION" >/dev/null 2>&1 \
  || { echo -e "${RED}Secret ${SECRET_NAME} does not exist. Create it first (see handler.ts).${NC}"; exit 1; }
aws s3api head-bucket --bucket "$KRYSTALS_BUCKET" --profile "$PROFILE" >/dev/null 2>&1 \
  || { echo -e "${RED}Bucket ${KRYSTALS_BUCKET} is not reachable with profile ${PROFILE}.${NC}"; exit 1; }
KMS_KEY_ARN=$(aws kms describe-key --key-id "$KMS_KRYSTALS_SIGNER_KEY_ID" --profile "$PROFILE" --region "$REGION" --query 'KeyMetadata.Arn' --output text)
[ -n "$KMS_KEY_ARN" ] && [ "$KMS_KEY_ARN" != "None" ] || { echo -e "${RED}Cannot resolve KMS key ${KMS_KRYSTALS_SIGNER_KEY_ID}${NC}"; exit 1; }
# The key must be locked to THIS environment's role (02-kms-key.sh), not another environment's.
KEY_POLICY=$(aws kms get-key-policy --key-id "$KMS_KEY_ARN" --profile "$PROFILE" --region "$REGION" --query Policy --output text)
echo "$KEY_POLICY" | grep -q "role/${LAMBDA_ROLE_NAME}\"" \
  || { echo -e "${RED}Key ${KMS_KRYSTALS_SIGNER_KEY_ID}'s policy does not name ${LAMBDA_ROLE_NAME}; re-create it for this environment.${NC}"; exit 1; }

wait_for_lambda_ready() {
  for i in $(seq 1 60); do
    STATE=$(aws lambda get-function-configuration --function-name "$1" --profile "$PROFILE" --region "$REGION" --query 'State' --output text 2>/dev/null || echo "NotFound")
    UPDATE=$(aws lambda get-function-configuration --function-name "$1" --profile "$PROFILE" --region "$REGION" --query 'LastUpdateStatus' --output text 2>/dev/null || echo "Unknown")
    if [[ "$STATE" == "Active" && ("$UPDATE" == "Successful" || "$UPDATE" == "None") ]]; then return 0; fi
    sleep 2
  done
  echo -e "${RED}Lambda did not become ready${NC}"; return 1
}

# -------- Build, test, package --------
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR/.."
npm install --no-audit --no-fund
npm test
npm run build
[ -f dist/krystals.js ] || { echo -e "${RED}dist/krystals.js missing${NC}"; exit 1; }
rm -f lambda-deployment.zip
zip -j lambda-deployment.zip dist/krystals.js
aws s3 cp lambda-deployment.zip "s3://${S3_BUCKET}/${S3_KEY}" --profile "$PROFILE" --region "$REGION"

# -------- Role permissions: only this lambda's key and this environment's prefix --------
POLICY=$(cat <<EOF
{
  "Version": "2012-10-17",
  "Statement": [
    { "Effect": "Allow", "Action": ["kms:Sign", "kms:GetPublicKey"], "Resource": ["${KMS_KEY_ARN}"] },
    { "Effect": "Allow", "Action": ["s3:GetObject", "s3:PutObject"], "Resource": ["arn:aws:s3:::${KRYSTALS_BUCKET}/${ENVIRONMENT}/*"] },
    { "Effect": "Allow", "Action": ["s3:ListBucket"], "Resource": ["arn:aws:s3:::${KRYSTALS_BUCKET}"],
      "Condition": { "StringLike": { "s3:prefix": ["${ENVIRONMENT}/*"] } } },
    { "Effect": "Allow", "Action": ["secretsmanager:GetSecretValue"],
      "Resource": ["arn:aws:secretsmanager:${REGION}:${ACCOUNT_ID}:secret:${SECRET_NAME}-*"] }
  ]
}
EOF
)
# The role must carry no other environment's grants.
OTHER_POLICIES=$(aws iam list-role-policies --role-name "$LAMBDA_ROLE_NAME" --profile "$PROFILE" --query 'PolicyNames' --output text \
  | tr '\t' '\n' | grep '^Krystals-' | grep -v "^Krystals-${ENVIRONMENT}$" || true)
if [ -n "$OTHER_POLICIES" ]; then
  echo -e "${RED}${LAMBDA_ROLE_NAME} also carries: ${OTHER_POLICIES}. Each environment needs its own role.${NC}"; exit 1
fi
aws iam put-role-policy --role-name "$LAMBDA_ROLE_NAME" --policy-name "Krystals-${ENVIRONMENT}" \
  --policy-document "$POLICY" --profile "$PROFILE" >/dev/null

ENV_VARS="Variables={SECRET_NAME=${SECRET_NAME},ENVIRONMENT=${ENVIRONMENT},CONTRACT_WRITES_ENABLED=${CONTRACT_WRITES_ENABLED}}"

# -------- Create or update --------
if aws lambda get-function --function-name "$LAMBDA_FUNCTION_NAME" --profile "$PROFILE" --region "$REGION" >/dev/null 2>&1; then
  aws lambda update-function-code --function-name "$LAMBDA_FUNCTION_NAME" --s3-bucket "$S3_BUCKET" --s3-key "$S3_KEY" \
    --profile "$PROFILE" --region "$REGION" --no-cli-pager >/dev/null
  wait_for_lambda_ready "$LAMBDA_FUNCTION_NAME"
  # Re-bind the role and settings on every deploy so a hand-edited function can't drift.
  aws lambda update-function-configuration --function-name "$LAMBDA_FUNCTION_NAME" --role "$LAMBDA_ROLE_ARN" \
    --handler "$LAMBDA_HANDLER" --timeout "$LAMBDA_TIMEOUT" --memory-size "$LAMBDA_MEMORY" --environment "$ENV_VARS" \
    --profile "$PROFILE" --region "$REGION" --no-cli-pager >/dev/null
else
  for attempt in 1 2 3 4 5; do
    aws lambda create-function --function-name "$LAMBDA_FUNCTION_NAME" --runtime "$LAMBDA_RUNTIME" --role "$LAMBDA_ROLE_ARN" \
      --handler "$LAMBDA_HANDLER" --code "S3Bucket=${S3_BUCKET},S3Key=${S3_KEY}" --timeout "$LAMBDA_TIMEOUT" \
      --memory-size "$LAMBDA_MEMORY" --environment "$ENV_VARS" --profile "$PROFILE" --region "$REGION" --no-cli-pager >/dev/null && break
    echo "  create attempt $attempt failed (IAM propagation?), retrying..."; sleep $((attempt * 3))
  done
fi
wait_for_lambda_ready "$LAMBDA_FUNCTION_NAME"

# One run at a time where the account allows it. Runs are idempotent anyway (write-once state, the
# root re-read before sending), so this only avoids a wasted duplicate transaction. Accounts at the
# default concurrency limit can't reserve any, so it is best-effort.
if ! aws lambda put-function-concurrency --function-name "$LAMBDA_FUNCTION_NAME" --reserved-concurrent-executions 1 \
  --profile "$PROFILE" --region "$REGION" --no-cli-pager >/dev/null 2>&1; then
  echo -e "${YELLOW}  Could not reserve concurrency (account limit); continuing: runs are idempotent.${NC}"
fi
# A failed scheduled run is retried by the next one in 6 hours; no async retries.
aws lambda put-function-event-invoke-config --function-name "$LAMBDA_FUNCTION_NAME" --maximum-retry-attempts 0 \
  --profile "$PROFILE" --region "$REGION" --no-cli-pager >/dev/null

# -------- Schedule --------
LAMBDA_ARN="arn:aws:lambda:${REGION}:${ACCOUNT_ID}:function:${LAMBDA_FUNCTION_NAME}"
SCHEDULER_ROLE_ARN="arn:aws:iam::${ACCOUNT_ID}:role/${SCHEDULER_ROLE_NAME}"
aws iam put-role-policy --role-name "$SCHEDULER_ROLE_NAME" --policy-name "${LAMBDA_FUNCTION_NAME}-invoke" \
  --policy-document "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Action\":\"lambda:InvokeFunction\",\"Resource\":\"${LAMBDA_ARN}\"}]}" \
  --profile "$PROFILE" --no-cli-pager
TARGET="{\"Arn\":\"${LAMBDA_ARN}\",\"RoleArn\":\"${SCHEDULER_ROLE_ARN}\"}"
for attempt in 1 2 3 4 5; do
  if aws scheduler get-schedule --name "$SCHEDULER_NAME" --profile "$PROFILE" --region "$REGION" >/dev/null 2>&1; then
    aws scheduler update-schedule --name "$SCHEDULER_NAME" --schedule-expression "$SCHEDULE_EXPRESSION" \
      --schedule-expression-timezone "$SCHEDULER_TIMEZONE" --flexible-time-window '{"Mode":"OFF"}' --target "$TARGET" \
      --profile "$PROFILE" --region "$REGION" --no-cli-pager >/dev/null && break
  else
    aws scheduler create-schedule --name "$SCHEDULER_NAME" --schedule-expression "$SCHEDULE_EXPRESSION" \
      --schedule-expression-timezone "$SCHEDULER_TIMEZONE" --flexible-time-window '{"Mode":"OFF"}' --target "$TARGET" \
      --profile "$PROFILE" --region "$REGION" --no-cli-pager >/dev/null && break
  fi
  echo "  schedule attempt $attempt failed (IAM propagation?), retrying..."; sleep $((attempt * 2))
done

rm -f lambda-deployment.zip
echo -e "${GREEN}Deployed ${LAMBDA_FUNCTION_NAME}${NC}"
echo "  Schedule: ${SCHEDULE_EXPRESSION} UTC   Writes: ${CONTRACT_WRITES_ENABLED}"
echo "  Run once now: aws lambda invoke --function-name ${LAMBDA_FUNCTION_NAME} --profile ${PROFILE} --region ${REGION} /dev/stdout"
