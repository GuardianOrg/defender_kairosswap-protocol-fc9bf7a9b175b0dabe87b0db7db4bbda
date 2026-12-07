#!/usr/bin/env bash
# RDS PostgreSQL Setup for Ponder Indexer
# Creates a PostgreSQL 16 instance with dev and prod databases.
# Uses the kairos AWS profile and existing VPC/subnet group.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ ! -f "$SCRIPT_DIR/.env" ]; then
  echo "ERROR: $SCRIPT_DIR/.env not found. Copy .env.example to .env and fill in values." >&2
  exit 1
fi
source "$SCRIPT_DIR/.env"

PROFILE="kairos"
REGION="us-east-1"
DB_INSTANCE_ID="kairos-indexer-pg"
DB_ENGINE="postgres"
DB_ENGINE_VERSION="16"
DB_CLASS="db.t4g.micro"
DB_STORAGE=20
DB_SUBNET_GROUP="kairos-db-subnet-group"
DB_SG_NAME="kairos-indexer-pg-sg"
DB_MASTER_USER="kairos_admin"

echo "=== RDS PostgreSQL Setup for Indexer ==="

# --- Generate or read password ---
DB_MASTER_PASSWORD="${RDS_INDEXER_PASSWORD:-}"
if [ -z "$DB_MASTER_PASSWORD" ]; then
  echo "ERROR: Set RDS_INDEXER_PASSWORD in infra/.env before running this script." >&2
  echo "  Generate one with: openssl rand -base64 24" >&2
  exit 1
fi

# --- Security Group ---
DB_SG_ID=$(aws ec2 describe-security-groups \
  --filters "Name=group-name,Values=$DB_SG_NAME" "Name=vpc-id,Values=$VPC_ID" \
  --query 'SecurityGroups[0].GroupId' --output text \
  --region "$REGION" --profile "$PROFILE" 2>/dev/null || echo "None")

if [ "$DB_SG_ID" = "None" ] || [ -z "$DB_SG_ID" ]; then
  echo "Creating security group..."
  DB_SG_ID=$(aws ec2 create-security-group \
    --group-name "$DB_SG_NAME" \
    --description "Security group for kairos indexer PostgreSQL RDS" \
    --vpc-id "$VPC_ID" \
    --query 'GroupId' --output text \
    --region "$REGION" --profile "$PROFILE")

  # Allow Postgres from EC2 SG (for transition period) and self (for ECS later)
  aws ec2 authorize-security-group-ingress \
    --group-id "$DB_SG_ID" --protocol tcp --port 5432 \
    --source-group "$EC2_SG_ID" \
    --region "$REGION" --profile "$PROFILE" > /dev/null

  echo "  Created SG: $DB_SG_ID"
  echo "  NOTE: Add ECS task SG ingress once ECS is set up."
else
  echo "  SG already exists: $DB_SG_ID"
fi

# --- RDS Instance ---
EXISTING=$(aws rds describe-db-instances --db-instance-identifier "$DB_INSTANCE_ID" \
  --query 'DBInstances[0].DBInstanceStatus' --output text \
  --region "$REGION" --profile "$PROFILE" 2>/dev/null || echo "None")

if [ "$EXISTING" = "None" ]; then
  echo "Creating RDS PostgreSQL instance..."
  aws rds create-db-instance \
    --db-instance-identifier "$DB_INSTANCE_ID" \
    --db-instance-class "$DB_CLASS" \
    --engine "$DB_ENGINE" \
    --engine-version "$DB_ENGINE_VERSION" \
    --master-username "$DB_MASTER_USER" \
    --master-user-password "$DB_MASTER_PASSWORD" \
    --allocated-storage "$DB_STORAGE" \
    --storage-type gp3 \
    --db-subnet-group-name "$DB_SUBNET_GROUP" \
    --vpc-security-group-ids "$DB_SG_ID" \
    --no-multi-az \
    --backup-retention-period 7 \
    --no-publicly-accessible \
    --storage-encrypted \
    --tags Key=Project,Value=kairos Key=Component,Value=indexer \
    --region "$REGION" --profile "$PROFILE" > /dev/null

  echo "  RDS instance creating... (this takes 5-10 minutes)"
  echo "  Waiting for availability..."
  aws rds wait db-instance-available \
    --db-instance-identifier "$DB_INSTANCE_ID" \
    --region "$REGION" --profile "$PROFILE"
  echo "  RDS instance available."
else
  echo "  RDS instance already exists (status: $EXISTING)"
fi

# --- Get endpoint ---
ENDPOINT=$(aws rds describe-db-instances --db-instance-identifier "$DB_INSTANCE_ID" \
  --query 'DBInstances[0].Endpoint.Address' --output text \
  --region "$REGION" --profile "$PROFILE")

echo ""
echo "=== Done ==="
echo "Endpoint: $ENDPOINT"
echo "Port: 5432"
echo "Master user: $DB_MASTER_USER"
echo ""
echo "Next steps:"
echo "  1. Connect and create databases:"
echo "     psql -h $ENDPOINT -U $DB_MASTER_USER -d postgres"
echo "     CREATE DATABASE kairos_indexer_dev;"
echo "     CREATE DATABASE kairos_indexer_prod;"
echo ""
echo "  2. Store connection strings in AWS Secrets Manager:"
echo "     postgresql://$DB_MASTER_USER:<password>@$ENDPOINT:5432/kairos_indexer_dev"
echo "     postgresql://$DB_MASTER_USER:<password>@$ENDPOINT:5432/kairos_indexer_prod"
