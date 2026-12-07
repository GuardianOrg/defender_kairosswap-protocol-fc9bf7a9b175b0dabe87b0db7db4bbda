#!/bin/bash
# Step 1: the market maker's two roles. Usage: ./01-roles.sh prod
#   kairos-orderbook-maker-<env>-task       what the container runs as; the only principal its KMS key
#                                            (step 2) lets sign. Nothing else is granted to it.
#   kairos-orderbook-maker-<env>-execution  what ECS pulls the image, writes logs and reads the
#                                            service's secret (step 3) with.
set -euo pipefail
ENVIRONMENT=${1:?usage: 01-roles.sh <env>}
PROFILE=kairos; REGION=us-east-1
ACCOUNT=$(aws sts get-caller-identity --profile "$PROFILE" --query Account --output text)
TASK="kairos-orderbook-maker-${ENVIRONMENT}-task"
EXEC="kairos-orderbook-maker-${ENVIRONMENT}-execution"
TRUST=$(cat <<JSON
{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"ecs-tasks.amazonaws.com"},
 "Action":"sts:AssumeRole","Condition":{"StringEquals":{"aws:SourceAccount":"${ACCOUNT}"}}}]}
JSON
)
for ROLE in "$TASK" "$EXEC"; do
  if aws iam get-role --role-name "$ROLE" --profile "$PROFILE" >/dev/null 2>&1; then
    echo "Role $ROLE already exists"
  else
    aws iam create-role --role-name "$ROLE" --profile "$PROFILE" --no-cli-pager \
      --description "Order book market maker (${ENVIRONMENT}) on Fargate" \
      --assume-role-policy-document "$TRUST" --query Role.Arn --output text
  fi
done
aws iam attach-role-policy --role-name "$EXEC" --profile "$PROFILE" \
  --policy-arn arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy
aws iam put-role-policy --role-name "$EXEC" --profile "$PROFILE" --policy-name ReadMakerSecret \
  --policy-document "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Action\":\"secretsmanager:GetSecretValue\",\"Resource\":\"arn:aws:secretsmanager:${REGION}:${ACCOUNT}:secret:kairos/orderbook-maker/${ENVIRONMENT}-*\"}]}"
echo "Roles ready: $TASK, $EXEC"
