#!/usr/bin/env bash
# WAF Logging Setup - Enables logging on both the API and indexer WAFs.
# Logs go to CloudWatch with 30-day retention, filtered to BLOCK + COUNT only.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ ! -f "$SCRIPT_DIR/.env" ]; then
  echo "ERROR: $SCRIPT_DIR/.env not found. Copy .env.example to .env and fill in values." >&2
  exit 1
fi
source "$SCRIPT_DIR/.env"

PROFILE="kairos"
REGION="us-east-1"

declare -A WAFS=(
  ["kairos-backend-waf"]="aws-waf-logs-kairos-backend"
  ["kairos-indexer-waf"]="aws-waf-logs-kairos-indexer"
)

echo "=== WAF Logging Setup ==="

for WAF_NAME in "${!WAFS[@]}"; do
  LOG_GROUP="${WAFS[$WAF_NAME]}"
  echo ""
  echo "--- $WAF_NAME -> $LOG_GROUP ---"

  # Get WAF ARN
  WAF_ARN=$(aws wafv2 list-web-acls --scope REGIONAL \
    --query "WebACLs[?Name=='$WAF_NAME'].ARN | [0]" --output text \
    --region "$REGION" --profile "$PROFILE" 2>/dev/null)

  if [ "$WAF_ARN" = "None" ] || [ -z "$WAF_ARN" ]; then
    echo "  WARNING: WAF '$WAF_NAME' not found, skipping."
    continue
  fi

  # Create log group if it doesn't exist
  aws logs create-log-group \
    --log-group-name "$LOG_GROUP" \
    --region "$REGION" --profile "$PROFILE" 2>/dev/null || true

  aws logs put-retention-policy \
    --log-group-name "$LOG_GROUP" \
    --retention-in-days 30 \
    --region "$REGION" --profile "$PROFILE"

  LOG_GROUP_ARN="arn:aws:logs:$REGION:$ACCOUNT_ID:log-group:$LOG_GROUP"

  # Enable logging with BLOCK + COUNT filter
  aws wafv2 put-logging-configuration --logging-configuration "{
    \"ResourceArn\": \"$WAF_ARN\",
    \"LogDestinationConfigs\": [\"$LOG_GROUP_ARN\"],
    \"LoggingFilter\": {
      \"DefaultBehavior\": \"DROP\",
      \"Filters\": [
        {
          \"Behavior\": \"KEEP\",
          \"Conditions\": [{\"ActionCondition\": {\"Action\": \"BLOCK\"}}],
          \"Requirement\": \"MEETS_ANY\"
        },
        {
          \"Behavior\": \"KEEP\",
          \"Conditions\": [{\"ActionCondition\": {\"Action\": \"COUNT\"}}],
          \"Requirement\": \"MEETS_ANY\"
        }
      ]
    }
  }" --region "$REGION" --profile "$PROFILE" > /dev/null

  echo "  Logging enabled (30-day retention, BLOCK+COUNT filter)"
done

echo ""
echo "=== Done ==="
echo "View logs: aws logs tail aws-waf-logs-kairos-backend --follow --profile $PROFILE --region $REGION"
