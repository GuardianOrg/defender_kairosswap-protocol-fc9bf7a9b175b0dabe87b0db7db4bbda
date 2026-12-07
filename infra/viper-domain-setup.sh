#!/bin/bash

# Points viper.kairosswap.com at the Viper board Amplify app and provisions its cert.
#
# NOTE: the apex kairosswap.com is already owned by the `protocol` Amplify app, so we
# associate the *subdomain itself* (domain-name = viper.kairosswap.com, prefix "") rather
# than a subdomain of kairosswap.com — otherwise Amplify conflicts on the apex. Amplify
# provisions an ACM cert for it and hands back DNS records, which we upsert into the
# existing kairosswap.com Route53 zone.
#
# Usage:  ./infra/viper-domain-setup.sh <VIPER_APP_ID> [branch]
# Prereq: the Amplify app exists (created in the console) and has built the branch once.

set -euo pipefail

APP_ID="${1:?usage: viper-domain-setup.sh <VIPER_APP_ID> [branch]}"
BRANCH="${2:-dev}"
DOMAIN="viper.kairosswap.com"
HOSTED_ZONE_ID="Z04751533GLM7R4TT7PIM"   # kairosswap.com (public, kairos account)
REGION="us-east-1"
PROFILE="kairos"

GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RED='\033[0;31m'; NC='\033[0m'

command -v aws >/dev/null 2>&1 || { echo -e "${RED}AWS CLI not found.${NC}"; exit 1; }
aws sts get-caller-identity --profile "$PROFILE" >/dev/null 2>&1 || { echo -e "${RED}Not logged in with profile '$PROFILE'.${NC}"; exit 1; }

# -------- Create (or reuse) the domain association --------
if ! aws amplify get-domain-association --app-id "$APP_ID" --domain-name "$DOMAIN" --profile "$PROFILE" --region "$REGION" >/dev/null 2>&1; then
  echo -e "${GREEN}Creating domain association ${DOMAIN} → app ${APP_ID} (${BRANCH})...${NC}"
  aws amplify create-domain-association --app-id "$APP_ID" --domain-name "$DOMAIN" \
    --sub-domain-settings "prefix=,branchName=${BRANCH}" \
    --profile "$PROFILE" --region "$REGION" --no-cli-pager >/dev/null
fi

# -------- Wait for Amplify to publish the DNS records it needs --------
echo -e "${GREEN}Waiting for Amplify to emit DNS records...${NC}"
for i in $(seq 1 30); do
  DA=$(aws amplify get-domain-association --app-id "$APP_ID" --domain-name "$DOMAIN" --profile "$PROFILE" --region "$REGION" --query 'domainAssociation' --output json)
  CERT_REC=$(echo "$DA" | python3 -c "import sys,json;print(json.load(sys.stdin).get('certificateVerificationDNSRecord') or '')")
  SUB_REC=$(echo "$DA" | python3 -c "import sys,json;d=json.load(sys.stdin);s=d.get('subDomains') or [];print(s[0]['dnsRecord'] if s and s[0].get('dnsRecord') else '')")
  if [[ -n "$CERT_REC" && -n "$SUB_REC" ]]; then break; fi
  echo "  ...not ready yet ($i/30)"; sleep 10
done
[[ -n "${CERT_REC:-}" && -n "${SUB_REC:-}" ]] || { echo -e "${RED}Amplify did not emit DNS records in time; re-run shortly.${NC}"; exit 1; }

# Records come as "Name Type Value" (cert = CNAME for ACM validation; subdomain = CNAME to
# the Amplify CloudFront target). Build a Route53 change batch and upsert both.
build_change() {
  echo "$1" | python3 -c "
import sys
parts = sys.stdin.read().split()
name, rtype, value = parts[0].rstrip('.'), parts[1], parts[2].rstrip('.')
import json
print(json.dumps({'Action':'UPSERT','ResourceRecordSet':{'Name':name,'Type':rtype,'TTL':300,'ResourceRecords':[{'Value':value}]}}))
"
}

CHANGE_BATCH=$(python3 -c "
import json,sys
changes=[json.loads(sys.argv[1]), json.loads(sys.argv[2])]
print(json.dumps({'Comment':'viper board cert + subdomain','Changes':changes}))
" "$(build_change "$CERT_REC")" "$(build_change "$SUB_REC")")

echo -e "${GREEN}Upserting Route53 records into zone ${HOSTED_ZONE_ID}...${NC}"
echo "$CHANGE_BATCH" > /tmp/viper-r53-change.json
aws route53 change-resource-record-sets --hosted-zone-id "$HOSTED_ZONE_ID" \
  --change-batch file:///tmp/viper-r53-change.json --profile "$PROFILE" --no-cli-pager >/dev/null

echo -e "${GREEN}DNS records submitted.${NC}"
echo -e "${YELLOW}Amplify now validates the cert and propagates — status reaches AVAILABLE in ~15-40 min.${NC}"
echo "  Watch:  aws amplify get-domain-association --app-id ${APP_ID} --domain-name ${DOMAIN} --profile ${PROFILE} --region ${REGION} --query 'domainAssociation.domainStatus'"
echo "  Then:   https://${DOMAIN}"
