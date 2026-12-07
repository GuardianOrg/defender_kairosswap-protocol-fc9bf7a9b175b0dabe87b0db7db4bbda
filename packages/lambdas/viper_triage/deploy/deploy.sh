#!/bin/bash

# Deploys the viper_triage Lambda (ZIP / esbuild bundle) behind a public Lambda Function
# URL, backed by the S3 triage store. Idempotent: safe to re-run to push code, refresh
# CORS origins, or bump config.
#
# Usage:  ./deploy/deploy.sh [dev|prod]
#   ALLOWED_ORIGINS  comma-separated CORS allowlist (default: localhost dev origins only).
#                    Re-run with the Amplify domain once the board app exists, e.g.
#                    ALLOWED_ORIGINS="https://viper.kairosswap.com,https://dev.<appid>.amplifyapp.com" ./deploy/deploy.sh dev

set -euo pipefail

ENVIRONMENT=${1:-dev}
ENV_MODE=${2:-merge}                 # merge | replace (env-var handling on redeploy)
REGION="us-east-1"
PROFILE="kairos"

LAMBDA_FUNCTION_NAME="${ENVIRONMENT}-viper-triage"
LAMBDA_RUNTIME="nodejs22.x"
LAMBDA_HANDLER="dist/viper_triage.lambdaHandler"
LAMBDA_TIMEOUT=10
LAMBDA_MEMORY=256
# This lambda is internet-reachable, so it runs on the public role — NOT the shared
# execution role and NEVER the KMS signer role. The shared role previously granted it
# kms:Sign on the keeper + oracle signer keys and secretsmanager on kairos/lambda/*,
# so a handler bug here would have reached the protocol's signing keys.
LAMBDA_ROLE_NAME="kairos-lambda-public-role"
RESERVED_CONCURRENCY=5

S3_BUCKET="kairos-lambda-deployments"
S3_KEY="viper_triage/lambda-deployment.zip"

TRIAGE_BUCKET="kairos-viper"
TRIAGE_KEY="triage/${ENVIRONMENT}/triage.json"
SECRET_NAME="kairos/lambda/viper_triage/${ENVIRONMENT}"

# CORS allowlist the handler reflects (browser origins of the board). Includes the target
# domain by default; override to add the Amplify preview origin.
ALLOWED_ORIGINS="${ALLOWED_ORIGINS:-https://viper.kairosswap.com,http://localhost:4311,http://127.0.0.1:4311}"

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; NC='\033[0m'

echo -e "${GREEN}Deploying ${LAMBDA_FUNCTION_NAME} (Function URL + S3 store)...${NC}"

command -v aws >/dev/null 2>&1 || { echo -e "${RED}AWS CLI not found.${NC}"; exit 1; }
aws sts get-caller-identity --profile "$PROFILE" >/dev/null 2>&1 || { echo -e "${RED}Not logged in with profile '$PROFILE'.${NC}"; exit 1; }
ACCOUNT_ID=$(aws sts get-caller-identity --profile "$PROFILE" --query Account --output text)

wait_for_lambda_ready() {
  local fn="$1"
  for i in $(seq 1 60); do
    STATE=$(aws lambda get-function-configuration --function-name "$fn" --profile "$PROFILE" --region "$REGION" --query 'State' --output text 2>/dev/null || echo "NotFound")
    UPDATE=$(aws lambda get-function-configuration --function-name "$fn" --profile "$PROFILE" --region "$REGION" --query 'LastUpdateStatus' --output text 2>/dev/null || echo "Unknown")
    if [[ "$STATE" == "Active" && ( "$UPDATE" == "Successful" || "$UPDATE" == "None" ) ]]; then return 0; fi
    echo "  Waiting for Lambda ready (state=$STATE, update=$UPDATE)... $i/60"; sleep 2
  done
  echo -e "${RED}Lambda did not become ready in time${NC}"; return 1
}

# -------- Triage data bucket (idempotent, private, versioned) --------
echo -e "${GREEN}Ensuring triage bucket s3://${TRIAGE_BUCKET} ...${NC}"
if ! aws s3api head-bucket --bucket "$TRIAGE_BUCKET" --profile "$PROFILE" >/dev/null 2>&1; then
  aws s3api create-bucket --bucket "$TRIAGE_BUCKET" --region "$REGION" --profile "$PROFILE" >/dev/null
fi
aws s3api put-public-access-block --bucket "$TRIAGE_BUCKET" --profile "$PROFILE" \
  --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
# Versioning = free triage history + rollback if a bad write ever lands.
aws s3api put-bucket-versioning --bucket "$TRIAGE_BUCKET" --profile "$PROFILE" \
  --versioning-configuration Status=Enabled

# -------- Build --------
echo -e "${GREEN}Building...${NC}"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"; cd "$SCRIPT_DIR/.."
npm install
npm run build
[ -f "dist/viper_triage.js" ] || { echo -e "${RED}Build failed: dist/viper_triage.js not found${NC}"; exit 1; }

echo -e "${GREEN}Creating ZIP...${NC}"
rm -f lambda-deployment.zip
zip -j lambda-deployment.zip dist/viper_triage.js >/dev/null
aws s3 cp lambda-deployment.zip "s3://${S3_BUCKET}/${S3_KEY}" --profile "$PROFILE" --region "$REGION"

LAMBDA_ROLE_ARN="arn:aws:iam::${ACCOUNT_ID}:role/${LAMBDA_ROLE_NAME}"
# ALLOWED_ORIGINS is the browser CORS allowlist the handler reflects (the board origin[s]).
ENV_VARS="SECRET_NAME=${SECRET_NAME},TRIAGE_BUCKET=${TRIAGE_BUCKET},TRIAGE_KEY=${TRIAGE_KEY},ENVIRONMENT=${ENVIRONMENT},ALLOWED_ORIGINS=${ALLOWED_ORIGINS}"

# -------- Create or update the function --------
if aws lambda get-function --function-name "$LAMBDA_FUNCTION_NAME" --profile "$PROFILE" --region "$REGION" >/dev/null 2>&1; then
  echo "Updating existing function code..."
  aws lambda update-function-code --function-name "$LAMBDA_FUNCTION_NAME" \
    --s3-bucket "$S3_BUCKET" --s3-key "$S3_KEY" --profile "$PROFILE" --region "$REGION" --no-cli-pager >/dev/null
  wait_for_lambda_ready "$LAMBDA_FUNCTION_NAME"
  # Re-bind the execution role on EVERY deploy. --role is otherwise only passed on create,
  # so an existing function keeps whatever role it was created with and LAMBDA_ROLE_NAME
  # above is silently a no-op. This lambda is internet-reachable; its role must never drift
  # back onto one that can reach the signer keys.
  echo "Re-binding execution role to ${LAMBDA_ROLE_NAME}..."
  aws lambda update-function-configuration --function-name "$LAMBDA_FUNCTION_NAME" \
    --role "$LAMBDA_ROLE_ARN" --profile "$PROFILE" --region "$REGION" --no-cli-pager >/dev/null
  wait_for_lambda_ready "$LAMBDA_FUNCTION_NAME"
  if [[ "$ENV_MODE" == "replace" ]]; then
    aws lambda update-function-configuration --function-name "$LAMBDA_FUNCTION_NAME" \
      --environment "Variables={${ENV_VARS}}" --profile "$PROFILE" --region "$REGION" --no-cli-pager >/dev/null
  else
    EXISTING=$(aws lambda get-function-configuration --function-name "$LAMBDA_FUNCTION_NAME" --profile "$PROFILE" --region "$REGION" --query 'Environment.Variables' --output json 2>/dev/null || echo '{}')
    MERGED=$(echo "$EXISTING" | python3 -c "
import sys, json
d = json.load(sys.stdin) or {}
d.update({'SECRET_NAME':'${SECRET_NAME}','TRIAGE_BUCKET':'${TRIAGE_BUCKET}','TRIAGE_KEY':'${TRIAGE_KEY}','ENVIRONMENT':'${ENVIRONMENT}','ALLOWED_ORIGINS':'${ALLOWED_ORIGINS}'})
print(json.dumps(d))
")
    aws lambda update-function-configuration --function-name "$LAMBDA_FUNCTION_NAME" \
      --environment "{\"Variables\": $MERGED}" --profile "$PROFILE" --region "$REGION" --no-cli-pager >/dev/null
  fi
  wait_for_lambda_ready "$LAMBDA_FUNCTION_NAME"
else
  echo "Creating new function..."
  aws lambda create-function --function-name "$LAMBDA_FUNCTION_NAME" \
    --runtime "$LAMBDA_RUNTIME" --role "$LAMBDA_ROLE_ARN" --handler "$LAMBDA_HANDLER" \
    --code "S3Bucket=${S3_BUCKET},S3Key=${S3_KEY}" --timeout "$LAMBDA_TIMEOUT" --memory-size "$LAMBDA_MEMORY" \
    --environment "Variables={${ENV_VARS}}" --profile "$PROFILE" --region "$REGION" --no-cli-pager >/dev/null
  wait_for_lambda_ready "$LAMBDA_FUNCTION_NAME"
fi

# -------- Reserved concurrency (throttle guard: Function URLs have no built-in limit) --------
# Best-effort: reserving concurrency fails if it would drop the account's unreserved pool
# below its floor (10). Not fatal — the token gate + CORS are the real protection.
if ! aws lambda put-function-concurrency --function-name "$LAMBDA_FUNCTION_NAME" \
  --reserved-concurrent-executions "$RESERVED_CONCURRENCY" --profile "$PROFILE" --region "$REGION" --no-cli-pager >/dev/null 2>&1; then
  echo -e "${YELLOW}Skipped reserved concurrency (account unreserved pool too small to spare ${RESERVED_CONCURRENCY}).${NC}"
fi

# -------- Least-privilege access to the triage store + secret --------
# The explicit Deny names only the signing actions on purpose. Do NOT broaden it to
# `kms:*` — Lambda decrypts this function's own environment variables through the
# execution role against the AWS-managed aws/lambda key, so a blanket KMS deny makes
# every invocation fail with KMSAccessDeniedException before the handler runs.
echo -e "${YELLOW}Attaching scoped S3 + Secrets policy to ${LAMBDA_ROLE_NAME}...${NC}"
POLICY_DOC=$(cat <<EOF
{
  "Version": "2012-10-17",
  "Statement": [
    { "Sid": "TriageStoreObject", "Effect": "Allow", "Action": ["s3:GetObject","s3:PutObject"], "Resource": ["arn:aws:s3:::${TRIAGE_BUCKET}/triage/${ENVIRONMENT}/*"] },
    { "Sid": "TriageSecretOnly", "Effect": "Allow", "Action": ["secretsmanager:GetSecretValue"], "Resource": ["arn:aws:secretsmanager:${REGION}:${ACCOUNT_ID}:secret:${SECRET_NAME}-*"] },
    { "Sid": "DenySigningAnywhere", "Effect": "Deny", "Action": ["kms:Sign","kms:GetPublicKey","kms:CreateGrant"], "Resource": "*" }
  ]
}
EOF
)
echo "$POLICY_DOC" > /tmp/viper-triage-policy.json
aws iam put-role-policy --role-name "$LAMBDA_ROLE_NAME" --policy-name "ViperTriageStore-${ENVIRONMENT}" \
  --policy-document file:///tmp/viper-triage-policy.json --profile "$PROFILE" >/dev/null

# -------- Function URL (AWS_IAM; fronted by CloudFront) --------
# Public (NONE) Function URLs are blocked account-side, and CloudFront/OAC is the front door
# (infra/viper-cloudfront-setup.sh). So the URL is AWS_IAM — only CloudFront's signed requests
# reach it — and CORS is owned by the handler, not the URL config.
echo -e "${GREEN}Configuring Function URL (AWS_IAM, CloudFront-fronted)...${NC}"
if aws lambda get-function-url-config --function-name "$LAMBDA_FUNCTION_NAME" --profile "$PROFILE" --region "$REGION" >/dev/null 2>&1; then
  aws lambda update-function-url-config --function-name "$LAMBDA_FUNCTION_NAME" \
    --auth-type AWS_IAM --cors '{}' --profile "$PROFILE" --region "$REGION" --no-cli-pager >/dev/null
else
  aws lambda create-function-url-config --function-name "$LAMBDA_FUNCTION_NAME" \
    --auth-type AWS_IAM --cors '{}' --profile "$PROFILE" --region "$REGION" --no-cli-pager >/dev/null
fi

FUNCTION_URL=$(aws lambda get-function-url-config --function-name "$LAMBDA_FUNCTION_NAME" --profile "$PROFILE" --region "$REGION" --query 'FunctionUrl' --output text)

rm -f lambda-deployment.zip

echo -e "${GREEN}Deployment complete!${NC}"
echo "  Lambda:       ${LAMBDA_FUNCTION_NAME}"
echo "  Function URL: ${FUNCTION_URL}"
echo "  Triage store: s3://${TRIAGE_BUCKET}/${TRIAGE_KEY}"
echo ""
echo -e "${YELLOW}Next: run infra/viper-cloudfront-setup.sh ${ENVIRONMENT} to create the CloudFront front door,${NC}"
echo -e "${YELLOW}then set VITE_VIPER_API_BASE to the CloudFront domain (NOT the Function URL) in Amplify.${NC}"

# -------- Secret bootstrap (printed, NOT executed — mint tokens deliberately) --------
if ! aws secretsmanager describe-secret --secret-id "$SECRET_NAME" --profile "$PROFILE" --region "$REGION" >/dev/null 2>&1; then
  echo ""
  echo -e "${YELLOW}No secret ${SECRET_NAME} yet. Create it with your per-user tokens, e.g.:${NC}"
  echo "  aws secretsmanager create-secret --name ${SECRET_NAME} --profile ${PROFILE} --region ${REGION} \\"
  echo "    --secret-string '{\"TOKENS\":\"{\\\"'\"\$(openssl rand -hex 24)\"'\\\":\\\"Vince\\\"}\"}'"
  echo -e "${YELLOW}Add more members as \"<token>\":\"<name>\" pairs inside the TOKENS JSON. Revoke by removing a pair.${NC}"
fi
