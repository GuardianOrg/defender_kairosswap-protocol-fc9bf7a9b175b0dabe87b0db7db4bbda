#!/usr/bin/env bash
# ECR Repository Setup for Ponder Indexer
# Creates an ECR repository for Docker images pushed by GitHub Actions.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ ! -f "$SCRIPT_DIR/.env" ]; then
  echo "ERROR: $SCRIPT_DIR/.env not found. Copy .env.example to .env and fill in values." >&2
  exit 1
fi
source "$SCRIPT_DIR/.env"

PROFILE="kairos"
REGION="us-east-1"
REPO_NAME="kairos-indexer"

echo "=== ECR Repository Setup ==="

# --- Check if repo exists ---
EXISTING=$(aws ecr describe-repositories --repository-names "$REPO_NAME" \
  --query 'repositories[0].repositoryUri' --output text \
  --region "$REGION" --profile "$PROFILE" 2>/dev/null || echo "None")

if [ "$EXISTING" = "None" ]; then
  echo "Creating ECR repository..."
  REPO_URI=$(aws ecr create-repository \
    --image-tag-mutability IMMUTABLE \
    --repository-name "$REPO_NAME" \
    --image-scanning-configuration scanOnPush=true \
    --encryption-configuration encryptionType=AES256 \
    --query 'repository.repositoryUri' --output text \
    --region "$REGION" --profile "$PROFILE")

  # Lifecycle policy: keep last 10 images, expire untagged after 1 day
  aws ecr put-lifecycle-policy \
    --repository-name "$REPO_NAME" \
    --lifecycle-policy-text '{
      "rules": [
              {
                      "rulePriority": 1,
                      "description": "Expire untagged images after 1 day",
                      "selection": {
                              "tagStatus": "untagged",
                              "countType": "sinceImagePushed",
                              "countUnit": "days",
                              "countNumber": 1
                      },
                      "action": {
                              "type": "expire"
                      }
              },
              {
                      "rulePriority": 2,
                      "description": "Keep the last 4 live-* images (the image a live task runs is pinned with this tag at promotion)",
                      "selection": {
                              "tagStatus": "tagged",
                              "tagPatternList": [
                                      "live-*"
                              ],
                              "countType": "imageCountMoreThan",
                              "countNumber": 4
                      },
                      "action": {
                              "type": "expire"
                      }
              },
              {
                      "rulePriority": 3,
                      "description": "Keep the last 4 rollback-* images (the previously live build, pinned at promotion)",
                      "selection": {
                              "tagStatus": "tagged",
                              "tagPatternList": [
                                      "rollback-*"
                              ],
                              "countType": "imageCountMoreThan",
                              "countNumber": 4
                      },
                      "action": {
                              "type": "expire"
                      }
              },
              {
                      "rulePriority": 4,
                      "description": "Keep last 40 idx-* images (standby builds)",
                      "selection": {
                              "tagStatus": "tagged",
                              "tagPatternList": [
                                      "idx-*"
                              ],
                              "countType": "imageCountMoreThan",
                              "countNumber": 40
                      },
                      "action": {
                              "type": "expire"
                      }
              },
              {
                      "rulePriority": 5,
                      "description": "Keep last 20 dev-* images (pre-blue/green tags)",
                      "selection": {
                              "tagStatus": "tagged",
                              "tagPatternList": [
                                      "dev-*"
                              ],
                              "countType": "imageCountMoreThan",
                              "countNumber": 20
                      },
                      "action": {
                              "type": "expire"
                      }
              },
              {
                      "rulePriority": 6,
                      "description": "Keep last 30 prod-* images (pre-blue/green tags)",
                      "selection": {
                              "tagStatus": "tagged",
                              "tagPatternList": [
                                      "prod-*"
                              ],
                              "countType": "imageCountMoreThan",
                              "countNumber": 30
                      },
                      "action": {
                              "type": "expire"
                      }
              },
              {
                      "rulePriority": 7,
                      "description": "Keep last 100 cosign signature artifacts (sha256-*.sig)",
                      "selection": {
                              "tagStatus": "tagged",
                              "tagPatternList": [
                                      "sha256-*"
                              ],
                              "countType": "imageCountMoreThan",
                              "countNumber": 100
                      },
                      "action": {
                              "type": "expire"
                      }
              }
      ]
    }' \
    --region "$REGION" --profile "$PROFILE" > /dev/null

  echo "  Created: $REPO_URI"
else
  REPO_URI="$EXISTING"
  echo "  Already exists: $REPO_URI"
fi

echo ""
echo "=== Done ==="
echo "Repository URI: $REPO_URI"
