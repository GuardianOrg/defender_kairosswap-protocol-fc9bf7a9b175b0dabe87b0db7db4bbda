#!/usr/bin/env bash
#
# dns-migrate.sh — replicate the kairosswap.com Route53 records from the
# legacy "rocko" AWS account into the new zone in the "kairos" account.
#
# One-time migration helper. Read-only against rocko; only writes to the
# kairos zone. Drops the apex NS + SOA records (the new zone owns its own).
# Idempotent: uses UPSERT, so re-running re-applies the same record set.
#
# Usage:
#   ./dns-migrate.sh            # build batch + apply to kairos zone
#   DRY_RUN=1 ./dns-migrate.sh  # build + print the change batch, do not apply
#
set -euo pipefail

SRC_ZONE="Z01177732XZL5HNU8UPNP"   # rocko: kairosswap.com
DST_ZONE="Z04751533GLM7R4TT7PIM"   # kairos: kairosswap.com (created 2026-06-19)
SRC_PROFILE="rocko"
DST_PROFILE="kairos"

SRC_FILE="$(mktemp -t dns-migrate-src.XXXXXX.json)"
BATCH_FILE="$(mktemp -t dns-migrate-batch.XXXXXX.json)"
trap 'rm -f "$SRC_FILE" "$BATCH_FILE"' EXIT

echo "Exporting records from $SRC_PROFILE ($SRC_ZONE)..."
aws route53 list-resource-record-sets \
  --hosted-zone-id "$SRC_ZONE" \
  --profile "$SRC_PROFILE" \
  --output json > "$SRC_FILE"

python3 - "$SRC_FILE" "$BATCH_FILE" <<'PY'
import json, sys

src_file, batch_file = sys.argv[1], sys.argv[2]
with open(src_file) as f:
    data = json.load(f)
changes = []
skipped = []
for rr in data["ResourceRecordSets"]:
    name, rtype = rr["Name"], rr["Type"]
    # Drop the zone's own delegation/authority records — the new zone
    # generates fresh NS + SOA with its own nameservers.
    if rtype == "SOA" or (rtype == "NS" and name == "kairosswap.com."):
        skipped.append(f"{rtype} {name}")
        continue
    changes.append({"Action": "UPSERT", "ResourceRecordSet": rr})

with open(batch_file, "w") as f:
    json.dump({"Comment": "Migrate kairosswap.com from rocko account",
               "Changes": changes}, f, indent=2)

print(f"  replicating {len(changes)} records; skipped {len(skipped)}: {', '.join(skipped)}",
      file=sys.stderr)
PY

if [[ "${DRY_RUN:-0}" == "1" ]]; then
  echo "DRY_RUN=1 — change batch (not applied):"
  cat "$BATCH_FILE"
  exit 0
fi

echo "Applying UPSERT batch to $DST_PROFILE ($DST_ZONE)..."
CHANGE_ID=$(aws route53 change-resource-record-sets \
  --hosted-zone-id "$DST_ZONE" \
  --change-batch "file://$BATCH_FILE" \
  --profile "$DST_PROFILE" \
  --query "ChangeInfo.Id" --output text)

echo "Submitted change $CHANGE_ID — waiting for INSYNC..."
aws route53 wait resource-record-sets-changed --id "$CHANGE_ID" --profile "$DST_PROFILE"
echo "Done. Records are live in the kairos zone."
