#!/bin/bash
# Step 2: the krystals signer key (owns KrystalsDistributor). Usage: ./02-kms-key.sh prod
# Same lockdown as the keeper key: only this environment's krystals role may Sign or CreateGrant.
set -euo pipefail
ENVIRONMENT=${1:?usage: 02-kms-key.sh <dev|prod>}
PROFILE=kairos; REGION=us-east-1
ALIAS="alias/kairos-krystals-${ENVIRONMENT}"
ACCOUNT=$(aws sts get-caller-identity --profile "$PROFILE" --query Account --output text)
if [ "$ENVIRONMENT" = "prod" ]; then ROLE=kairos-lambda-krystals-role; else ROLE="kairos-lambda-krystals-${ENVIRONMENT}-role"; fi
ROLE_ARN="arn:aws:iam::${ACCOUNT}:role/${ROLE}"
if aws kms describe-key --key-id "$ALIAS" --profile "$PROFILE" --region "$REGION" >/dev/null 2>&1; then
  echo "$ALIAS already exists"; exit 0
fi
POLICY=$(cat <<JSON
{
  "Version": "2012-10-17",
  "Id": "kairos-krystals-signer-lockdown",
  "Statement": [
    { "Sid": "Enable IAM User Permissions", "Effect": "Allow",
      "Principal": { "AWS": "arn:aws:iam::${ACCOUNT}:root" }, "Action": "kms:*", "Resource": "*" },
    { "Sid": "AllowKrystalsRoleToSign", "Effect": "Allow",
      "Principal": { "AWS": "${ROLE_ARN}" },
      "Action": ["kms:Sign", "kms:GetPublicKey", "kms:DescribeKey"], "Resource": "*" },
    { "Sid": "DenySignExceptKrystalsRole", "Effect": "Deny", "Principal": { "AWS": "*" },
      "Action": ["kms:Sign", "kms:CreateGrant"], "Resource": "*",
      "Condition": { "StringNotLike": { "aws:PrincipalArn": "${ROLE_ARN}" } } }
  ]
}
JSON
)
KEY_ID=$(aws kms create-key --profile "$PROFILE" --region "$REGION" \
  --key-spec ECC_SECG_P256K1 --key-usage SIGN_VERIFY \
  --description "Krystals ${ENVIRONMENT}: owns KrystalsDistributor, signs setRoot" \
  --policy "$POLICY" --query KeyMetadata.KeyId --output text)
aws kms create-alias --alias-name "$ALIAS" --target-key-id "$KEY_ID" --profile "$PROFILE" --region "$REGION"
echo "Created $ALIAS ($KEY_ID)"
echo "Its address: (cd .. && AWS_PROFILE=kairos npx tsx deploy/address.ts $ALIAS)"
