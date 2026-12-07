#!/bin/bash
# Step 4: the image repository, log group, cluster and security group. Usage: ./04-infra.sh
# The service itself is created by deploy.sh. The security group allows no inbound traffic; the task
# only calls out (the Base RPC, KMS, Google Sheets).
set -euo pipefail
PROFILE=kairos; REGION=us-east-1
REPO=kairos-orderbook-maker; LOGS=/ecs/kairos-orderbook-maker; CLUSTER=kairos-orderbook-maker; SG_NAME=kairos-orderbook-maker
aws() { command aws "$@" --profile "$PROFILE" --region "$REGION"; }

aws ecr describe-repositories --repository-names "$REPO" >/dev/null 2>&1 ||
  aws ecr create-repository --repository-name "$REPO" --image-tag-mutability IMMUTABLE \
    --image-scanning-configuration scanOnPush=true --query repository.repositoryUri --output text
aws logs describe-log-groups --log-group-name-prefix "$LOGS" --query "logGroups[?logGroupName=='$LOGS']" --output text | grep -q . ||
  aws logs create-log-group --log-group-name "$LOGS"
aws logs put-retention-policy --log-group-name "$LOGS" --retention-in-days 90
aws ecs describe-clusters --clusters "$CLUSTER" --query "clusters[?status=='ACTIVE']" --output text | grep -q . ||
  aws ecs create-cluster --cluster-name "$CLUSTER" --query cluster.clusterArn --output text

# The task runs in the indexer's subnets (public IP, outbound only), read from its service.
SUBNET=$(aws ecs describe-services --cluster kairos-indexer --services kairos-indexer-prod \
  --query 'services[0].networkConfiguration.awsvpcConfiguration.subnets[0]' --output text)
VPC=$(aws ec2 describe-subnets --subnet-ids "$SUBNET" --query 'Subnets[0].VpcId' --output text)
if [ "$(aws ec2 describe-security-groups --filters Name=group-name,Values="$SG_NAME" Name=vpc-id,Values="$VPC" --query 'length(SecurityGroups)')" = "0" ]; then
  aws ec2 create-security-group --group-name "$SG_NAME" --vpc-id "$VPC" \
    --description "Order book market maker: outbound only" --query GroupId --output text
fi
echo "Infra ready: ECR $REPO, logs $LOGS, cluster $CLUSTER, security group $SG_NAME"
