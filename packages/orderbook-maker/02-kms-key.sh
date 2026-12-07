#!/bin/bash
# Step 2: the market maker's signing key. Usage: ./02-kms-key.sh prod
# Same lockdown as the keeper and krystals keys: the key policy denies kms:Sign and kms:CreateGrant to
# every principal except this environment's task role (step 1), admins included.
set -euo pipefail
ENVIRONMENT=${1:?usage: 02-kms-key.sh <env>}
PROFILE=kairos; REGION=us-east-1
ALIAS="alias/kairos-orderbook-maker-${ENVIRONMENT}"
ACCOUNT=$(aws sts get-caller-identity --profile "$PROFILE" --query Account --output text)
ROLE="kairos-orderbook-maker-${ENVIRONMENT}-task"
ROLE_ARN="arn:aws:iam::${ACCOUNT}:role/${ROLE}"
aws iam get-role --role-name "$ROLE" --profile "$PROFILE" >/dev/null || { echo "Run ./01-roles.sh $ENVIRONMENT first"; exit 1; }
if aws kms describe-key --key-id "$ALIAS" --profile "$PROFILE" --region "$REGION" >/dev/null 2>&1; then
  echo "$ALIAS already exists"
else
  POLICY=$(cat <<JSON
{
  "Version": "2012-10-17",
  "Id": "kairos-orderbook-maker-signer-lockdown",
  "Statement": [
    { "Sid": "Enable IAM User Permissions", "Effect": "Allow",
      "Principal": { "AWS": "arn:aws:iam::${ACCOUNT}:root" }, "Action": "kms:*", "Resource": "*" },
    { "Sid": "AllowMakerTaskRoleToSign", "Effect": "Allow",
      "Principal": { "AWS": "${ROLE_ARN}" },
      "Action": ["kms:Sign", "kms:GetPublicKey", "kms:DescribeKey"], "Resource": "*" },
    { "Sid": "DenySignExceptMakerTaskRole", "Effect": "Deny", "Principal": { "AWS": "*" },
      "Action": ["kms:Sign", "kms:CreateGrant"], "Resource": "*",
      "Condition": { "StringNotLike": { "aws:PrincipalArn": "${ROLE_ARN}" } } }
  ]
}
JSON
  )
  KEY_ID=$(aws kms create-key --profile "$PROFILE" --region "$REGION" \
    --key-spec ECC_SECG_P256K1 --key-usage SIGN_VERIFY \
    --description "Order book market maker (${ENVIRONMENT}): trades the real-USDC books" \
    --policy "$POLICY" --query KeyMetadata.KeyId --output text)
  aws kms create-alias --alias-name "$ALIAS" --target-key-id "$KEY_ID" --profile "$PROFILE" --region "$REGION"
  echo "Created $ALIAS ($KEY_ID)"
fi
KEY_ARN=$(aws kms describe-key --key-id "$ALIAS" --profile "$PROFILE" --region "$REGION" --query KeyMetadata.Arn --output text)
aws iam put-role-policy --role-name "$ROLE" --profile "$PROFILE" --policy-name MakerKmsSign \
  --policy-document "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Action\":[\"kms:Sign\",\"kms:GetPublicKey\",\"kms:DescribeKey\"],\"Resource\":\"${KEY_ARN}\"}]}"
echo "Its address (fund it with USDC and Base ETH): reading the public key..."
# GetPublicKey is not denied by the lockdown, so an admin can derive the address.
(cd "$(dirname "$0")" && AWS_PROFILE="$PROFILE" pnpm -s address "$ALIAS")
