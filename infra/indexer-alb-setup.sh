#!/usr/bin/env bash
# Indexer ALB Setup - Creates ALB, target groups, and listeners for the indexer service.
# Resources are created in us-east-1 under the kairos AWS profile.
#
# This script documents the resources created on 2026-04-02.
# It is idempotent — it checks for existing resources before creating.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ ! -f "$SCRIPT_DIR/.env" ]; then
  echo "ERROR: $SCRIPT_DIR/.env not found. Copy .env.example to .env and fill in values." >&2
  exit 1
fi
source "$SCRIPT_DIR/.env"

PROFILE="kairos"
REGION="us-east-1"

ALB_NAME="kairos-indexer-alb"
ALB_SG_NAME="kairos-indexer-alb-sg"
DEV_TG_NAME="kairos-indexer-dev-tg"
PROD_TG_NAME="kairos-indexer-prod-tg"
DEV_PORT=3001
PROD_PORT=3002

echo "=== Indexer ALB Setup ==="

# --- Security Group ---
ALB_SG_ID=$(aws ec2 describe-security-groups \
  --filters "Name=group-name,Values=$ALB_SG_NAME" "Name=vpc-id,Values=$VPC_ID" \
  --query 'SecurityGroups[0].GroupId' --output text \
  --region "$REGION" --profile "$PROFILE" 2>/dev/null || echo "None")

if [ "$ALB_SG_ID" = "None" ] || [ -z "$ALB_SG_ID" ]; then
  echo "Creating ALB security group..."
  ALB_SG_ID=$(aws ec2 create-security-group \
    --group-name "$ALB_SG_NAME" \
    --description "Security group for kairos indexer ALB" \
    --vpc-id "$VPC_ID" \
    --query 'GroupId' --output text \
    --region "$REGION" --profile "$PROFILE")

  aws ec2 authorize-security-group-ingress \
    --group-id "$ALB_SG_ID" --protocol tcp --port 443 --cidr 0.0.0.0/0 \
    --region "$REGION" --profile "$PROFILE" > /dev/null

  aws ec2 authorize-security-group-ingress \
    --group-id "$ALB_SG_ID" --protocol tcp --port 80 --cidr 0.0.0.0/0 \
    --region "$REGION" --profile "$PROFILE" > /dev/null

  echo "  Created SG: $ALB_SG_ID"
else
  echo "  SG already exists: $ALB_SG_ID"
fi

# --- Allow ALB -> EC2 on dev/prod ports ---
for PORT in $DEV_PORT $PROD_PORT; do
  aws ec2 authorize-security-group-ingress \
    --group-id "$EC2_SG_ID" --protocol tcp --port "$PORT" \
    --source-group "$ALB_SG_ID" \
    --region "$REGION" --profile "$PROFILE" 2>/dev/null || true
done
echo "  EC2 SG allows ALB on ports $DEV_PORT, $PROD_PORT"

# --- ALB ---
ALB_ARN=$(aws elbv2 describe-load-balancers --names "$ALB_NAME" \
  --query 'LoadBalancers[0].LoadBalancerArn' --output text \
  --region "$REGION" --profile "$PROFILE" 2>/dev/null || echo "None")

if [ "$ALB_ARN" = "None" ] || [ -z "$ALB_ARN" ]; then
  echo "Creating ALB..."
  ALB_ARN=$(aws elbv2 create-load-balancer \
    --name "$ALB_NAME" \
    --subnets "$SUBNET_1" "$SUBNET_2" \
    --security-groups "$ALB_SG_ID" \
    --scheme internet-facing --type application \
    --query 'LoadBalancers[0].LoadBalancerArn' --output text \
    --region "$REGION" --profile "$PROFILE")

  echo "  Waiting for ALB to become active..."
  aws elbv2 wait load-balancer-available --load-balancer-arns "$ALB_ARN" \
    --region "$REGION" --profile "$PROFILE"
  echo "  Created ALB: $ALB_ARN"
else
  echo "  ALB already exists: $ALB_ARN"
fi

ALB_DNS=$(aws elbv2 describe-load-balancers --load-balancer-arns "$ALB_ARN" \
  --query 'LoadBalancers[0].DNSName' --output text \
  --region "$REGION" --profile "$PROFILE")
echo "  ALB DNS: $ALB_DNS"

# --- Target Groups ---
create_target_group() {
  local NAME=$1 PORT=$2
  local TG_ARN
  TG_ARN=$(aws elbv2 describe-target-groups --names "$NAME" \
    --query 'TargetGroups[0].TargetGroupArn' --output text \
    --region "$REGION" --profile "$PROFILE" 2>/dev/null || echo "None")

  if [ "$TG_ARN" = "None" ] || [ -z "$TG_ARN" ]; then
    TG_ARN=$(aws elbv2 create-target-group \
      --name "$NAME" --protocol HTTP --port "$PORT" \
      --vpc-id "$VPC_ID" --target-type instance \
      --health-check-path / --health-check-protocol HTTP \
      --health-check-interval-seconds 30 \
      --healthy-threshold-count 2 --unhealthy-threshold-count 3 \
      --query 'TargetGroups[0].TargetGroupArn' --output text \
      --region "$REGION" --profile "$PROFILE")

    aws elbv2 register-targets \
      --target-group-arn "$TG_ARN" --targets "Id=$EC2_INSTANCE_ID" \
      --region "$REGION" --profile "$PROFILE"

    echo "  Created TG $NAME ($PORT): $TG_ARN"
  else
    echo "  TG already exists $NAME: $TG_ARN"
  fi
  echo "$TG_ARN"
}

DEV_TG_ARN=$(create_target_group "$DEV_TG_NAME" "$DEV_PORT" | tail -1)
PROD_TG_ARN=$(create_target_group "$PROD_TG_NAME" "$PROD_PORT" | tail -1)

# --- HTTPS Listener ---
HTTPS_LISTENER_ARN=$(aws elbv2 describe-listeners --load-balancer-arn "$ALB_ARN" \
  --query "Listeners[?Port==\`443\`].ListenerArn | [0]" --output text \
  --region "$REGION" --profile "$PROFILE" 2>/dev/null || echo "None")

if [ "$HTTPS_LISTENER_ARN" = "None" ] || [ -z "$HTTPS_LISTENER_ARN" ]; then
  echo "Creating HTTPS listener..."
  HTTPS_LISTENER_ARN=$(aws elbv2 create-listener \
    --load-balancer-arn "$ALB_ARN" \
    --protocol HTTPS --port 443 \
    --certificates "CertificateArn=$CERT_ARN" \
    --default-actions 'Type=fixed-response,FixedResponseConfig={StatusCode=404,ContentType=text/plain,MessageBody=Not Found}' \
    --ssl-policy ELBSecurityPolicy-TLS13-1-2-2021-06 \
    --query 'Listeners[0].ListenerArn' --output text \
    --region "$REGION" --profile "$PROFILE")

  # Host-based routing rules
  aws elbv2 create-rule \
    --listener-arn "$HTTPS_LISTENER_ARN" --priority 10 \
    --conditions "Field=host-header,Values=idxdev.kairosswap.com" \
    --actions "Type=forward,TargetGroupArn=$DEV_TG_ARN" \
    --region "$REGION" --profile "$PROFILE" > /dev/null

  aws elbv2 create-rule \
    --listener-arn "$HTTPS_LISTENER_ARN" --priority 20 \
    --conditions "Field=host-header,Values=idx.kairosswap.com" \
    --actions "Type=forward,TargetGroupArn=$PROD_TG_ARN" \
    --region "$REGION" --profile "$PROFILE" > /dev/null

  echo "  Created HTTPS listener with host-based routing"
else
  echo "  HTTPS listener already exists: $HTTPS_LISTENER_ARN"
fi

# --- HTTP Redirect Listener ---
HTTP_LISTENER_ARN=$(aws elbv2 describe-listeners --load-balancer-arn "$ALB_ARN" \
  --query "Listeners[?Port==\`80\`].ListenerArn | [0]" --output text \
  --region "$REGION" --profile "$PROFILE" 2>/dev/null || echo "None")

if [ "$HTTP_LISTENER_ARN" = "None" ] || [ -z "$HTTP_LISTENER_ARN" ]; then
  echo "Creating HTTP redirect listener..."
  aws elbv2 create-listener \
    --load-balancer-arn "$ALB_ARN" \
    --protocol HTTP --port 80 \
    --default-actions 'Type=redirect,RedirectConfig={Protocol=HTTPS,Port=443,StatusCode=HTTP_301}' \
    --region "$REGION" --profile "$PROFILE" > /dev/null
  echo "  Created HTTP->HTTPS redirect listener"
else
  echo "  HTTP listener already exists"
fi

echo ""
echo "=== Done ==="
echo "ALB DNS: $ALB_DNS"
echo "Update DNS records for idxdev.kairosswap.com and idx.kairosswap.com to point to the ALB."
