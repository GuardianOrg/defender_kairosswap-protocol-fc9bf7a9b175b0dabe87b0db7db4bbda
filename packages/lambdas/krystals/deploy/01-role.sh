#!/bin/bash
# Step 1: the krystals lambda's execution role for one environment. Usage: ./01-role.sh <dev|prod>
# The environment's KMS key (step 2) lets only this role sign. Roles are never shared between environments.
set -euo pipefail
ENVIRONMENT=${1:?usage: 01-role.sh <dev|prod>}
PROFILE=kairos
if [ "$ENVIRONMENT" = "prod" ]; then ROLE=kairos-lambda-krystals-role; else ROLE="kairos-lambda-krystals-${ENVIRONMENT}-role"; fi
if aws iam get-role --role-name "$ROLE" --profile "$PROFILE" >/dev/null 2>&1; then
  echo "Role $ROLE already exists"; exit 0
fi
aws iam create-role --role-name "$ROLE" --profile "$PROFILE" --no-cli-pager \
  --description "Krystals lambda (${ENVIRONMENT}): signs KrystalsDistributor roots with its own KMS key" \
  --assume-role-policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"lambda.amazonaws.com"},"Action":"sts:AssumeRole"}]}' \
  --query Role.Arn --output text
aws iam attach-role-policy --role-name "$ROLE" --profile "$PROFILE" \
  --policy-arn arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole
echo "Created $ROLE"
