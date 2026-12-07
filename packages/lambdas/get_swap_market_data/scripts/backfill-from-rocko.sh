#!/bin/bash
set -e

# Backfill swap_market_history from rocko_develop → kairos_db
# Uses timestamp-based cutoff, lets Kairos auto_increment assign new IDs
#
# Usage: ./scripts/backfill-from-rocko.sh [cutoff_timestamp]
#   cutoff_timestamp: optional, defaults to '2026-02-23 08:21:27'

CUTOFF=${1:-"2026-02-23 08:21:27"}
REGION="us-east-1"

echo "=== Backfill: rocko_develop → kairos_db (rows after $CUTOFF) ==="
echo ""

# --- Pull credentials ---

echo "Fetching Rocko (dev) credentials..."
ROCKO_SECRET=$(aws secretsmanager get-secret-value \
  --secret-id dev/db_creds \
  --profile rocko \
  --region "$REGION" \
  --query 'SecretString' --output text)

ROCKO_HOST=$(echo "$ROCKO_SECRET" | python3 -c "import sys,json; print(json.load(sys.stdin)['host'])")
ROCKO_USER=$(echo "$ROCKO_SECRET" | python3 -c "import sys,json; print(json.load(sys.stdin)['username'])")
ROCKO_PASS=$(echo "$ROCKO_SECRET" | python3 -c "import sys,json; print(json.load(sys.stdin)['password'])")
ROCKO_PORT=$(echo "$ROCKO_SECRET" | python3 -c "import sys,json; print(json.load(sys.stdin).get('port', '3306'))")
ROCKO_DB="rocko_develop"

echo "Fetching Kairos credentials..."
KAIROS_SECRET=$(aws secretsmanager get-secret-value \
  --secret-id kairos/lambda/swap-market-data/dev \
  --profile kairos \
  --region "$REGION" \
  --query 'SecretString' --output text)

KAIROS_HOST=$(echo "$KAIROS_SECRET" | python3 -c "import sys,json; print(json.load(sys.stdin)['DATABASE_HOST'])")
KAIROS_USER=$(echo "$KAIROS_SECRET" | python3 -c "import sys,json; print(json.load(sys.stdin)['DATABASE_USER'])")
KAIROS_PASS=$(echo "$KAIROS_SECRET" | python3 -c "import sys,json; print(json.load(sys.stdin)['DATABASE_PASS'])")
KAIROS_DBNAME=$(echo "$KAIROS_SECRET" | python3 -c "import sys,json; print(json.load(sys.stdin)['DATABASE_DB'])")

# --- Pre-flight checks ---

echo ""
echo "--- Pre-flight ---"

echo "Rocko (source):"
mysql -h "$ROCKO_HOST" -P "$ROCKO_PORT" -u "$ROCKO_USER" -p"$ROCKO_PASS" "$ROCKO_DB" \
  -e "SELECT COUNT(*) AS rows_to_migrate FROM swap_market_history WHERE timestamp > '$CUTOFF';" 2>/dev/null

echo "Kairos (target) before:"
mysql -h "$KAIROS_HOST" -u "$KAIROS_USER" -p"$KAIROS_PASS" "$KAIROS_DBNAME" \
  -e "SELECT COUNT(*) AS current_rows, MAX(id) AS max_id, MAX(timestamp) AS max_ts FROM swap_market_history;" 2>/dev/null

# --- Confirm ---

read -p "Proceed with backfill? (y/N) " confirm
if [ "$confirm" != "y" ] && [ "$confirm" != "Y" ]; then
  echo "Aborted."
  exit 0
fi

# --- Migrate ---

echo ""
echo "Dumping from rocko_develop (rows after $CUTOFF)..."

# Use mysql SELECT to export data (avoids mysqldump privilege issues),
# then pipe INSERT statements into Kairos.
# Excludes id column so Kairos auto_increment assigns new IDs.
TMPFILE=$(mktemp /tmp/backfill.XXXXXX.tsv)

echo "Exporting to temp file..."
mysql -h "$ROCKO_HOST" -P "$ROCKO_PORT" -u "$ROCKO_USER" -p"$ROCKO_PASS" "$ROCKO_DB" \
  --batch --skip-column-names \
  -e "SELECT market_id, network, available_liquidity, swap_core_address, reference_rate, base_rate, timeframe, timestamp FROM swap_market_history WHERE timestamp > '$CUTOFF' ORDER BY timestamp ASC"  > "$TMPFILE"

ROW_COUNT=$(wc -l < "$TMPFILE" | tr -d ' ')
echo "Exported $ROW_COUNT rows to $TMPFILE"

echo "Importing into kairos_db..."
mysql -h "$KAIROS_HOST" -u "$KAIROS_USER" -p"$KAIROS_PASS" "$KAIROS_DBNAME" \
  --local-infile=1 \
  -e "LOAD DATA LOCAL INFILE '$TMPFILE' INTO TABLE swap_market_history FIELDS TERMINATED BY '\t' (market_id, network, available_liquidity, swap_core_address, reference_rate, base_rate, timeframe, timestamp)"

rm -f "$TMPFILE"

echo "Done."

# --- Verify ---

echo ""
echo "--- Verification ---"

echo "Kairos (target) after:"
mysql -h "$KAIROS_HOST" -u "$KAIROS_USER" -p"$KAIROS_PASS" "$KAIROS_DBNAME" \
  -e "SELECT COUNT(*) AS total_rows, MAX(id) AS max_id, MAX(timestamp) AS max_ts FROM swap_market_history;" 2>/dev/null

echo ""
echo "=== Backfill complete ==="
