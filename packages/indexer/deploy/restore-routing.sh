#!/usr/bin/env bash
# restore-routing.sh — put routing, the live pointer and the service tags back to the state they
# had BEFORE a promotion started. Reads the resolved LIVE_*/STANDBY_* variables of the run (from
# GITHUB_ENV) and is idempotent: safe to call from the swap step's EXIT trap and again from the
# always-run cleanup step (a cancelled step may have had its trap killed mid-way). Every action is
# attempted even if an earlier one fails; exits non-zero if anything could not be restored.
set -uo pipefail
: "$CLUSTER" "$LIVE_SERVICE" "$STANDBY_SERVICE" "$LIVE_RULE_ARN" "$STANDBY_RULE_ARN" "$LIVE_TG_ARN" "$STANDBY_TG_ARN" "$SSM_LIVE" "$LIVE_COLOR"
rc=0
svc_arn() { aws ecs describe-services --cluster "$CLUSTER" --services "$1" --query 'services[0].serviceArn' --output text; }
tag_live() { local arn; arn=$(svc_arn "$1") || return 1
  aws ecs tag-resource --resource-arn "$arn" --tags key=live,value="$2" >/dev/null || return 1
  [ "$(aws ecs list-tags-for-resource --resource-arn "$arn" --query "tags[?key=='live'].value | [0]" --output text 2>/dev/null)" = "$2" ]; }
echo "::warning::restoring $LIVE_COLOR as live"
aws elbv2 modify-rule --rule-arn "$LIVE_RULE_ARN"    --actions "Type=forward,TargetGroupArn=$LIVE_TG_ARN"    >/dev/null || { echo "::error::restore of the live host rule FAILED — fix manually (RELEASE.md)"; rc=1; }
aws elbv2 modify-rule --rule-arn "$STANDBY_RULE_ARN" --actions "Type=forward,TargetGroupArn=$STANDBY_TG_ARN" >/dev/null || { echo "::error::restore of the standby host rule FAILED — fix manually"; rc=1; }
aws ssm put-parameter --name "$SSM_LIVE" --type String --overwrite --value "$LIVE_COLOR" >/dev/null || { echo "::error::restore of $SSM_LIVE FAILED — set it to $LIVE_COLOR manually"; rc=1; }
tag_live "$LIVE_SERVICE" true  || { echo "::error::restore of $LIVE_SERVICE live=true FAILED — fix manually"; rc=1; }
tag_live "$STANDBY_SERVICE" false || { echo "::error::restore of $STANDBY_SERVICE live=false FAILED — fix manually"; rc=1; }
[ $rc = 0 ] && echo "routing, pointer and tags restored: $LIVE_COLOR live, $STANDBY_COLOR standby"
exit $rc
