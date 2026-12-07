#!/bin/bash
# Builds the market maker's image from the current commit, pushes it, and points the Fargate service at it
# (creating the service on the first run). Usage: ./deploy.sh [env=prod]
# CI runs it on every merge to main that touches the bot (.github/workflows/orderbook-maker-deploy.yml),
# with OIDC credentials instead of the kairos profile; the first run, which creates the service, is local.
# Needs steps 01-04 done once. Runs one task at a time: a deploy stops the old task before starting the
# new one (two makers on one key would race each other's nonces and quotes), and the new one finds the
# quotes the old one left resting. A new task that cannot start (a secret key the task definition names but
# the secret lacks, a crash on boot) trips ECS's circuit breaker, which puts the old task definition back,
# and the deploy fails.
#   Stop the bot:   aws ecs update-service --cluster kairos-orderbook-maker --service kairos-orderbook-maker-prod \
#                     --desired-count 0 --profile kairos --region us-east-1
#   (or set halt to TRUE in the sheet, which also cancels its quotes)
set -euo pipefail
ENVIRONMENT=${1:-prod}
[[ "$ENVIRONMENT" =~ ^(prod|dev)$ ]] || { echo "env must be prod or dev"; exit 1; }
PROFILE=kairos; REGION=us-east-1
REPO=kairos-orderbook-maker; CLUSTER=kairos-orderbook-maker; SG_NAME=kairos-orderbook-maker
SERVICE="kairos-orderbook-maker-${ENVIRONMENT}"
DEPLOYMENT="maximumPercent=100,minimumHealthyPercent=0,deploymentCircuitBreaker={enable=true,rollback=true}"
if [ -n "${GITHUB_ACTIONS:-}" ]; then aws() { command aws "$@" --region "$REGION"; }
else aws() { command aws "$@" --profile "$PROFILE" --region "$REGION"; }; fi

ROOT=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
[ -z "$(git -C "$ROOT" status --porcelain)" ] || { echo "Commit or stash your changes first: the image is tagged by commit"; exit 1; }
SHA=$(git -C "$ROOT" rev-parse --short=12 HEAD)
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
REGISTRY="${ACCOUNT}.dkr.ecr.${REGION}.amazonaws.com"
TAG="maker-${SHA}"

if aws ecr describe-images --repository-name "$REPO" --image-ids imageTag="$TAG" >/dev/null 2>&1; then
  echo "Image $TAG already pushed"
else
  aws ecr get-login-password | docker login --username AWS --password-stdin "$REGISTRY"
  docker build --platform linux/amd64 -f "$ROOT/packages/orderbook-maker/Dockerfile" -t "$REGISTRY/$REPO:$TAG" "$ROOT"
  docker push "$REGISTRY/$REPO:$TAG"
fi
DIGEST=$(aws ecr describe-images --repository-name "$REPO" --image-ids imageTag="$TAG" --query 'imageDetails[0].imageDigest' --output text)
IMAGE="$REGISTRY/$REPO@$DIGEST"
echo "Image $IMAGE"

TASKDEF=$(ENV="$ENVIRONMENT" ACCOUNT="$ACCOUNT" REGION="$REGION" IMAGE="$IMAGE" SHA="$SHA" python3 -c '
import os, string, sys
print(string.Template(open(sys.argv[1]).read()).substitute(os.environ))
' "$ROOT/packages/orderbook-maker/taskdef.template.json")
TASKDEF_ARN=$(aws ecs register-task-definition --cli-input-json "$TASKDEF" --query taskDefinition.taskDefinitionArn --output text)
echo "Task definition $TASKDEF_ARN"

if [ "$(aws ecs describe-services --cluster "$CLUSTER" --services "$SERVICE" --query "length(services[?status=='ACTIVE'])")" = "1" ]; then
  aws ecs update-service --cluster "$CLUSTER" --service "$SERVICE" --task-definition "$TASKDEF_ARN" \
    --deployment-configuration "$DEPLOYMENT" --no-cli-pager >/dev/null
  echo "Updated $SERVICE"
elif [ -n "${GITHUB_ACTIONS:-}" ]; then
  echo "No $SERVICE service yet: create it with a local ./deploy.sh $ENVIRONMENT first"; exit 1
else
  SUBNETS=$(aws ecs describe-services --cluster kairos-indexer --services kairos-indexer-prod \
    --query 'services[0].networkConfiguration.awsvpcConfiguration.subnets' --output text | tr '\t' ',')
  VPC=$(aws ec2 describe-subnets --subnet-ids "${SUBNETS%%,*}" --query 'Subnets[0].VpcId' --output text)
  SG=$(aws ec2 describe-security-groups --filters Name=group-name,Values="$SG_NAME" Name=vpc-id,Values="$VPC" \
    --query 'SecurityGroups[0].GroupId' --output text)
  [[ "$SG" == sg-* ]] || { echo "No $SG_NAME security group: run ./04-infra.sh"; exit 1; }
  aws ecs create-service --cluster "$CLUSTER" --service-name "$SERVICE" --task-definition "$TASKDEF_ARN" \
    --desired-count 1 --launch-type FARGATE \
    --deployment-configuration "$DEPLOYMENT" \
    --network-configuration "awsvpcConfiguration={subnets=[${SUBNETS}],securityGroups=[${SG}],assignPublicIp=ENABLED}" \
    --no-cli-pager >/dev/null
  echo "Created $SERVICE"
fi
echo "Waiting for it to settle..."
aws ecs wait services-stable --cluster "$CLUSTER" --services "$SERVICE"
RUNNING=$(aws ecs describe-services --cluster "$CLUSTER" --services "$SERVICE" --query 'services[0].taskDefinition' --output text)
[ "$RUNNING" = "$TASKDEF_ARN" ] || { echo "$TASKDEF_ARN did not start: rolled back to $RUNNING (see the service's events)"; exit 1; }
echo "Running $TAG. Logs: aws logs tail /ecs/kairos-orderbook-maker --follow --profile $PROFILE --region $REGION"
