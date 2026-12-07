#!/bin/bash

# Public front door for the viper_triage Lambda via API Gateway HTTP API.
#
# Why API Gateway (not CloudFront/Function URL): this account is unverified, so AWS blocks
# both public (AuthType NONE) Function URLs and CloudFront distribution creation. API Gateway
# HTTP APIs work, invoke the Lambda directly (no Function URL needed), and deliver the same
# payload-v2 event the handler already parses. The per-user bearer token is enforced in the
# handler (401 for missing/invalid) — proven at this public edge.
#
# Usage:  ./infra/viper-apigateway-setup.sh [dev]

set -euo pipefail

ENVIRONMENT="${1:-dev}"
FN="${ENVIRONMENT}-viper-triage"
API_NAME="viper-triage-${ENVIRONMENT}"
REGION="us-east-1"
PROFILE="kairos"

GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RED='\033[0;31m'; NC='\033[0m'

ACCOUNT_ID=$(aws sts get-caller-identity --profile "$PROFILE" --query Account --output text)
LAMBDA_ARN="arn:aws:lambda:${REGION}:${ACCOUNT_ID}:function:${FN}"

# Reuse an existing API of this name, else quick-create (integration + $default route + stage).
API_ID=$(aws apigatewayv2 get-apis --profile "$PROFILE" --region "$REGION" \
  --query "Items[?Name=='${API_NAME}'].ApiId | [0]" --output text 2>/dev/null || echo "None")
if [[ "$API_ID" == "None" || -z "$API_ID" ]]; then
  echo -e "${GREEN}Creating HTTP API ${API_NAME}...${NC}"
  API_ID=$(aws apigatewayv2 create-api --name "$API_NAME" --protocol-type HTTP --target "$LAMBDA_ARN" \
    --profile "$PROFILE" --region "$REGION" --query 'ApiId' --output text)
fi
ENDPOINT="https://${API_ID}.execute-api.${REGION}.amazonaws.com"
echo "  API: ${API_ID} → ${ENDPOINT}"

# Quick-create does NOT reliably add the invoke permission — add it idempotently.
aws lambda add-permission --function-name "$FN" \
  --statement-id "apigw-invoke-${ENVIRONMENT}" --action lambda:InvokeFunction \
  --principal apigateway.amazonaws.com \
  --source-arn "arn:aws:execute-api:${REGION}:${ACCOUNT_ID}:${API_ID}/*/*" \
  --profile "$PROFILE" --region "$REGION" --no-cli-pager >/dev/null 2>&1 || echo "  (invoke permission already present)"

echo -e "${GREEN}Done.${NC}"
echo "  Set VITE_VIPER_API_BASE=${ENDPOINT} in the Amplify board app env vars."
echo -e "${YELLOW}CORS: the Lambda reflects ALLOWED_ORIGINS (set in deploy.sh); re-run deploy.sh with the${NC}"
echo -e "${YELLOW}Amplify preview origin added if the board isn't served from https://viper.kairosswap.com.${NC}"
