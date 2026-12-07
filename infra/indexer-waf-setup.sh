#!/usr/bin/env bash
# Indexer WAF - converges the kairos-indexer-waf WebACL (us-east-1, kairos profile) to the rules
# below and associates it with the indexer ALB. Idempotent: creates the WebACL if missing,
# otherwise diffs the live rules against RULES and updates them.
#
#   bash infra/indexer-waf-setup.sh          # show what would change
#   bash infra/indexer-waf-setup.sh --apply  # do it
#
# RULES is the source of truth: change rules here and re-run, never in the console.
set -euo pipefail

APPLY=${1:-}
PROFILE="kairos"
REGION="us-east-1"
WAF_NAME="kairos-indexer-waf"
ALB_NAME="kairos-indexer-alb"

# ByteMatch SearchStrings are blobs: CLI v2 base64-decodes them on input unless told otherwise
# (a literal like "POST" is valid base64 and would silently become garbage bytes). Send them raw;
# reads still come back base64, so live rules are decoded before diffing.
aws() { command aws --region "$REGION" --profile "$PROFILE" --cli-binary-format raw-in-base64-out "$@"; }
say() { printf '%s\n' "$*"; }

# AWSManagedRulesAntiDDoSRuleSet: learns this ACL's traffic baseline and, during a detected flood,
# blocks the sources it rates medium or high suspicion. First, per AWS guidance, so it sees all
# traffic. Challenge is disabled: every client here is fetch() or a lambda, none can run the
# browser challenge.
# MethodAllowlist: the GraphQL API is POST-only (plus CORS preflight). GET is only served for the
# status endpoints the release pipelines and humans read; everything else answers 405 at the edge
# instead of reaching the task.
# RequireGraphqlBody: every client POSTs `Content-Type: application/json` with a `"query"` field
# (frontend hooks and tools, keeper). Anything else is not a GraphQL request: 400 at the edge.
RULES=$(cat <<'JSON'
[
  {
    "Name": "AWSManagedRulesAntiDDoSRuleSet",
    "Priority": 0,
    "Statement": {"ManagedRuleGroupStatement": {"VendorName": "AWS", "Name": "AWSManagedRulesAntiDDoSRuleSet", "ManagedRuleGroupConfigs": [
      {"AWSManagedRulesAntiDDoSRuleSet": {"ClientSideActionConfig": {"Challenge": {"UsageOfAction": "DISABLED"}}, "SensitivityToBlock": "MEDIUM"}}
    ]}},
    "OverrideAction": {"None": {}},
    "VisibilityConfig": {"SampledRequestsEnabled": true, "CloudWatchMetricsEnabled": true, "MetricName": "AWSManagedRulesAntiDDoSRuleSet"}
  },
  {
    "Name": "AWSManagedRulesAmazonIpReputationList",
    "Priority": 1,
    "Statement": {"ManagedRuleGroupStatement": {"VendorName": "AWS", "Name": "AWSManagedRulesAmazonIpReputationList"}},
    "OverrideAction": {"None": {}},
    "VisibilityConfig": {"SampledRequestsEnabled": true, "CloudWatchMetricsEnabled": true, "MetricName": "AWSManagedRulesAmazonIpReputationList"}
  },
  {
    "Name": "AWSManagedRulesCommonRuleSet",
    "Priority": 2,
    "Statement": {"ManagedRuleGroupStatement": {"VendorName": "AWS", "Name": "AWSManagedRulesCommonRuleSet"}},
    "OverrideAction": {"None": {}},
    "VisibilityConfig": {"SampledRequestsEnabled": true, "CloudWatchMetricsEnabled": true, "MetricName": "AWSManagedRulesCommonRuleSet"}
  },
  {
    "Name": "AWSManagedRulesKnownBadInputsRuleSet",
    "Priority": 3,
    "Statement": {"ManagedRuleGroupStatement": {"VendorName": "AWS", "Name": "AWSManagedRulesKnownBadInputsRuleSet"}},
    "OverrideAction": {"None": {}},
    "VisibilityConfig": {"SampledRequestsEnabled": true, "CloudWatchMetricsEnabled": true, "MetricName": "AWSManagedRulesKnownBadInputsRuleSet"}
  },
  {
    "Name": "MethodAllowlist",
    "Priority": 4,
    "Statement": {"AndStatement": {"Statements": [
      {"NotStatement": {"Statement": {"OrStatement": {"Statements": [
        {"ByteMatchStatement": {"SearchString": "POST", "FieldToMatch": {"Method": {}}, "TextTransformations": [{"Priority": 0, "Type": "NONE"}], "PositionalConstraint": "EXACTLY"}},
        {"ByteMatchStatement": {"SearchString": "OPTIONS", "FieldToMatch": {"Method": {}}, "TextTransformations": [{"Priority": 0, "Type": "NONE"}], "PositionalConstraint": "EXACTLY"}}
      ]}}}},
      {"NotStatement": {"Statement": {"OrStatement": {"Statements": [
        {"ByteMatchStatement": {"SearchString": "/info", "FieldToMatch": {"UriPath": {}}, "TextTransformations": [{"Priority": 0, "Type": "NONE"}], "PositionalConstraint": "EXACTLY"}},
        {"ByteMatchStatement": {"SearchString": "/ready", "FieldToMatch": {"UriPath": {}}, "TextTransformations": [{"Priority": 0, "Type": "NONE"}], "PositionalConstraint": "EXACTLY"}},
        {"ByteMatchStatement": {"SearchString": "/status", "FieldToMatch": {"UriPath": {}}, "TextTransformations": [{"Priority": 0, "Type": "NONE"}], "PositionalConstraint": "EXACTLY"}},
        {"ByteMatchStatement": {"SearchString": "/health", "FieldToMatch": {"UriPath": {}}, "TextTransformations": [{"Priority": 0, "Type": "NONE"}], "PositionalConstraint": "EXACTLY"}}
      ]}}}}
    ]}},
    "Action": {"Block": {"CustomResponse": {"ResponseCode": 405}}},
    "VisibilityConfig": {"SampledRequestsEnabled": true, "CloudWatchMetricsEnabled": true, "MetricName": "MethodAllowlist"}
  },
  {
    "Name": "RequireGraphqlBody",
    "Priority": 5,
    "Statement": {"AndStatement": {"Statements": [
      {"ByteMatchStatement": {"SearchString": "POST", "FieldToMatch": {"Method": {}}, "TextTransformations": [{"Priority": 0, "Type": "NONE"}], "PositionalConstraint": "EXACTLY"}},
      {"NotStatement": {"Statement": {"AndStatement": {"Statements": [
        {"ByteMatchStatement": {"SearchString": "application/json", "FieldToMatch": {"SingleHeader": {"Name": "content-type"}}, "TextTransformations": [{"Priority": 0, "Type": "LOWERCASE"}], "PositionalConstraint": "STARTS_WITH"}},
        {"ByteMatchStatement": {"SearchString": "\"query\"", "FieldToMatch": {"Body": {"OversizeHandling": "CONTINUE"}}, "TextTransformations": [{"Priority": 0, "Type": "NONE"}], "PositionalConstraint": "CONTAINS"}}
      ]}}}}
    ]}},
    "Action": {"Block": {"CustomResponse": {"ResponseCode": 400}}},
    "VisibilityConfig": {"SampledRequestsEnabled": true, "CloudWatchMetricsEnabled": true, "MetricName": "RequireGraphqlBody"}
  },
  {
    "Name": "GeoMatchRule",
    "Priority": 6,
    "Statement": {"GeoMatchStatement": {"CountryCodes": ["CU","IR","KP","RU","SY","UA","AF","BY","MM","CF","CD","CI","ET","IQ","LB","LR","LY","ML","NI","SO","SS","SD","VE","YE","ZW","AL","BA","ME","XK","MK","RS"]}},
    "Action": {"Block": {}},
    "VisibilityConfig": {"SampledRequestsEnabled": true, "CloudWatchMetricsEnabled": true, "MetricName": "GeoMatchRule"}
  },
  {
    "Name": "GlobalRateLimit",
    "Priority": 7,
    "Statement": {"RateBasedStatement": {"Limit": 1000, "EvaluationWindowSec": 300, "AggregateKeyType": "IP"}},
    "Action": {"Block": {"CustomResponse": {"ResponseCode": 429}}},
    "VisibilityConfig": {"SampledRequestsEnabled": true, "CloudWatchMetricsEnabled": true, "MetricName": "GlobalRateLimit"}
  },
  {
    "Name": "BlockLargeRequests",
    "Priority": 8,
    "Statement": {"SizeConstraintStatement": {"FieldToMatch": {"Body": {"OversizeHandling": "MATCH"}}, "ComparisonOperator": "GT", "Size": 16384, "TextTransformations": [{"Priority": 0, "Type": "NONE"}]}},
    "Action": {"Block": {}},
    "VisibilityConfig": {"SampledRequestsEnabled": true, "CloudWatchMetricsEnabled": true, "MetricName": "BlockLargeRequests"}
  },
  {
    "Name": "BlockCacheBusting",
    "Priority": 9,
    "Statement": {"SizeConstraintStatement": {"FieldToMatch": {"QueryString": {}}, "ComparisonOperator": "GT", "Size": 1024, "TextTransformations": [{"Priority": 0, "Type": "NONE"}]}},
    "Action": {"Block": {}},
    "VisibilityConfig": {"SampledRequestsEnabled": true, "CloudWatchMetricsEnabled": true, "MetricName": "BlockCacheBusting"}
  },
  {
    "Name": "SqlPlaygroundRateLimit",
    "Priority": 10,
    "Statement": {"RateBasedStatement": {"Limit": 100, "EvaluationWindowSec": 300, "AggregateKeyType": "IP", "ScopeDownStatement": {"ByteMatchStatement": {"FieldToMatch": {"UriPath": {}}, "PositionalConstraint": "STARTS_WITH", "SearchString": "/sql", "TextTransformations": [{"Priority": 0, "Type": "LOWERCASE"}]}}}},
    "Action": {"Block": {"CustomResponse": {"ResponseCode": 429}}},
    "VisibilityConfig": {"SampledRequestsEnabled": true, "CloudWatchMetricsEnabled": true, "MetricName": "SqlPlaygroundRateLimit"}
  }
]
JSON
)
VISIBILITY="SampledRequestsEnabled=true,CloudWatchMetricsEnabled=true,MetricName=$WAF_NAME"
canon() { jq -S 'sort_by(.Priority)'; }
decode_live() { jq '.WebACL.Rules | (.. | objects | select(has("SearchString")) | .SearchString) |= @base64d'; }

say "=== Indexer WAF ($([ "$APPLY" = "--apply" ] && echo apply || echo dry-run)) ==="

WAF_ARN=$(aws wafv2 list-web-acls --scope REGIONAL --query "WebACLs[?Name=='$WAF_NAME'].ARN | [0]" --output text)
if [ "$WAF_ARN" = "None" ] || [ -z "$WAF_ARN" ]; then
  say "WebACL $WAF_NAME does not exist: will create it with $(jq length <<<"$RULES") rules."
  if [ "$APPLY" = "--apply" ]; then
    WAF_ARN=$(aws wafv2 create-web-acl --name "$WAF_NAME" --scope REGIONAL --default-action 'Allow={}' \
      --visibility-config "$VISIBILITY" --rules "$RULES" --query 'Summary.ARN' --output text)
    say "  created $WAF_ARN"
  fi
else
  WAF_ID=${WAF_ARN##*/}
  LIVE=$(aws wafv2 get-web-acl --scope REGIONAL --name "$WAF_NAME" --id "$WAF_ID" --output json)
  if diff -u <(decode_live <<<"$LIVE" | canon) <(canon <<<"$RULES") \
      --label "live rules" --label "infra/indexer-waf-setup.sh"; then
    say "Rules already match."
  elif [ "$APPLY" = "--apply" ]; then
    aws wafv2 update-web-acl --scope REGIONAL --name "$WAF_NAME" --id "$WAF_ID" \
      --lock-token "$(jq -r '.LockToken' <<<"$LIVE")" --default-action 'Allow={}' \
      --visibility-config "$VISIBILITY" --rules "$RULES" >/dev/null
    say "  updated $WAF_NAME"
  fi
fi

ALB_ARN=$(aws elbv2 describe-load-balancers --names "$ALB_NAME" --query 'LoadBalancers[0].LoadBalancerArn' --output text)
if [ "$WAF_ARN" != "None" ] && [ -n "$WAF_ARN" ] && aws wafv2 list-resources-for-web-acl --web-acl-arn "$WAF_ARN" \
    --resource-type APPLICATION_LOAD_BALANCER --query 'ResourceArns' --output text | grep -qF "$ALB_ARN"; then
  say "Associated with $ALB_NAME."
elif [ "$APPLY" = "--apply" ]; then
  aws wafv2 associate-web-acl --web-acl-arn "$WAF_ARN" --resource-arn "$ALB_ARN"
  say "  associated with $ALB_NAME"
else
  say "Will associate with $ALB_NAME."
fi

[ "$APPLY" = "--apply" ] || say "Dry run: re-run with --apply to make these changes."
