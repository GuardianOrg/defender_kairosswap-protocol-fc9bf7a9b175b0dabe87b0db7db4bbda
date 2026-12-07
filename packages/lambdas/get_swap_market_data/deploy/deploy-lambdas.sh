#!/bin/bash

# Disable pager to prevent logs from opening in vim
export PAGER=cat

# Deploys ONE swap-market-data Lambda per environment. Each timeframe is a
# separate EventBridge rule on that function, passing {"timeframe": "..."}
# as the invocation payload — the handler reads event.timeframe.
#
# Running this against an environment that still has the legacy per-timeframe
# functions (e.g. dev-swap-market-data-5m) repoints their schedule rules at
# the consolidated function, leaving the old functions orphaned (no triggers).
# Delete them manually once the consolidated function is verified.
#
# Usage:
#   ./deploy/deploy-lambdas.sh [dev|prod]
#
# Examples:
#   ./deploy/deploy-lambdas.sh        # Deploys dev environment (default)
#   ./deploy/deploy-lambdas.sh dev    # Deploys dev environment
#   ./deploy/deploy-lambdas.sh prod   # Deploys prod environment

set -e

# Configuration
ENVIRONMENT=${1:-dev}  # dev or prod, defaults to dev
LAMBDA_FUNCTION_NAME="${ENVIRONMENT}-swap-market-data"
REGION="us-east-1"
PROFILE="kairos"
ROLE_NAME="kairos-lambda-execution-role"
TIMEOUT=300
MEMORY_SIZE=512
SECRET_NAME="kairos/lambda/swap-market-data/${ENVIRONMENT}"
S3_BUCKET="kairos-lambda-deployments"
S3_KEY="swap-market-data/lambda-deployment.zip"
# tsconfig rootDir is ../ so tsc emits files under their package subdir.
LAMBDA_HANDLER="dist/get_swap_market_data/get_swap_market_data.lambdaHandler"

# Timeframes and their schedules
TIMEFRAMES="5m 1h 1d 1w 1mo"

# Wait until a lambda function is Active and not updating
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

get_schedule() {
    case "$1" in
        # EventBridge uses 6-field CRON: (minutes hours day-of-month month day-of-week year)
        # dev is offset 2-3 minutes from prod: both environments share one QuikNode account with a
        # per-second request cap, and prod + dev firing in the same minute is what tripped it on
        # 2026-09-17. The offsets live here so a redeploy cannot put dev back on prod's minute.
        "5m")  [ "$ENVIRONMENT" = "dev" ] && echo "cron(2/5 * * * ? *)"  || echo "cron(0/5 * * * ? *)" ;;   # Every 5 minutes
        "1h")  [ "$ENVIRONMENT" = "dev" ] && echo "cron(3 * * * ? *)"    || echo "cron(0 * * * ? *)" ;;     # Every hour
        "1d")  [ "$ENVIRONMENT" = "dev" ] && echo "cron(3 0 * * ? *)"    || echo "cron(0 0 * * ? *)" ;;     # Daily 00:00 UTC
        "1w")  [ "$ENVIRONMENT" = "dev" ] && echo "cron(3 0 ? * SUN *)"  || echo "cron(0 0 ? * SUN *)" ;;   # Weekly Sunday 00:00 UTC
        "1mo") [ "$ENVIRONMENT" = "dev" ] && echo "cron(3 0 1 * ? *)"    || echo "cron(0 0 1 * ? *)" ;;    # Monthly 1st 00:00 UTC
        *)     [ "$ENVIRONMENT" = "dev" ] && echo "cron(3 0 * * ? *)"    || echo "cron(0 0 * * ? *)" ;;
    esac
}

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m' # No Color

echo -e "${GREEN}🚀 Starting deployment of ${LAMBDA_FUNCTION_NAME}...${NC}"

# Check if AWS CLI is installed
if ! command -v aws &> /dev/null; then
    echo -e "${RED}❌ AWS CLI is not installed. Please install it first.${NC}"
    exit 1
fi

# Check if we're logged in to AWS with kairos profile
if ! aws sts get-caller-identity --profile "$PROFILE" &> /dev/null; then
    echo -e "${RED}❌ Not logged in to AWS with profile '$PROFILE'. Please run 'aws configure --profile $PROFILE' first.${NC}"
    exit 1
fi

echo -e "${GREEN}🛠️  Deploying to ${ENVIRONMENT} environment with Secrets Manager secret: ${SECRET_NAME}${NC}"

# Build the lambda package
echo -e "${YELLOW}📦 Building lambda package...${NC}"
cd "$(dirname "$0")/.."
npm install --legacy-peer-deps
npm run build

if [ ! -f "dist/get_swap_market_data/get_swap_market_data.js" ]; then
    echo -e "${RED}❌ Build failed. dist/get_swap_market_data/get_swap_market_data.js not found.${NC}"
    exit 1
fi

# Create deployment package with production-only dependencies
echo -e "${YELLOW}📦 Creating deployment package (production deps only)...${NC}"
rm -f lambda-deployment.zip

# Stash full node_modules, install prod-only, zip, then restore
mv node_modules node_modules_dev
npm install --production --legacy-peer-deps
zip -r lambda-deployment.zip dist/ node_modules/ package.json >/dev/null
ZIP_SIZE=$(wc -c < lambda-deployment.zip | tr -d ' ')
echo -e "${YELLOW}  ZIP size: $(echo "$ZIP_SIZE / 1048576" | bc)MB${NC}"

# Restore full node_modules
rm -rf node_modules
mv node_modules_dev node_modules

# Upload ZIP to S3 (Lambda direct upload limit is ~67MB; S3 supports up to 250MB)
echo -e "${YELLOW}📤 Uploading deployment ZIP to s3://${S3_BUCKET}/${S3_KEY}...${NC}"
aws s3 cp lambda-deployment.zip "s3://${S3_BUCKET}/${S3_KEY}" --region "$REGION" --profile "$PROFILE"

ACCOUNT_ID=$(aws sts get-caller-identity --profile "$PROFILE" --query Account --output text)
FUNCTION_ARN="arn:aws:lambda:${REGION}:${ACCOUNT_ID}:function:${LAMBDA_FUNCTION_NAME}"

# Create or update the single lambda function
if aws lambda get-function --function-name "$LAMBDA_FUNCTION_NAME" --region "$REGION" --profile "$PROFILE" &> /dev/null; then
    echo -e "${YELLOW}🔄 Updating existing function ${LAMBDA_FUNCTION_NAME}...${NC}"
    aws lambda update-function-code \
        --function-name "$LAMBDA_FUNCTION_NAME" \
        --s3-bucket "$S3_BUCKET" \
        --s3-key "$S3_KEY" \
        --region "$REGION" \
        --profile "$PROFILE"

    # Wait for code update to finish before updating configuration
    wait_for_lambda_ready "$LAMBDA_FUNCTION_NAME"

    aws lambda update-function-configuration \
        --function-name "$LAMBDA_FUNCTION_NAME" \
        --handler "$LAMBDA_HANDLER" \
        --environment Variables="{SECRET_NAME=${SECRET_NAME},ENVIRONMENT=${ENVIRONMENT}}" \
        --timeout "$TIMEOUT" \
        --memory-size "$MEMORY_SIZE" \
        --region "$REGION" \
        --profile "$PROFILE"

    # Wait for configuration update to complete
    wait_for_lambda_ready "$LAMBDA_FUNCTION_NAME"
else
    echo -e "${YELLOW}🆕 Creating new function ${LAMBDA_FUNCTION_NAME}...${NC}"
    aws lambda create-function \
        --function-name "$LAMBDA_FUNCTION_NAME" \
        --runtime nodejs22.x \
        --role "arn:aws:iam::${ACCOUNT_ID}:role/${ROLE_NAME}" \
        --handler "$LAMBDA_HANDLER" \
        --code S3Bucket="$S3_BUCKET",S3Key="$S3_KEY" \
        --environment Variables="{SECRET_NAME=${SECRET_NAME},ENVIRONMENT=${ENVIRONMENT}}" \
        --timeout "$TIMEOUT" \
        --memory-size "$MEMORY_SIZE" \
        --region "$REGION" \
        --profile "$PROFILE"

    # Wait until function becomes Active before proceeding
    wait_for_lambda_ready "$LAMBDA_FUNCTION_NAME"
fi

# One EventBridge rule per timeframe, all targeting the same function with a
# per-rule input payload. Rule names intentionally match the legacy
# per-timeframe naming (<env>-swap-market-data-<tf>-schedule) so this deploy
# atomically repoints the existing schedules away from the legacy functions.
for timeframe in $TIMEFRAMES; do
    rule_name="${ENVIRONMENT}-swap-market-data-${timeframe}-schedule"
    schedule=$(get_schedule "$timeframe")

    echo -e "${YELLOW}⏰ Scheduling ${rule_name} (${schedule})...${NC}"

    aws events put-rule \
        --name "$rule_name" \
        --schedule-expression "$schedule" \
        --region "$REGION" \
        --profile "$PROFILE"

    # Allow this rule to invoke the function. Fails harmlessly if the
    # statement already exists from a previous deploy.
    aws lambda add-permission \
        --function-name "$LAMBDA_FUNCTION_NAME" \
        --statement-id "allow-cloudwatch-${timeframe}" \
        --action lambda:InvokeFunction \
        --principal events.amazonaws.com \
        --source-arn "arn:aws:events:${REGION}:${ACCOUNT_ID}:rule/${rule_name}" \
        --region "$REGION" \
        --profile "$PROFILE" 2>/dev/null \
        && echo "  invoke permission added" \
        || echo "  invoke permission already present"

    # Target the consolidated function, passing the timeframe in the payload.
    aws events put-targets \
        --rule "$rule_name" \
        --targets "[{\"Id\":\"1\",\"Arn\":\"${FUNCTION_ARN}\",\"Input\":\"{\\\"timeframe\\\":\\\"${timeframe}\\\"}\"}]" \
        --region "$REGION" \
        --profile "$PROFILE"

    echo -e "${GREEN}✅ ${rule_name} -> ${LAMBDA_FUNCTION_NAME} {\"timeframe\":\"${timeframe}\"}${NC}"
done

# Clean up
rm -f lambda-deployment.zip

echo -e "${GREEN}🎉 Deployed ${LAMBDA_FUNCTION_NAME} with ${TIMEFRAMES// /, } schedules${NC}"
echo -e "${YELLOW}📋 Summary:${NC}"
for timeframe in $TIMEFRAMES; do
    echo -e "  • ${ENVIRONMENT}-swap-market-data-${timeframe}-schedule ($(get_schedule "$timeframe")) -> {\"timeframe\":\"${timeframe}\"}"
done

echo -e "${YELLOW}💡 If migrating from the legacy per-timeframe functions:${NC}"
echo -e "  The schedule rules above now target ${LAMBDA_FUNCTION_NAME}; the legacy"
echo -e "  ${ENVIRONMENT}-swap-market-data-{5m,1h,1d,1w,1mo} functions no longer have triggers."
echo -e "  After verifying a full cycle, delete them with:"
echo -e "    for tf in 5m 1h 1d 1w 1mo; do"
echo -e "      aws lambda delete-function --function-name ${ENVIRONMENT}-swap-market-data-\$tf --region ${REGION} --profile ${PROFILE}"
echo -e "    done"
