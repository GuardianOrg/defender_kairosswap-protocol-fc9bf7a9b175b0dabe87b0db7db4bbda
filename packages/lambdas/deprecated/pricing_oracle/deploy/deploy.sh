#!/bin/bash

# Deploys the pricing_oracle Lambda as a Docker container image
# and creates/updates an EventBridge Scheduler to run every 12 hours.
#
# Usage: bash deploy.sh [dev|prod]

set -euo pipefail

# -------- Config --------
ENVIRONMENT=${1:-dev}
REGION="us-east-1"
PROFILE="kairos"
LAMBDA_FUNCTION_NAME="${ENVIRONMENT}-pricing-oracle"
LAMBDA_TIMEOUT=900          # 15 minutes (model calibration + MC simulation)
LAMBDA_MEMORY=3008          # 3 GB (account max) — sufficient for 10k MC paths with fan-out
ECR_REPO_NAME="kairos-pricing-oracle"
S3_CACHE_BUCKET="kairos-pricing-oracle"

# Oracle contract addresses (per protocol × network) — V2 with EIP-712 multi-sig
# Base
ORACLE_ADDRESS_AAVE_USDC_BASE="0x1233c3437723a85140881083B7D44e743a4e325d"
ORACLE_ADDRESS_MORPHO_USDC_CBBTC_BASE="0x3b964A9820E5781C57D9809b521A0134E9C886A4"
ORACLE_ADDRESS_COMPOUND_USDC_BASE="0xdA3f532C48587A6373400097505495F144dEf53e"
ORACLE_ADDRESS_ETH_STAKING_BASE="0x00426D7a282714c661E4a968e7704fccf06A91bD"

# RiskRateOracle addresses (per protocol × network)
# Base
RISK_ORACLE_ADDRESS_AAVE_USDC_BASE="0x3dF12D9b3B0E549155dc2195251359CD5803E2d9"
RISK_ORACLE_ADDRESS_MORPHO_USDC_CBBTC_BASE="0x44cDd9f972a4B0dfd7C76dd6E6b2D97f0B16959C"
RISK_ORACLE_ADDRESS_COMPOUND_USDC_BASE="0x6D44A34654826Ca6cEEDaa53C2354EA9cceE1965"
RISK_ORACLE_ADDRESS_ETH_STAKING_BASE="0x131042873E26261638BB16C6a1B0aBa576D97D71"
# Mainnet
RISK_ORACLE_ADDRESS_AAVE_USDC_MAINNET=""
RISK_ORACLE_ADDRESS_MORPHO_USDC_CBBTC_MAINNET=""
RISK_ORACLE_ADDRESS_COMPOUND_USDC_MAINNET=""
RISK_ORACLE_ADDRESS_ETH_STAKING_MAINNET=""

# KMS oracle signer key (must be set per environment before running deploy)
KMS_ORACLE_SIGNER_KEY_ID="${KMS_ORACLE_SIGNER_KEY_ID:?KMS_ORACLE_SIGNER_KEY_ID env var is required}"

# Slack webhook is stored in Secrets Manager (not hardcoded)

# Monte Carlo paths (tune based on Lambda memory — 5k for 3GB, 10k for 10GB)
MC_NUM_PATHS="5000"

# Low balance alert threshold (ETH)
LOW_BALANCE_THRESHOLD_ETH="0.005"
# Mainnet
ORACLE_ADDRESS_AAVE_USDC_MAINNET=""             # Set after mainnet deployment
ORACLE_ADDRESS_MORPHO_USDC_CBBTC_MAINNET=""     # Set after mainnet deployment
ORACLE_ADDRESS_COMPOUND_USDC_MAINNET=""         # Set after mainnet deployment
ORACLE_ADDRESS_ETH_STAKING_MAINNET=""           # Set after mainnet deployment

# EventBridge Scheduler — every 12 hours
SCHEDULER_NAME="${LAMBDA_FUNCTION_NAME}-schedule"
SCHEDULER_TIMEZONE="UTC"
SCHEDULE_EXPRESSION="rate(12 hours)"

# IAM roles (shared with crank-oracles)
LAMBDA_ROLE_NAME="kairos-lambda-execution-role"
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

# -------- Create S3 Cache Bucket (if not exists) --------
echo -e "${YELLOW}📦 Ensuring S3 bucket exists: ${S3_CACHE_BUCKET}...${NC}"
if ! aws s3api head-bucket --bucket "$S3_CACHE_BUCKET" --region "$REGION" --profile "$PROFILE" 2>/dev/null; then
  aws s3 mb "s3://${S3_CACHE_BUCKET}" --region "$REGION" --profile "$PROFILE"
  echo -e "${GREEN}  Created bucket: ${S3_CACHE_BUCKET}${NC}"
else
  echo -e "${GREEN}  Bucket already exists${NC}"
fi

# -------- Build Docker Image --------
echo -e "${YELLOW}📦 Building Docker image...${NC}"
cd "$(dirname "$0")/.."

docker build --platform linux/amd64 -t "${ECR_REPO_NAME}:latest" .

# -------- Push to ECR --------
echo -e "${YELLOW}📤 Pushing to ECR...${NC}"

# Create repo if not exists
aws ecr describe-repositories --repository-names "$ECR_REPO_NAME" \
  --region "$REGION" --profile "$PROFILE" >/dev/null 2>&1 || \
aws ecr create-repository --repository-name "$ECR_REPO_NAME" \
  --region "$REGION" --profile "$PROFILE" >/dev/null

# Login to ECR
aws ecr get-login-password --region "$REGION" --profile "$PROFILE" | \
  docker login --username AWS --password-stdin "${ACCOUNT_ID}.dkr.ecr.${REGION}.amazonaws.com"

docker tag "${ECR_REPO_NAME}:latest" "${ECR_URI}:latest"
docker push "${ECR_URI}:latest"

IMAGE_URI="${ECR_URI}:latest"

# -------- Create or Update Lambda --------
ROLE_ARN="arn:aws:iam::${ACCOUNT_ID}:role/${LAMBDA_ROLE_NAME}"
FUNCTION_EXISTS=false
if aws lambda get-function --function-name "$LAMBDA_FUNCTION_NAME" \
  --region "$REGION" --profile "$PROFILE" >/dev/null 2>&1; then
  FUNCTION_EXISTS=true
fi

# Environment variables — SLACK_WEBHOOK_URL is now in Secrets Manager
ENV_VARS="{SECRET_NAME=kairos/lambda/crank-oracles/${ENVIRONMENT},S3_CACHE_BUCKET=${S3_CACHE_BUCKET},KMS_ORACLE_SIGNER_KEY_ID=${KMS_ORACLE_SIGNER_KEY_ID},MC_NUM_PATHS=${MC_NUM_PATHS},LOW_BALANCE_THRESHOLD_ETH=${LOW_BALANCE_THRESHOLD_ETH},ORACLE_ADDRESS_AAVE_USDC_BASE=${ORACLE_ADDRESS_AAVE_USDC_BASE},ORACLE_ADDRESS_AAVE_USDC_MAINNET=${ORACLE_ADDRESS_AAVE_USDC_MAINNET},ORACLE_ADDRESS_MORPHO_USDC_CBBTC_BASE=${ORACLE_ADDRESS_MORPHO_USDC_CBBTC_BASE},ORACLE_ADDRESS_MORPHO_USDC_CBBTC_MAINNET=${ORACLE_ADDRESS_MORPHO_USDC_CBBTC_MAINNET},ORACLE_ADDRESS_COMPOUND_USDC_BASE=${ORACLE_ADDRESS_COMPOUND_USDC_BASE},ORACLE_ADDRESS_COMPOUND_USDC_MAINNET=${ORACLE_ADDRESS_COMPOUND_USDC_MAINNET},ORACLE_ADDRESS_ETH_STAKING_BASE=${ORACLE_ADDRESS_ETH_STAKING_BASE},ORACLE_ADDRESS_ETH_STAKING_MAINNET=${ORACLE_ADDRESS_ETH_STAKING_MAINNET},RISK_ORACLE_ADDRESS_AAVE_USDC_BASE=${RISK_ORACLE_ADDRESS_AAVE_USDC_BASE},RISK_ORACLE_ADDRESS_AAVE_USDC_MAINNET=${RISK_ORACLE_ADDRESS_AAVE_USDC_MAINNET},RISK_ORACLE_ADDRESS_MORPHO_USDC_CBBTC_BASE=${RISK_ORACLE_ADDRESS_MORPHO_USDC_CBBTC_BASE},RISK_ORACLE_ADDRESS_MORPHO_USDC_CBBTC_MAINNET=${RISK_ORACLE_ADDRESS_MORPHO_USDC_CBBTC_MAINNET},RISK_ORACLE_ADDRESS_COMPOUND_USDC_BASE=${RISK_ORACLE_ADDRESS_COMPOUND_USDC_BASE},RISK_ORACLE_ADDRESS_COMPOUND_USDC_MAINNET=${RISK_ORACLE_ADDRESS_COMPOUND_USDC_MAINNET},RISK_ORACLE_ADDRESS_ETH_STAKING_BASE=${RISK_ORACLE_ADDRESS_ETH_STAKING_BASE},RISK_ORACLE_ADDRESS_ETH_STAKING_MAINNET=${RISK_ORACLE_ADDRESS_ETH_STAKING_MAINNET},ENVIRONMENT=${ENVIRONMENT}}"

if [ "$FUNCTION_EXISTS" = true ]; then
  echo -e "${YELLOW}🔄 Updating Lambda code...${NC}"
  aws lambda update-function-code \
    --function-name "$LAMBDA_FUNCTION_NAME" \
    --image-uri "$IMAGE_URI" \
    --region "$REGION" --profile "$PROFILE" >/dev/null

  wait_for_lambda_ready "$LAMBDA_FUNCTION_NAME"

  echo -e "${YELLOW}⚙️  Updating Lambda configuration + env vars...${NC}"
  aws lambda update-function-configuration \
    --function-name "$LAMBDA_FUNCTION_NAME" \
    --role "$ROLE_ARN" \
    --timeout "$LAMBDA_TIMEOUT" \
    --memory-size "$LAMBDA_MEMORY" \
    --environment "Variables=$ENV_VARS" \
    --region "$REGION" --profile "$PROFILE" >/dev/null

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
    --environment "Variables=$ENV_VARS" \
    --region "$REGION" --profile "$PROFILE" >/dev/null

  wait_for_lambda_ready "$LAMBDA_FUNCTION_NAME"
fi

FUNCTION_ARN="arn:aws:lambda:${REGION}:${ACCOUNT_ID}:function:${LAMBDA_FUNCTION_NAME}"

# -------- Self-invoke permission (fan-out pattern) --------
echo -e "${YELLOW}🔁 Adding self-invoke permission to Lambda execution role...${NC}"
SELF_INVOKE_POLICY=$(cat <<EOF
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
echo "$SELF_INVOKE_POLICY" > /tmp/lambda-self-invoke-policy.json
aws iam put-role-policy \
  --role-name "$LAMBDA_ROLE_NAME" \
  --policy-name "SelfInvoke-${LAMBDA_FUNCTION_NAME}" \
  --policy-document file:///tmp/lambda-self-invoke-policy.json \
  --profile "$PROFILE" >/dev/null

# -------- KMS Signing Permission --------
echo -e "${YELLOW}🔐 Adding KMS signing permission to Lambda execution role...${NC}"
KMS_KEY_ARN="arn:aws:kms:${REGION}:${ACCOUNT_ID}:key/${KMS_ORACLE_SIGNER_KEY_ID}"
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
echo "$KMS_POLICY" > /tmp/kms-oracle-signer-policy.json
aws iam put-role-policy \
  --role-name "$LAMBDA_ROLE_NAME" \
  --policy-name "KmsOracleSigner" \
  --policy-document file:///tmp/kms-oracle-signer-policy.json \
  --profile "$PROFILE" >/dev/null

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

# -------- Create/Update EventBridge Scheduler --------
echo -e "${YELLOW}🕒 Creating/updating EventBridge Scheduler (every 12h)...${NC}"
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

# -------- CloudWatch Alarms --------
echo -e "${YELLOW}🔔 Setting up CloudWatch alarms...${NC}"

# Alarm: Lambda errors
aws cloudwatch put-metric-alarm \
  --alarm-name "${LAMBDA_FUNCTION_NAME}-errors" \
  --alarm-description "Pricing oracle Lambda invocation errors" \
  --namespace "AWS/Lambda" \
  --metric-name Errors \
  --dimensions Name=FunctionName,Value="$LAMBDA_FUNCTION_NAME" \
  --statistic Sum \
  --period 86400 \
  --evaluation-periods 1 \
  --threshold 1 \
  --comparison-operator GreaterThanOrEqualToThreshold \
  --treat-missing-data notBreaching \
  --region "$REGION" --profile "$PROFILE" >/dev/null

# Alarm: Lambda duration approaching timeout
aws cloudwatch put-metric-alarm \
  --alarm-name "${LAMBDA_FUNCTION_NAME}-duration" \
  --alarm-description "Pricing oracle Lambda approaching timeout (>800s of 900s)" \
  --namespace "AWS/Lambda" \
  --metric-name Duration \
  --dimensions Name=FunctionName,Value="$LAMBDA_FUNCTION_NAME" \
  --statistic Maximum \
  --period 86400 \
  --evaluation-periods 1 \
  --threshold 800000 \
  --comparison-operator GreaterThanOrEqualToThreshold \
  --treat-missing-data notBreaching \
  --region "$REGION" --profile "$PROFILE" >/dev/null

echo -e "${GREEN}✅ Deployed ${LAMBDA_FUNCTION_NAME} (${SCHEDULE_EXPRESSION})${NC}"
echo -e "${GREEN}   Lambda ARN: ${FUNCTION_ARN}${NC}"
echo -e "${GREEN}   Scheduler:  ${SCHEDULER_NAME}${NC}"
echo -e "${GREEN}   S3 Bucket:  ${S3_CACHE_BUCKET}${NC}"
echo -e "${GREEN}   Alarms:     ${LAMBDA_FUNCTION_NAME}-errors, ${LAMBDA_FUNCTION_NAME}-duration${NC}"
