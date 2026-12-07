#!/bin/bash
# Step 5: the bucket for Krystals state and published trees. Idempotent.
#   Public read: <env>/trees/* and <env>/latest.json only (the app fetches them).
#   Private:     <env>/state/* (head start and closed periods; only the lambda role writes).
#   Versioning on, so a state file can't be lost to an accidental overwrite or delete.
set -euo pipefail
PROFILE=kairos; REGION=us-east-1
BUCKET=${1:-kairos-krystals}

if aws s3api head-bucket --bucket "$BUCKET" --profile "$PROFILE" 2>/dev/null; then
  echo "Bucket $BUCKET exists; re-applying settings"
else
  aws s3api create-bucket --bucket "$BUCKET" --profile "$PROFILE" --region "$REGION" >/dev/null
  echo "Created $BUCKET"
fi

aws s3api put-bucket-versioning --bucket "$BUCKET" --profile "$PROFILE" \
  --versioning-configuration Status=Enabled
# ACLs stay blocked; only the bucket policy below may grant public read.
aws s3api put-public-access-block --bucket "$BUCKET" --profile "$PROFILE" \
  --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=false,RestrictPublicBuckets=false
aws s3api put-bucket-ownership-controls --bucket "$BUCKET" --profile "$PROFILE" \
  --ownership-controls '{"Rules":[{"ObjectOwnership":"BucketOwnerEnforced"}]}'
aws s3api put-bucket-policy --bucket "$BUCKET" --profile "$PROFILE" --policy "{
  \"Version\": \"2012-10-17\",
  \"Statement\": [{
    \"Sid\": \"PublicReadTreesAndLatest\",
    \"Effect\": \"Allow\",
    \"Principal\": \"*\",
    \"Action\": \"s3:GetObject\",
    \"Resource\": [\"arn:aws:s3:::${BUCKET}/*/trees/*\", \"arn:aws:s3:::${BUCKET}/*/latest.json\"]
  }]
}"
aws s3api put-bucket-cors --bucket "$BUCKET" --profile "$PROFILE" --cors-configuration '{
  "CORSRules": [{ "AllowedMethods": ["GET", "HEAD"], "AllowedOrigins": ["*"], "AllowedHeaders": ["*"], "MaxAgeSeconds": 3600 }]
}'
echo "Done. Public base for prod: https://${BUCKET}.s3.amazonaws.com/prod"
