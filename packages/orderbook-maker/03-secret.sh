#!/bin/bash
# Step 3: the market maker's secret. Usage: ./03-secret.sh prod "<Google Sheet link>" ["<Slack webhook>"]
# Copies ETH_NODE_URL_BASE from the keeper's secret for the same environment (never printed) and stores
# the sheet link (see src/sheet.ts; share it as "Anyone with the link can view") and the Slack webhook its
# alerts go to (src/notify.ts). Without a webhook it keeps the one already stored, if any.
set -euo pipefail
ENVIRONMENT=${1:?usage: 03-secret.sh <env> <sheet link>}
SHEET=${2:?the Google Sheet link is required}
SLACK=${3:-}
PROFILE=kairos; REGION=us-east-1
NAME="kairos/orderbook-maker/${ENVIRONMENT}"

# Read it with the bot's own reader (src/sheet.ts fetchSheet: a Sheets link's tabs, by name), from this folder.
cd "$(dirname "$0")"
SHEET_URL="$SHEET" npx tsx -e '
import("./src/sheet").then(s => s.fetchSheet(process.env.SHEET_URL)).then(
  c => console.log(`Sheet readable: halted ${[...c.halted].sort().join(", ") || "none"}` +
    (c.tabErrors.size ? `; tabs that do not read: ${[...c.tabErrors].map(([t, e]) => `${t} (${e})`).join("; ")}` : "")),
  e => { console.error(`Cannot read the sheet (${e.message}): share it as Anyone with the link can view`); process.exit(1); },
)'

KEEPER=$(aws secretsmanager get-secret-value --secret-id "kairos/lambda/keeper/${ENVIRONMENT}" \
  --profile "$PROFILE" --region "$REGION" --query SecretString --output text)
CURRENT=$(aws secretsmanager get-secret-value --secret-id "$NAME" --profile "$PROFILE" --region "$REGION" \
  --query SecretString --output text 2>/dev/null) || CURRENT='{}'
# The task definition reads every key, so the webhook is always stored, empty when there is none.
VALUE=$(KEEPER="$KEEPER" SHEET="$SHEET" SLACK="$SLACK" CURRENT="$CURRENT" python3 -c '
import json, os
rpc = json.loads(os.environ["KEEPER"]).get("ETH_NODE_URL_BASE", "")
if not rpc: raise SystemExit("keeper secret has no ETH_NODE_URL_BASE")
slack = os.environ["SLACK"] or json.loads(os.environ["CURRENT"]).get("ORDERBOOK_MAKER_SLACK_WEBHOOK_URL", "")
if slack and not slack.startswith("https://hooks.slack.com/"): raise SystemExit("not a Slack webhook URL")
print(json.dumps({"ETH_NODE_URL_BASE": rpc, "ORDERBOOK_MAKER_SHEET_URL": os.environ["SHEET"],
                  "ORDERBOOK_MAKER_SLACK_WEBHOOK_URL": slack}))
')
if aws secretsmanager describe-secret --secret-id "$NAME" --profile "$PROFILE" --region "$REGION" >/dev/null 2>&1; then
  aws secretsmanager put-secret-value --secret-id "$NAME" --secret-string "$VALUE" --profile "$PROFILE" --region "$REGION" >/dev/null
  echo "Updated $NAME (a running task picks it up on its next deploy: ./deploy.sh $ENVIRONMENT)"
else
  aws secretsmanager create-secret --name "$NAME" --secret-string "$VALUE" --profile "$PROFILE" --region "$REGION" >/dev/null
  echo "Created $NAME"
fi
