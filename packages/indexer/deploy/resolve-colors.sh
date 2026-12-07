#!/usr/bin/env bash
# Prints the live/standby resolution as KEY=VALUE lines (for `>> $GITHUB_ENV` or `eval`).
# Source of truth for "which color is live" is the SSM parameter; the ALB rule is cross-checked
# FIRST, so a drifted pointer prints nothing and exits non-zero instead of letting a caller deploy
# onto the live stack. Callers must run this under `set -o pipefail` (workflows use `shell: bash`).
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
CFG="$HERE/colors.json"
j() { python3 -c "import json,sys; d=json.load(open('$CFG')); print(eval('d'+sys.argv[1]))" "$1"; }
LIVE_HOST=$(j "['hosts']['live']"); STANDBY_HOST=$(j "['hosts']['standby']")
CLUSTER=$(j "['cluster']"); SSM_LIVE=$(j "['ssm']['live']"); SSM_PREFIX=$(j "['ssm']['shaPrefix']")

LIVE=$(aws ssm get-parameter --name "$SSM_LIVE" --query Parameter.Value --output text)
case "$LIVE" in blue) STANDBY=green ;; green) STANDBY=blue ;; *) echo "::error::$SSM_LIVE='$LIVE' is not blue|green" >&2; exit 1 ;; esac

tg_arn_of() { aws elbv2 describe-target-groups --names "$(j "['colors']['$1']['targetGroup']")" --query "TargetGroups[0].TargetGroupArn" --output text; }
LIVE_TG_ARN=$(tg_arn_of "$LIVE"); STANDBY_TG_ARN=$(tg_arn_of "$STANDBY")

# ALB: the 443 listener that carries both host rules, and each host's current target group.
LB_ARN=$(aws elbv2 describe-load-balancers --query "LoadBalancers[?contains(LoadBalancerName,'indexer')].LoadBalancerArn | [0]" --output text)
LISTENER=$(aws elbv2 describe-listeners --load-balancer-arn "$LB_ARN" --query "Listeners[?Port==\`443\`].ListenerArn | [0]" --output text)
rules=$(aws elbv2 describe-rules --listener-arn "$LISTENER" --output json)
rule_for_host() { echo "$rules" | python3 -c "
import json,sys; host=sys.argv[1]
for r in json.load(sys.stdin)['Rules']:
    for c in r.get('Conditions',[]):
        if c.get('Field')=='host-header' and host in (c.get('Values') or c.get('HostHeaderConfig',{}).get('Values',[])):
            print(r['RuleArn'], r['Actions'][0].get('TargetGroupArn','')); sys.exit()
print('', '')" "$1"; }
read -r LIVE_RULE LIVE_RULE_TG <<<"$(rule_for_host "$LIVE_HOST")"
read -r STANDBY_RULE STANDBY_RULE_TG <<<"$(rule_for_host "$STANDBY_HOST")"
[ -n "$LIVE_RULE" ] && [ -n "$STANDBY_RULE" ] || { echo "::error::could not find ALB host rules for $LIVE_HOST / $STANDBY_HOST" >&2; exit 1; }

# Drift check before ANY output: the ALB must agree with the SSM pointer on both hosts.
if [ "$LIVE_RULE_TG" != "$LIVE_TG_ARN" ] || [ "$STANDBY_RULE_TG" != "$STANDBY_TG_ARN" ]; then
  echo "::error::DRIFT: $SSM_LIVE says live='$LIVE' but $LIVE_HOST -> $LIVE_RULE_TG and $STANDBY_HOST -> $STANDBY_RULE_TG; fix the pointer or the rules before releasing" >&2
  exit 1
fi

emit() { # emit <LIVE|STANDBY> <color> <tg_arn>
  echo "$1_COLOR=$2"; echo "$1_SERVICE=$(j "['colors']['$2']['service']")"; echo "$1_FAMILY=$(j "['colors']['$2']['taskFamily']")"
  echo "$1_TG=$(j "['colors']['$2']['targetGroup']")"; echo "$1_TG_ARN=$3"
}
emit LIVE "$LIVE" "$LIVE_TG_ARN"; emit STANDBY "$STANDBY" "$STANDBY_TG_ARN"
echo "LIVE_HOST=$LIVE_HOST"; echo "STANDBY_HOST=$STANDBY_HOST"; echo "CLUSTER=$CLUSTER"; echo "SSM_LIVE=$SSM_LIVE"; echo "SSM_PREFIX=$SSM_PREFIX"
echo "LISTENER_ARN=$LISTENER"; echo "LIVE_RULE_ARN=$LIVE_RULE"; echo "STANDBY_RULE_ARN=$STANDBY_RULE"
