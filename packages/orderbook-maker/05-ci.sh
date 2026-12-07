#!/bin/bash
# Step 5: lets CI redeploy the market maker on merges to main. Usage: ./05-ci.sh prod
# Creates the GitHub environment orderbook-maker (deployments from main only), an OIDC role trusted by
# that environment alone, scoped to pushing this image and updating this service, and stores the role's
# ARN as the repo variable ORDERBOOK_MAKER_DEPLOY_ROLE_ARN, which the workflow reads (it skips until set).
set -euo pipefail
ENVIRONMENT=${1:?usage: 05-ci.sh <env>}
PROFILE=kairos; REGION=us-east-1
GH_REPO=kairosswap/protocol; GH_ENV=orderbook-maker
ROLE=github-actions-orderbook-maker-deploy
ACCOUNT=$(aws sts get-caller-identity --profile "$PROFILE" --query Account --output text)

gh api -X PUT "repos/${GH_REPO}/environments/${GH_ENV}" \
  -F "deployment_branch_policy[protected_branches]=false" -F "deployment_branch_policy[custom_branch_policies]=true" >/dev/null
gh api "repos/${GH_REPO}/environments/${GH_ENV}/deployment-branch-policies" --jq '.branch_policies[].name' | grep -qx main ||
  gh api -X POST "repos/${GH_REPO}/environments/${GH_ENV}/deployment-branch-policies" -f name=main -f type=branch >/dev/null
echo "GitHub environment ${GH_ENV}: main only"

TRUST=$(cat <<JSON
{"Version":"2012-10-17","Statement":[{"Effect":"Allow",
 "Principal":{"Federated":"arn:aws:iam::${ACCOUNT}:oidc-provider/token.actions.githubusercontent.com"},
 "Action":"sts:AssumeRoleWithWebIdentity",
 "Condition":{"StringEquals":{"token.actions.githubusercontent.com:aud":"sts.amazonaws.com",
   "token.actions.githubusercontent.com:sub":"repo:${GH_REPO}:environment:${GH_ENV}"}}}]}
JSON
)
if aws iam get-role --role-name "$ROLE" --profile "$PROFILE" >/dev/null 2>&1; then
  aws iam update-assume-role-policy --role-name "$ROLE" --policy-document "$TRUST" --profile "$PROFILE"
else
  aws iam create-role --role-name "$ROLE" --assume-role-policy-document "$TRUST" --profile "$PROFILE" \
    --description "CI: redeploys the order book market maker on merges to main" --no-cli-pager >/dev/null
fi
SERVICE_ARN="arn:aws:ecs:${REGION}:${ACCOUNT}:service/kairos-orderbook-maker/kairos-orderbook-maker-${ENVIRONMENT}"
POLICY=$(cat <<JSON
{"Version":"2012-10-17","Statement":[
 {"Effect":"Allow","Action":"ecr:GetAuthorizationToken","Resource":"*"},
 {"Effect":"Allow","Action":["ecr:BatchCheckLayerAvailability","ecr:InitiateLayerUpload","ecr:UploadLayerPart",
   "ecr:CompleteLayerUpload","ecr:PutImage","ecr:BatchGetImage","ecr:DescribeImages"],
  "Resource":"arn:aws:ecr:${REGION}:${ACCOUNT}:repository/kairos-orderbook-maker"},
 {"Effect":"Allow","Action":["ecs:RegisterTaskDefinition","ecs:DescribeTaskDefinition"],"Resource":"*"},
 {"Effect":"Allow","Action":["ecs:DescribeServices","ecs:UpdateService"],"Resource":"${SERVICE_ARN}"},
 {"Effect":"Allow","Action":"iam:PassRole","Resource":[
   "arn:aws:iam::${ACCOUNT}:role/kairos-orderbook-maker-${ENVIRONMENT}-task",
   "arn:aws:iam::${ACCOUNT}:role/kairos-orderbook-maker-${ENVIRONMENT}-execution"],
  "Condition":{"StringEquals":{"iam:PassedToService":"ecs-tasks.amazonaws.com"}}}]}
JSON
)
aws iam put-role-policy --role-name "$ROLE" --policy-name orderbook-maker-deploy --policy-document "$POLICY" --profile "$PROFILE"
gh variable set ORDERBOOK_MAKER_DEPLOY_ROLE_ARN --repo "$GH_REPO" --body "arn:aws:iam::${ACCOUNT}:role/${ROLE}"
echo "CI role $ROLE ready; merges to main now redeploy the maker"
