#!/usr/bin/env bash
# GitHub Actions OIDC Setup
# Creates an IAM OIDC provider and role so GitHub Actions can deploy
# without storing any AWS credentials as secrets.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ ! -f "$SCRIPT_DIR/.env" ]; then
  echo "ERROR: $SCRIPT_DIR/.env not found. Copy .env.example to .env and fill in values." >&2
  exit 1
fi
source "$SCRIPT_DIR/.env"

PROFILE="kairos"
REGION="us-east-1"
GITHUB_ORG="kairosswap"
GITHUB_REPO="protocol"
ROLE_NAME="github-actions-indexer-deploy"
OIDC_URL="https://token.actions.githubusercontent.com"
OIDC_THUMBPRINT="ffffffffffffffffffffffffffffffffffffffff"

echo "=== GitHub Actions OIDC Setup ==="

# --- OIDC Provider ---
OIDC_ARN=$(aws iam list-open-id-connect-providers \
  --query "OpenIDConnectProviderList[?ends_with(Arn, 'token.actions.githubusercontent.com')].Arn | [0]" \
  --output text --profile "$PROFILE" 2>/dev/null || echo "None")

if [ "$OIDC_ARN" = "None" ] || [ -z "$OIDC_ARN" ]; then
  echo "Creating OIDC provider for GitHub Actions..."
  OIDC_ARN=$(aws iam create-open-id-connect-provider \
    --url "$OIDC_URL" \
    --client-id-list "sts.amazonaws.com" \
    --thumbprint-list "$OIDC_THUMBPRINT" \
    --query 'OpenIDConnectProviderArn' --output text \
    --profile "$PROFILE")
  echo "  Created: $OIDC_ARN"
else
  echo "  OIDC provider already exists: $OIDC_ARN"
fi

# --- IAM Role ---
# Trust policy: only allow GitHub Actions from our repo on dev/main branches.
# Defined once here and applied on BOTH paths below — creating the role, or
# converging an already-existing one — so a re-run corrects a role that was
# created earlier with a broader (e.g. refs/heads/*) trust policy instead of
# silently leaving the old policy in place.
# This role is trusted by the dev and main BRANCH subjects only and can deploy to the standby
# indexer stack. It must never carry the `indexer-live` environment subject or routing rights:
# promotion uses a separate role (github-actions-indexer-promote, created and converged by
# packages/indexer/deploy/bluegreen-setup.sh) trusted solely by that environment, which GitHub
# restricts to main.
TRUST_POLICY=$(cat <<EOF
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": {
        "Federated": "$OIDC_ARN"
      },
      "Action": "sts:AssumeRoleWithWebIdentity",
      "Condition": {
        "StringEquals": {
          "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
          "token.actions.githubusercontent.com:sub": [
            "repo:${GITHUB_ORG}/${GITHUB_REPO}:ref:refs/heads/dev",
            "repo:${GITHUB_ORG}/${GITHUB_REPO}:ref:refs/heads/main"
          ]
        }
      }
    }
  ]
}
EOF
)

EXISTING_ROLE=$(aws iam get-role --role-name "$ROLE_NAME" \
  --query 'Role.Arn' --output text \
  --profile "$PROFILE" 2>/dev/null || echo "None")

if [ "$EXISTING_ROLE" = "None" ]; then
  echo "Creating IAM role..."

  ROLE_ARN=$(aws iam create-role \
    --role-name "$ROLE_NAME" \
    --assume-role-policy-document "$TRUST_POLICY" \
    --tags Key=Project,Value=kairos Key=Component,Value=indexer-deploy \
    --query 'Role.Arn' --output text \
    --profile "$PROFILE")

  # Inline policy: ECR push + ECS deploy (least privilege)
  aws iam put-role-policy \
    --role-name "$ROLE_NAME" \
    --policy-name "indexer-deploy" \
    --policy-document "{
      \"Version\": \"2012-10-17\",
      \"Statement\": [
        {
          \"Sid\": \"ECRAuth\",
          \"Effect\": \"Allow\",
          \"Action\": \"ecr:GetAuthorizationToken\",
          \"Resource\": \"*\"
        },
        {
          \"Sid\": \"ECRPush\",
          \"Effect\": \"Allow\",
          \"Action\": [
            \"ecr:BatchCheckLayerAvailability\",
            \"ecr:GetDownloadUrlForLayer\",
            \"ecr:BatchGetImage\",
            \"ecr:PutImage\",
            \"ecr:InitiateLayerUpload\",
            \"ecr:UploadLayerPart\",
            \"ecr:CompleteLayerUpload\",
            \"ecr:DescribeImages\",
            \"ecr:DescribeRepositories\"
          ],
          \"Resource\": \"arn:aws:ecr:${REGION}:${ACCOUNT_ID}:repository/kairos-indexer\"
        },
        {
          \"Sid\": \"ECSDeploy\",
          \"Effect\": \"Allow\",
          \"Action\": [
            \"ecs:UpdateService\",
            \"ecs:DescribeServices\",
            \"ecs:DescribeTaskDefinition\",
            \"ecs:RegisterTaskDefinition\",
            \"ecs:ListTasks\",
            \"ecs:DescribeTasks\"
          ],
          \"Resource\": \"*\"
        },
        {
          \"Sid\": \"PassRole\",
          \"Effect\": \"Allow\",
          \"Action\": \"iam:PassRole\",
          \"Resource\": \"arn:aws:iam::${ACCOUNT_ID}:role/kairos-ecs-task-*\"
        }
      ]
    }" \
    --profile "$PROFILE"

  echo "  Created: $ROLE_ARN"
else
  ROLE_ARN="$EXISTING_ROLE"
  echo "  Role already exists: $ROLE_ARN"
  # Converge the existing role onto the restricted trust policy. This is the
  # operative fix for a role first created with a broader policy (e.g.
  # refs/heads/*): without it, a re-run would leave the old trust policy in
  # place. update-assume-role-policy replaces the document wholesale and is
  # idempotent, so re-running when already correct is a harmless no-op.
  # (The inline permissions policy is intentionally left untouched here — this
  # change scopes to the trust policy that the security fix concerns.)
  echo "  Updating trust policy to the restricted dev/main policy..."
  aws iam update-assume-role-policy \
    --role-name "$ROLE_NAME" \
    --policy-document "$TRUST_POLICY" \
    --profile "$PROFILE"
  echo "  Trust policy updated."
fi

echo ""
echo "=== Done ==="
echo "OIDC Provider: $OIDC_ARN"
echo "IAM Role ARN:  $ROLE_ARN"
echo ""
echo "Use this role ARN in GitHub Actions workflows:"
echo "  - name: Configure AWS credentials"
echo "    uses: aws-actions/configure-aws-credentials@v4"
echo "    with:"
echo "      role-to-assume: $ROLE_ARN"
echo "      aws-region: $REGION"
