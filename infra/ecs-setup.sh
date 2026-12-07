#!/usr/bin/env bash
# ECS Fargate Setup for Ponder Indexer
# Creates ECS cluster, task execution role, task definitions, services,
# and new IP-based target groups for Fargate.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ ! -f "$SCRIPT_DIR/.env" ]; then
  echo "ERROR: $SCRIPT_DIR/.env not found. Copy .env.example to .env and fill in values." >&2
  exit 1
fi
source "$SCRIPT_DIR/.env"

PROFILE="kairos"
REGION="us-east-1"
CLUSTER_NAME="kairos-indexer"
TASK_EXEC_ROLE="kairos-ecs-task-execution"
TASK_ROLE="kairos-ecs-task-role"
ECR_REPO="${ACCOUNT_ID}.dkr.ecr.${REGION}.amazonaws.com/kairos-indexer"
ECS_SG_NAME="kairos-ecs-indexer-sg"
CONTAINER_PORT=42069

echo "=== ECS Fargate Setup ==="

# ============================================================
# 1. Security Group for ECS tasks
# ============================================================
ECS_SG_ID=$(aws ec2 describe-security-groups \
  --filters "Name=group-name,Values=$ECS_SG_NAME" "Name=vpc-id,Values=$VPC_ID" \
  --query 'SecurityGroups[0].GroupId' --output text \
  --region "$REGION" --profile "$PROFILE" 2>/dev/null || echo "None")

if [ "$ECS_SG_ID" = "None" ] || [ -z "$ECS_SG_ID" ]; then
  echo "Creating ECS security group..."
  ECS_SG_ID=$(aws ec2 create-security-group \
    --group-name "$ECS_SG_NAME" \
    --description "Security group for kairos indexer ECS tasks" \
    --vpc-id "$VPC_ID" \
    --query 'GroupId' --output text \
    --region "$REGION" --profile "$PROFILE")

  # Allow ALB to reach ECS tasks on container port
  ALB_SG_ID=$(aws ec2 describe-security-groups \
    --filters "Name=group-name,Values=kairos-indexer-alb-sg" "Name=vpc-id,Values=$VPC_ID" \
    --query 'SecurityGroups[0].GroupId' --output text \
    --region "$REGION" --profile "$PROFILE")

  aws ec2 authorize-security-group-ingress \
    --group-id "$ECS_SG_ID" --protocol tcp --port "$CONTAINER_PORT" \
    --source-group "$ALB_SG_ID" \
    --region "$REGION" --profile "$PROFILE" > /dev/null

  echo "  Created SG: $ECS_SG_ID (allows ALB on port $CONTAINER_PORT)"
else
  echo "  SG already exists: $ECS_SG_ID"
fi

# Allow ECS tasks to reach RDS
RDS_SG_ID=$(aws ec2 describe-security-groups \
  --filters "Name=group-name,Values=kairos-indexer-pg-sg" "Name=vpc-id,Values=$VPC_ID" \
  --query 'SecurityGroups[0].GroupId' --output text \
  --region "$REGION" --profile "$PROFILE")

aws ec2 authorize-security-group-ingress \
  --group-id "$RDS_SG_ID" --protocol tcp --port 5432 \
  --source-group "$ECS_SG_ID" \
  --region "$REGION" --profile "$PROFILE" 2>/dev/null || true
echo "  RDS SG allows ECS tasks on port 5432"

# ============================================================
# 2. ECS Cluster
# ============================================================
EXISTING_CLUSTER=$(aws ecs describe-clusters --clusters "$CLUSTER_NAME" \
  --query 'clusters[?status==`ACTIVE`].clusterName | [0]' --output text \
  --region "$REGION" --profile "$PROFILE" 2>/dev/null || echo "None")

if [ "$EXISTING_CLUSTER" = "None" ] || [ -z "$EXISTING_CLUSTER" ]; then
  echo "Creating ECS cluster..."
  aws ecs create-cluster \
    --cluster-name "$CLUSTER_NAME" \
    --capacity-providers FARGATE \
    --default-capacity-provider-strategy capacityProvider=FARGATE,weight=1 \
    --configuration "executeCommandConfiguration={logging=DEFAULT}" \
    --tags key=Project,value=kairos key=Component,value=indexer \
    --region "$REGION" --profile "$PROFILE" > /dev/null
  echo "  Created cluster: $CLUSTER_NAME"
else
  echo "  Cluster already exists: $CLUSTER_NAME"
fi

# ============================================================
# 3. Task Execution Role (lets ECS pull images + write logs)
# ============================================================
EXEC_ROLE_ARN=$(aws iam get-role --role-name "$TASK_EXEC_ROLE" \
  --query 'Role.Arn' --output text \
  --profile "$PROFILE" 2>/dev/null || echo "None")

if [ "$EXEC_ROLE_ARN" = "None" ]; then
  echo "Creating task execution role..."
  EXEC_ROLE_ARN=$(aws iam create-role \
    --role-name "$TASK_EXEC_ROLE" \
    --assume-role-policy-document '{
      "Version": "2012-10-17",
      "Statement": [{
        "Effect": "Allow",
        "Principal": {"Service": "ecs-tasks.amazonaws.com"},
        "Action": "sts:AssumeRole"
      }]
    }' \
    --query 'Role.Arn' --output text \
    --profile "$PROFILE")

  aws iam attach-role-policy \
    --role-name "$TASK_EXEC_ROLE" \
    --policy-arn "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy" \
    --profile "$PROFILE"

  echo "  Created: $EXEC_ROLE_ARN"
else
  echo "  Execution role already exists: $EXEC_ROLE_ARN"
fi

# ============================================================
# 4. Task Role (lets Ponder container access Secrets Manager)
# ============================================================
TASK_ROLE_ARN=$(aws iam get-role --role-name "$TASK_ROLE" \
  --query 'Role.Arn' --output text \
  --profile "$PROFILE" 2>/dev/null || echo "None")

if [ "$TASK_ROLE_ARN" = "None" ]; then
  echo "Creating task role..."
  TASK_ROLE_ARN=$(aws iam create-role \
    --role-name "$TASK_ROLE" \
    --assume-role-policy-document '{
      "Version": "2012-10-17",
      "Statement": [{
        "Effect": "Allow",
        "Principal": {"Service": "ecs-tasks.amazonaws.com"},
        "Action": "sts:AssumeRole"
      }]
    }' \
    --query 'Role.Arn' --output text \
    --profile "$PROFILE")

  # Allow reading secrets for indexer config
  aws iam put-role-policy \
    --role-name "$TASK_ROLE" \
    --policy-name "indexer-secrets" \
    --policy-document "{
      \"Version\": \"2012-10-17\",
      \"Statement\": [{
        \"Effect\": \"Allow\",
        \"Action\": [
          \"secretsmanager:GetSecretValue\"
        ],
        \"Resource\": \"arn:aws:secretsmanager:${REGION}:${ACCOUNT_ID}:secret:kairos/indexer/*\"
      }]
    }" \
    --profile "$PROFILE"

  echo "  Created: $TASK_ROLE_ARN"
else
  echo "  Task role already exists: $TASK_ROLE_ARN"
fi

# ============================================================
# 5. CloudWatch Log Group
# ============================================================
aws logs create-log-group \
  --log-group-name "/ecs/kairos-indexer" \
  --region "$REGION" --profile "$PROFILE" 2>/dev/null || true

aws logs put-retention-policy \
  --log-group-name "/ecs/kairos-indexer" \
  --retention-in-days 14 \
  --region "$REGION" --profile "$PROFILE"
echo "  Log group: /ecs/kairos-indexer (14-day retention)"

# ============================================================
# 6. New IP-based Target Groups (Fargate requires ip type)
# ============================================================
create_ip_target_group() {
  local NAME=$1
  local TG_ARN
  TG_ARN=$(aws elbv2 describe-target-groups --names "$NAME" \
    --query 'TargetGroups[0].TargetGroupArn' --output text \
    --region "$REGION" --profile "$PROFILE" 2>/dev/null || echo "None")

  if [ "$TG_ARN" = "None" ] || [ -z "$TG_ARN" ]; then
    TG_ARN=$(aws elbv2 create-target-group \
      --name "$NAME" --protocol HTTP --port "$CONTAINER_PORT" \
      --vpc-id "$VPC_ID" --target-type ip \
      --health-check-path /ready \
      --health-check-protocol HTTP \
      --health-check-interval-seconds 30 \
      --healthy-threshold-count 2 \
      --unhealthy-threshold-count 3 \
      --query 'TargetGroups[0].TargetGroupArn' --output text \
      --region "$REGION" --profile "$PROFILE")
    echo "  Created TG $NAME: $TG_ARN"
  else
    echo "  TG already exists $NAME: $TG_ARN"
  fi
  echo "$TG_ARN"
}

echo "Creating IP-based target groups for Fargate..."
DEV_TG_ARN=$(create_ip_target_group "kairos-idx-dev-fargate" | tail -1)
PROD_TG_ARN=$(create_ip_target_group "kairos-idx-prod-fargate" | tail -1)

# ============================================================
# 7. Register Task Definitions (placeholder image — will be
#    updated by GitHub Actions on first real deploy)
# ============================================================
register_task_def() {
  local ENV=$1
  local DB_NAME="kairos_indexer_${ENV}"
  local FAMILY="kairos-indexer-${ENV}"

  aws ecs register-task-definition \
    --family "$FAMILY" \
    --network-mode awsvpc \
    --requires-compatibilities FARGATE \
    --cpu 512 \
    --memory 1024 \
    --execution-role-arn "$EXEC_ROLE_ARN" \
    --task-role-arn "$TASK_ROLE_ARN" \
    --container-definitions "[
      {
        \"name\": \"ponder\",
        \"image\": \"${ECR_REPO}:latest\",
        \"essential\": true,
        \"portMappings\": [{\"containerPort\": ${CONTAINER_PORT}, \"protocol\": \"tcp\"}],
        \"environment\": [
          {\"name\": \"DATABASE_SCHEMA\", \"value\": \"public\"},
          {\"name\": \"PONDER_TELEMETRY_DISABLED\", \"value\": \"true\"}
        ],
        \"secrets\": [
          {\"name\": \"DATABASE_URL\", \"valueFrom\": \"arn:aws:secretsmanager:${REGION}:${ACCOUNT_ID}:secret:kairos/indexer/${ENV}:DATABASE_URL::\"},
          {\"name\": \"PONDER_RPC_URL_BASE\", \"valueFrom\": \"arn:aws:secretsmanager:${REGION}:${ACCOUNT_ID}:secret:kairos/indexer/${ENV}:PONDER_RPC_URL_BASE::\"},
          {\"name\": \"PONDER_RPC_URL_MAINNET\", \"valueFrom\": \"arn:aws:secretsmanager:${REGION}:${ACCOUNT_ID}:secret:kairos/indexer/${ENV}:PONDER_RPC_URL_MAINNET::\"},
          {\"name\": \"PONDER_RPC_URL_SEPOLIA\", \"valueFrom\": \"arn:aws:secretsmanager:${REGION}:${ACCOUNT_ID}:secret:kairos/indexer/${ENV}:PONDER_RPC_URL_SEPOLIA::\"}
        ],
        \"logConfiguration\": {
          \"logDriver\": \"awslogs\",
          \"options\": {
            \"awslogs-group\": \"/ecs/kairos-indexer\",
            \"awslogs-region\": \"${REGION}\",
            \"awslogs-stream-prefix\": \"${ENV}\"
          }
        },
        \"healthCheck\": {
          \"command\": [\"CMD-SHELL\", \"curl -f http://localhost:${CONTAINER_PORT}/health || exit 1\"],
          \"interval\": 30,
          \"timeout\": 5,
          \"retries\": 3,
          \"startPeriod\": 60
        }
      }
    ]" \
    --region "$REGION" --profile "$PROFILE" > /dev/null

  echo "  Registered task definition: $FAMILY"
}

echo "Registering task definitions..."
register_task_def "dev"
register_task_def "prod"

# ============================================================
# 8. Create ECS Services (won't start until image is pushed)
# ============================================================
create_service() {
  local ENV=$1
  local TG_ARN=$2
  local SERVICE_NAME="kairos-indexer-${ENV}"
  local FAMILY="kairos-indexer-${ENV}"

  EXISTING_SVC=$(aws ecs describe-services --cluster "$CLUSTER_NAME" --services "$SERVICE_NAME" \
    --query 'services[?status==`ACTIVE`].serviceName | [0]' --output text \
    --region "$REGION" --profile "$PROFILE" 2>/dev/null || echo "None")

  if [ "$EXISTING_SVC" = "None" ] || [ -z "$EXISTING_SVC" ]; then
    aws ecs create-service \
      --cluster "$CLUSTER_NAME" \
      --service-name "$SERVICE_NAME" \
      --task-definition "$FAMILY" \
      --desired-count 0 \
      --launch-type FARGATE \
      --network-configuration "awsvpcConfiguration={subnets=[$SUBNET_1,$SUBNET_2],securityGroups=[$ECS_SG_ID],assignPublicIp=ENABLED}" \
      --load-balancers "targetGroupArn=$TG_ARN,containerName=ponder,containerPort=$CONTAINER_PORT" \
      --deployment-configuration "maximumPercent=200,minimumHealthyPercent=100" \
      --tags key=Project,value=kairos key=Environment,value="$ENV" \
      --region "$REGION" --profile "$PROFILE" > /dev/null
    echo "  Created service: $SERVICE_NAME (desired count: 0 — will start on first deploy)"
  else
    echo "  Service already exists: $SERVICE_NAME"
  fi
}

echo "Creating ECS services..."
create_service "dev" "$DEV_TG_ARN"
create_service "prod" "$PROD_TG_ARN"

# ============================================================
# Summary
# ============================================================
echo ""
echo "=== Done ==="
echo "Cluster:        $CLUSTER_NAME"
echo "ECS SG:         $ECS_SG_ID"
echo "Dev TG:         $DEV_TG_ARN"
echo "Prod TG:        $PROD_TG_ARN"
echo "Exec Role:      $EXEC_ROLE_ARN"
echo "Task Role:      $TASK_ROLE_ARN"
echo ""
echo "Next steps:"
echo "  1. Create Secrets Manager secrets:"
echo "     aws secretsmanager create-secret --name kairos/indexer/dev --secret-string '{...}' --profile kairos"
echo "     aws secretsmanager create-secret --name kairos/indexer/prod --secret-string '{...}' --profile kairos"
echo ""
echo "  2. Update ALB listener rules to point at new Fargate target groups"
echo ""
echo "  3. Push a Docker image to ECR, then set desired-count=1 on the services"
