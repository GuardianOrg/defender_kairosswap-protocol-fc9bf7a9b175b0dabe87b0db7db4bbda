#!/bin/bash
# Step 6: the krystals lambda's secret. Usage:
#   ./04-secret.sh <env> <T0 unix seconds> <insiders csv | none>
# The insider list (team, treasury and deployer wallets, which earn nothing) is required: rerunning without it used to
# overwrite the secret with an empty list. Pass "none" to write an empty list on purpose. Its addresses are never printed.
# Copies the network's and mainnet's RPC URLs, ALCHEMY_API_KEY and the Slack webhook from the keeper's secret for the same environment
# (never printed); everything else comes from the arguments and the deployment.
set -euo pipefail
ENVIRONMENT=${1:?usage: 04-secret.sh <env> <t0> <insiders csv | none>}
T0=${2:?T0 (unix seconds) required}
INSIDERS=${3:?the insiders csv is required (team, treasury and deployer wallets), or "none" for an empty list}
[ "$INSIDERS" = "none" ] && INSIDERS=""
PROFILE=kairos; REGION=us-east-1
NAME="kairos/lambda/krystals/${ENVIRONMENT}"
# Krystals live on Base only, so there is one job: prod, against the Base distributor. Another environment would
# share that distributor with prod.
[ "$ENVIRONMENT" = "prod" ] || { echo "Krystals run in prod only (Base); no ${ENVIRONMENT} job"; exit 1; }
NETWORK=base
DEPLOYMENT="$(dirname "$0")/../../../hardhat/deployments/${NETWORK}/KrystalsDistributor.json"
[ -f "$DEPLOYMENT" ] || { echo "No KrystalsDistributor deployment for ${NETWORK} (${DEPLOYMENT}); deploy it first"; exit 1; }
DISTRIBUTOR=$(python3 -c "import json,sys;print(json.load(open(sys.argv[1]))['address'])" "$DEPLOYMENT")
echo "Network ${NETWORK}, distributor ${DISTRIBUTOR}"

[[ "$T0" =~ ^[0-9]{10}$ ]] || { echo "T0 must be unix seconds"; exit 1; }
echo "T0 = $(date -u -r "$T0" 2>/dev/null || date -u -d "@$T0")"

KEEPER=$(aws secretsmanager get-secret-value --secret-id "kairos/lambda/keeper/${ENVIRONMENT}" \
  --profile "$PROFILE" --region "$REGION" --query SecretString --output text)
VALUE=$(KEEPER="$KEEPER" T0="$T0" INSIDERS="$INSIDERS" DISTRIBUTOR="$DISTRIBUTOR" ENVIRONMENT="$ENVIRONMENT" NETWORK="$NETWORK" python3 -c '
import json, os, re
k = json.loads(os.environ["KEEPER"])
insiders = [a.strip().lower() for a in os.environ["INSIDERS"].split(",") if a.strip()]
bad = [i + 1 for i, a in enumerate(insiders) if not re.fullmatch(r"0x[0-9a-f]{40}", a)]
if bad: raise SystemExit(f"insiders csv: entries {bad} are not addresses")
out = {
  "INDEXER_URL": "https://idx.kairosswap.com/graphql",
  "ETH_NODE_URL_" + os.environ["NETWORK"].upper(): k.get("ETH_NODE_URL_" + os.environ["NETWORK"].upper(), ""),
  "ETH_NODE_URL_MAINNET": k.get("ETH_NODE_URL_MAINNET", ""),
  "ALCHEMY_API_KEY": k.get("ALCHEMY_API_KEY", ""),
  "SLACK_WEBHOOK_URL": k.get("SLACK_WEBHOOK_URL") or k.get("KEEPER_SLACK_WEBHOOK_URL", ""),
  "KRYSTALS_NETWORK": os.environ["NETWORK"],
  "KRYSTALS_DISTRIBUTOR": os.environ["DISTRIBUTOR"],
  "KRYSTALS_T0": os.environ["T0"],
  "KRYSTALS_BUCKET": "kairos-krystals",
  "KMS_KRYSTALS_SIGNER_KEY_ID": "alias/kairos-krystals-" + os.environ["ENVIRONMENT"],
  "KRYSTALS_INSIDERS": ",".join(sorted(set(insiders))),
}
missing = [key for key in ("ETH_NODE_URL_" + os.environ["NETWORK"].upper(), "ETH_NODE_URL_MAINNET") if not out[key]]
if missing: raise SystemExit(f"keeper secret has no {missing}")
print(json.dumps(out))
')
if aws secretsmanager describe-secret --secret-id "$NAME" --profile "$PROFILE" --region "$REGION" >/dev/null 2>&1; then
  aws secretsmanager put-secret-value --secret-id "$NAME" --secret-string "$VALUE" --profile "$PROFILE" --region "$REGION" >/dev/null
  echo "Updated $NAME"
else
  aws secretsmanager create-secret --name "$NAME" --secret-string "$VALUE" --profile "$PROFILE" --region "$REGION" >/dev/null
  echo "Created $NAME"
fi
echo "Keys: $(echo "$VALUE" | python3 -c 'import json,sys;print(", ".join(sorted(json.load(sys.stdin))))')"
echo "Insiders: $(echo "$VALUE" | python3 -c 'import json,sys;print(len([a for a in json.load(sys.stdin)["KRYSTALS_INSIDERS"].split(",") if a]))') wallets"
