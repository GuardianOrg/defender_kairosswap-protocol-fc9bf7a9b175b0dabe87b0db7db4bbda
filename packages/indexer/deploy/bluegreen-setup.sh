#!/usr/bin/env bash
# One-time (idempotent) setup for blue/green indexer releases. Run with the kairos profile:
#   AWS_PROFILE=kairos bash packages/indexer/deploy/bluegreen-setup.sh          # show what would change
#   AWS_PROFILE=kairos bash packages/indexer/deploy/bluegreen-setup.sh --apply  # do it
#
# 1. Derives which colour is live from the ALB (whatever idx.kairosswap.com routes to today) and
#    writes the SSM pointer + each colour's current commit (parsed from its running image tag), and
#    the trusted release record (/kairos/indexer/release/{color,sha,digest,taskdef}) for the live
#    colour from its settled service — with YOUR credentials, which is what makes it trusted: the
#    promote role is the only other writer and the deploy role is denied the prefix.
# 2. Converges the three roles: the promote role (trusted only by the main-only GitHub environment),
#    the standby-updater role + SSM Automation runbook (the only path that may UpdateService, and
#    only a live=false service), and the deploy role's deny statements (no routing, no pointer or
#    record writes, no direct UpdateService, no re-tagging).
# 3. Adds an ECR lifecycle rule for the new environment-less `idx-*` image tags.
# Nothing here restarts a service or changes routing.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"; CFG="$HERE/colors.json"; APPLY=${1:-}
j() { python3 -c "import json,sys; d=json.load(open('$CFG')); print(eval('d'+sys.argv[1]))" "$1"; }
LIVE_HOST=$(j "['hosts']['live']"); SSM_LIVE=$(j "['ssm']['live']"); SSM_PREFIX=$(j "['ssm']['shaPrefix']"); CLUSTER=$(j "['cluster']")
ROLE=github-actions-indexer-deploy; ACCOUNT=$(aws sts get-caller-identity --query Account --output text); REGION=${AWS_DEFAULT_REGION:-us-east-1}
say() { printf '%s\n' "$*"; }; run() { if [ "$APPLY" = "--apply" ]; then "$@"; else say "   (dry-run) $*"; fi; }

say "== 1. live pointer + per-colour commits"
LB_ARN=$(aws elbv2 describe-load-balancers --query "LoadBalancers[?contains(LoadBalancerName,'indexer')].LoadBalancerArn | [0]" --output text)
LISTENER=$(aws elbv2 describe-listeners --load-balancer-arn "$LB_ARN" --query "Listeners[?Port==\`443\`].ListenerArn | [0]" --output text)
LIVE_TG_ARN=$(aws elbv2 describe-rules --listener-arn "$LISTENER" --output json | python3 -c "
import json,sys; host=sys.argv[1]
for r in json.load(sys.stdin)['Rules']:
    for c in r.get('Conditions',[]):
        if c.get('Field')=='host-header' and host in (c.get('Values') or c.get('HostHeaderConfig',{}).get('Values',[])): print(r['Actions'][0]['TargetGroupArn'])" "$LIVE_HOST")
LIVE=""
for color in blue green; do
  tg=$(j "['colors']['$color']['targetGroup']"); arn=$(aws elbv2 describe-target-groups --names "$tg" --query "TargetGroups[0].TargetGroupArn" --output text)
  [ "$arn" = "$LIVE_TG_ARN" ] && LIVE=$color
done
[ -n "$LIVE" ] || { say "could not map $LIVE_HOST's target group to a colour"; exit 1; }
say "   $LIVE_HOST routes to: $LIVE (live). Standby: $([ $LIVE = blue ] && echo green || echo blue)"
current=$(aws ssm get-parameter --name "$SSM_LIVE" --query Parameter.Value --output text 2>/dev/null || echo "<unset>")
say "   $SSM_LIVE currently: $current"
[ "$current" = "$LIVE" ] || run aws ssm put-parameter --name "$SSM_LIVE" --type String --overwrite --value "$LIVE"
for color in blue green; do
  svc=$(j "['colors']['$color']['service']")
  # The commit a colour RUNS is the one on the service's active (PRIMARY, completed) deployment —
  # not the family's latest registered revision, which may belong to a failed or never-applied
  # deploy. Recording the wrong sha would make the next promotion's rollback record wrong.
  read -r td rollout running desired <<<"$(aws ecs describe-services --cluster "$CLUSTER" --services "$svc" \
      --query "services[0].deployments[?status=='PRIMARY'] | [0].[taskDefinition,rolloutState,runningCount,desiredCount]" --output text)"
  if [ "$rollout" != "COMPLETED" ] || [ "$running" != "$desired" ]; then
    say "   $color ($svc): deployment not settled (rollout=$rollout running=$running/$desired) — not recording its commit; rerun when stable"; continue
  fi
  img=$(aws ecs describe-task-definition --task-definition "$td" --query 'taskDefinition.containerDefinitions[0].image' --output text)
  case "$img" in
    *@sha256:*)
      # Rendered (digest-pinned) image: the commit is PROVEN by its keyless signature, not read from a
      # tag (any tag can be attached to a digest). The candidate is the recorded sha for this colour
      # (release/sha if this colour is the recorded release, else <colour>/sha); cosign verifies that
      # the standby workflow on dev built this exact digest at that commit.
      command -v cosign >/dev/null 2>&1 || { say "   $color: image is digest-pinned; cosign is required to prove its commit (brew install cosign) — not recording"; continue; }
      rel_color=$(aws ssm get-parameter --name "$SSM_PREFIX/release/color" --query Parameter.Value --output text 2>/dev/null || echo "")
      if [ "$rel_color" = "$color" ]; then cand=$(aws ssm get-parameter --name "$SSM_PREFIX/release/sha" --query Parameter.Value --output text 2>/dev/null || echo ""); else cand=""; fi
      [ -n "$cand" ] || cand=$(aws ssm get-parameter --name "$SSM_PREFIX/$color/sha" --query Parameter.Value --output text 2>/dev/null || echo "")
      digest_in_td=${img##*@}
      aws ecr get-login-password | cosign login --username AWS --password-stdin "${img%%/*}" >/dev/null 2>&1 || true
      if [ ${#cand} = 40 ] && cosign verify "$img" --certificate-oidc-issuer https://token.actions.githubusercontent.com \
           --certificate-identity "https://github.com/kairosswap/protocol/.github/workflows/indexer-standby.yml@refs/heads/dev" \
           --certificate-github-workflow-sha "$cand" >/dev/null 2>&1; then sha=$cand; say "   $color: $digest_in_td is signed for ${cand:0:8} (cosign)"
      else say "   $color: cannot prove a commit for $digest_in_td (candidate '${cand:0:8}' failed signature verification) — not recording"; continue; fi ;;
    *)
      # Pre-blue/green tag-pinned image (dev-/prod-<sha>): the tag is the only source; these images
      # were built by the retired per-environment workflows and are replaced by the first rendered deploy.
      sha=$(printf '%s' "$img" | sed -E 's/.*:(dev|prod)-([0-9a-f]{40})$/\2/')
      [ ${#sha} = 40 ] || { say "   $color: cannot parse a commit from image tag ${img##*/}"; continue; } ;;
  esac
  cur=$(aws ssm get-parameter --name "$SSM_PREFIX/$color/sha" --query Parameter.Value --output text 2>/dev/null || echo "<unset>")
  say "   $color ($svc, ${td##*/}) runs ${sha:0:8}; $SSM_PREFIX/$color/sha currently: $cur"
  [ "$cur" = "$sha" ] || run aws ssm put-parameter --name "$SSM_PREFIX/$color/sha" --type String --overwrite --value "$sha"
  [ "$color" = "$LIVE" ] || continue
  # Release record for the LIVE colour: exact digest + task definition revision from the settled
  # service (settled-digest.sh also refuses if ECS Exec is on or a task carries overrides).
  tg_arn=$(aws elbv2 describe-target-groups --names "$(j "['colors']['$color']['targetGroup']")" --query "TargetGroups[0].TargetGroupArn" --output text)
  if ! settled=$(bash "$HERE/settled-digest.sh" "$CLUSTER" "$svc" "$tg_arn"); then say "   $color: not recording a release record (see above); rerun when settled"; continue; fi
  read -r digest taskdef <<<"$settled"
  for kv in "color=$color" "sha=$sha" "digest=$digest" "taskdef=$taskdef"; do
    k=${kv%%=*}; v=${kv#*=}
    have=$(aws ssm get-parameter --name "$SSM_PREFIX/release/$k" --query Parameter.Value --output text 2>/dev/null || echo "<unset>")
    if [ "$have" = "$v" ]; then say "   release/$k already $v"; else say "   release/$k: $have -> $v"; run aws ssm put-parameter --name "$SSM_PREFIX/release/$k" --type String --overwrite --value "$v"; fi
  done
done
# Every secret key the template references must exist in each colour's secret BEFORE a rendered
# task definition is registered, or ECS fails the replacement task (ResourceInitializationError)
# — on the standby only, but it would block the pipeline. Key NAMES only are read here.
for color in blue green; do
  env=$(j "['colors']['$color']['env']")
  want=$(python3 -c "import json,re; t=open('$HERE/taskdef.template.json').read(); print(' '.join(sorted(set(re.findall(r'secret:kairos/indexer/\\\$\\{ENV\\}:([A-Z0-9_]+)::', t)))))")
  have=$(aws secretsmanager get-secret-value --secret-id "kairos/indexer/$env" --query SecretString --output text 2>/dev/null | python3 -c 'import json,sys; print(" ".join(sorted(json.load(sys.stdin).keys())))' 2>/dev/null || echo "")
  missing=""; for k in $want; do case " $have " in *" $k "*) ;; *) missing="$missing $k" ;; esac; done
  if [ -n "$missing" ]; then say "   $color: secret kairos/indexer/$env is MISSING keys:$missing — add them before the next standby deploy"; [ "$APPLY" = "--apply" ] && exit 1; else say "   $color: secret kairos/indexer/$env carries every key the template references ($want)"; fi
done
for color in blue green; do
  svc=$(j "['colors']['$color']['service']")
  ex=$(aws ecs describe-services --cluster "$CLUSTER" --services "$svc" --query 'services[0].enableExecuteCommand' --output text)
  [ "$ex" = "True" ] && say "   note: $svc has ECS Exec enabled; promotion refuses such a service. The next standby deploy turns it off (update-service --no-enable-execute-command); the live service is not touched here."
done

say "== 2a. GitHub environment 'indexer-live' must allow deployments from main ONLY before its OIDC subject is trusted:"
say "       an environment subject (repo:...:environment:indexer-live) carries no branch, so this policy is the"
say "       only thing stopping a feature-branch workflow from assuming the deploy role through it."
command -v gh >/dev/null 2>&1 || { say "   gh is required to converge the environment policy — install it (or set Settings -> Environments -> indexer-live -> Deployment branches = Selected branches: main) and rerun. Not touching IAM trust."; exit 1; }
ENV_API=repos/kairosswap/protocol/environments/indexer-live
if [ "$APPLY" = "--apply" ]; then
  # PUT is idempotent: creates the environment if missing and (re)asserts custom branch policies.
  gh api -X PUT "$ENV_API" --input <(echo '{"deployment_branch_policy":{"protected_branches":false,"custom_branch_policies":true}}') >/dev/null
  # Remove every policy that is not exactly the main BRANCH (a `main` TAG policy would let a tag
  # pointing at arbitrary code use the environment), then make sure main:branch exists.
  { gh api "$ENV_API/deployment-branch-policies" --jq '.branch_policies[] | "\(.id) \(.name) \(.type)"' 2>/dev/null || true; } | while read -r id name type; do
    [ -n "$id" ] || continue
    if [ "$name" = "main" ] && [ "$type" = "branch" ]; then continue; fi
    say "   removing deployment policy '$name' (type $type)"; gh api -X DELETE "$ENV_API/deployment-branch-policies/$id" >/dev/null
  done
  { gh api "$ENV_API/deployment-branch-policies" --jq '.branch_policies[] | "\(.name):\(.type)"' 2>/dev/null || true; } | grep -qx "main:branch" \
    || gh api -X POST "$ENV_API/deployment-branch-policies" -f name=main -f type=branch >/dev/null
fi
custom=$( { gh api "$ENV_API" --jq '.deployment_branch_policy.custom_branch_policies' 2>/dev/null || true; } | head -1)
allowed=$( { gh api "$ENV_API/deployment-branch-policies" --jq '.branch_policies[] | "\(.name):\(.type)"' 2>/dev/null || true; } | sort | tr '\n' ' ')
say "   custom_branch_policies=${custom:-missing} policies=[${allowed% }]"
if [ "${custom:-missing}" != "true" ] || [ "${allowed% }" != "main:branch" ]; then
  if [ "$APPLY" = "--apply" ]; then say "   environment policy could not be converged to main-only — refusing to touch IAM trust"; exit 1; else say "   (dry-run) would converge to custom_branch_policies=true allowed=[main]"; fi
fi

say "== 2b. IAM: two roles, so no workflow on dev/main can touch routing and only the main-only environment can promote"
OIDC_ARN="arn:aws:iam::${ACCOUNT}:oidc-provider/token.actions.githubusercontent.com"
ENV_SUB="repo:kairosswap/protocol:environment:indexer-live"
PROMOTE_ROLE=github-actions-indexer-promote
LB_RULE_ARNS="arn:aws:elasticloadbalancing:${REGION}:${ACCOUNT}:listener-rule/app/kairos-indexer-alb/*"
SVC_ARNS='["arn:aws:ecs:'"${REGION}"':'"${ACCOUNT}"':service/kairos-indexer/kairos-indexer-prod","arn:aws:ecs:'"${REGION}"':'"${ACCOUNT}"':service/kairos-indexer/kairos-indexer-dev"]'

# --- promote role: trusted ONLY by the indexer-live environment subject (main-only, verified in 2a)
PROMOTE_TRUST=$(cat <<JSON
{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Federated":"${OIDC_ARN}"},"Action":"sts:AssumeRoleWithWebIdentity",
 "Condition":{"StringEquals":{"token.actions.githubusercontent.com:aud":"sts.amazonaws.com","token.actions.githubusercontent.com:sub":"${ENV_SUB}"}}}]}
JSON
)
PROMOTE_POLICY=$(cat <<JSON
{"Version":"2012-10-17","Statement":[
 {"Sid":"AlbRead","Effect":"Allow","Action":["elasticloadbalancing:DescribeLoadBalancers","elasticloadbalancing:DescribeListeners","elasticloadbalancing:DescribeRules","elasticloadbalancing:DescribeTargetGroups"],"Resource":"*"},
 {"Sid":"AlbSwapHostRules","Effect":"Allow","Action":["elasticloadbalancing:ModifyRule"],"Resource":"${LB_RULE_ARNS}"},
 {"Sid":"ReleasePointerRead","Effect":"Allow","Action":["ssm:GetParameter"],"Resource":"arn:aws:ssm:${REGION}:${ACCOUNT}:parameter/kairos/indexer/*"},
 {"Sid":"ReleasePointerWrite","Effect":"Allow","Action":["ssm:PutParameter"],"Resource":["arn:aws:ssm:${REGION}:${ACCOUNT}:parameter/kairos/indexer/live","arn:aws:ssm:${REGION}:${ACCOUNT}:parameter/kairos/indexer/previous-live/*","arn:aws:ssm:${REGION}:${ACCOUNT}:parameter/kairos/indexer/release/*","arn:aws:ssm:${REGION}:${ACCOUNT}:parameter/kairos/indexer/swap-lock"]},
 {"Sid":"SwapLockRelease","Effect":"Allow","Action":["ssm:DeleteParameter"],"Resource":"arn:aws:ssm:${REGION}:${ACCOUNT}:parameter/kairos/indexer/swap-lock"},
 {"Sid":"EcsRead","Effect":"Allow","Action":["ecs:DescribeServices","ecs:DescribeTaskDefinition"],"Resource":"*"},
 {"Sid":"EcsLiveTag","Effect":"Allow","Action":["ecs:TagResource","ecs:UntagResource","ecs:ListTagsForResource"],"Resource":${SVC_ARNS}},
 {"Sid":"EcrAuth","Effect":"Allow","Action":["ecr:GetAuthorizationToken"],"Resource":"*"},
 {"Sid":"EcrPinAndVerify","Effect":"Allow","Action":["ecr:DescribeRepositories","ecr:DescribeImages","ecr:BatchGetImage","ecr:BatchCheckLayerAvailability","ecr:GetDownloadUrlForLayer","ecr:PutImage"],"Resource":"arn:aws:ecr:${REGION}:${ACCOUNT}:repository/kairos-indexer"},
 {"Sid":"EcsReadTasks","Effect":"Allow","Action":["ecs:ListTasks","ecs:DescribeTasks"],"Resource":"*"}
]}
JSON
)
if aws iam get-role --role-name "$PROMOTE_ROLE" >/dev/null 2>&1; then
  say "   $PROMOTE_ROLE exists — converging trust + policy"
  run aws iam update-assume-role-policy --role-name "$PROMOTE_ROLE" --policy-document "$PROMOTE_TRUST"
else
  say "   creating $PROMOTE_ROLE (trust: $ENV_SUB only)"
  run aws iam create-role --role-name "$PROMOTE_ROLE" --assume-role-policy-document "$PROMOTE_TRUST" --max-session-duration 14400 --tags Key=Project,Value=kairos Key=Component,Value=indexer-promote
fi
pmsd=$(aws iam get-role --role-name "$PROMOTE_ROLE" --query Role.MaxSessionDuration --output text 2>/dev/null || echo 0)
[ "$pmsd" -ge 14400 ] 2>/dev/null || run aws iam update-role --role-name "$PROMOTE_ROLE" --max-session-duration 14400
run aws iam put-role-policy --role-name "$PROMOTE_ROLE" --policy-name indexer-promote --policy-document "$PROMOTE_POLICY"

# --- per-colour ECS execution roles: secrets are injected at task start by the EXECUTION role, so
#     the role decides which database credentials a task can ever hold. One role per colour, each
#     allowed to read only its own colour's secret; the runbook refuses a task definition carrying
#     the other colour's role. The task role (what Ponder itself can call) needs no secrets at all.
for color in blue green; do
  env=$(j "['colors']['$color']['env']"); xrole="kairos-ecs-task-execution-$color"
  XTRUST='{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"ecs-tasks.amazonaws.com"},"Action":"sts:AssumeRole","Condition":{"StringEquals":{"aws:SourceAccount":"'"${ACCOUNT}"'"}}}]}'
  XPOLICY='{"Version":"2012-10-17","Statement":[{"Sid":"OwnColourSecretOnly","Effect":"Allow","Action":["secretsmanager:GetSecretValue"],"Resource":"arn:aws:secretsmanager:'"${REGION}"':'"${ACCOUNT}"':secret:kairos/indexer/'"${env}"'-*"}]}'
  if aws iam get-role --role-name "$xrole" >/dev/null 2>&1; then say "   $xrole exists — converging"; run aws iam update-assume-role-policy --role-name "$xrole" --policy-document "$XTRUST"
  else say "   creating $xrole (reads only kairos/indexer/$env)"; run aws iam create-role --role-name "$xrole" --assume-role-policy-document "$XTRUST" --tags Key=Project,Value=kairos Key=Component,Value=indexer-$color; fi
  run aws iam attach-role-policy --role-name "$xrole" --policy-arn arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy
  run aws iam put-role-policy --role-name "$xrole" --policy-name secrets-access --policy-document "$XPOLICY"
done
# strip_secrets ROLE: remove EVERY Secrets Manager grant from ROLE — each inline policy whose
# document mentions secretsmanager is deleted, each attached managed policy whose default version
# does is detached — rather than probing for one policy name (a grant added under another name
# would otherwise survive while this script reports the role as clean).
strip_secrets() {
  local role=$1 found=0 pn arn doc vid
  for pn in $(aws iam list-role-policies --role-name "$role" --query PolicyNames --output text); do
    [ "$pn" = "None" ] && continue
    doc=$(aws iam get-role-policy --role-name "$role" --policy-name "$pn" --query PolicyDocument --output json)
    if printf '%s' "$doc" | grep -qi secretsmanager; then found=1; say "   $role: removing inline policy $pn (grants secretsmanager)"; run aws iam delete-role-policy --role-name "$role" --policy-name "$pn"; fi
  done
  for arn in $(aws iam list-attached-role-policies --role-name "$role" --query 'AttachedPolicies[].PolicyArn' --output text); do
    [ "$arn" = "None" ] && continue
    vid=$(aws iam get-policy --policy-arn "$arn" --query Policy.DefaultVersionId --output text)
    doc=$(aws iam get-policy-version --policy-arn "$arn" --version-id "$vid" --query PolicyVersion.Document --output json)
    if printf '%s' "$doc" | grep -qi secretsmanager; then found=1; say "   $role: detaching managed policy $arn (grants secretsmanager)"; run aws iam detach-role-policy --role-name "$role" --policy-arn "$arn"; fi
  done
  [ $found = 1 ] || say "   $role carries no secrets grant"
}
# The task role never needs Secrets Manager (Ponder reads env only; injection is the execution
# role's job). Remove every grant so a container can never fetch the other colour's secret itself.
strip_secrets kairos-ecs-task-role
# The old shared execution role read BOTH secrets. Strip that only once no service's active
# deployment still runs a task definition that uses it (a running task never re-reads secrets,
# but a replacement task would fail to start).
in_use=""
for color in blue green; do
  svc=$(j "['colors']['$color']['service']")
  td=$(aws ecs describe-services --cluster "$CLUSTER" --services "$svc" --query "services[0].deployments[?status=='PRIMARY'] | [0].taskDefinition" --output text)
  xr=$(aws ecs describe-task-definition --task-definition "$td" --query 'taskDefinition.executionRoleArn' --output text)
  [ "${xr##*/}" = "kairos-ecs-task-execution" ] && in_use="$in_use $color"
done
if [ -n "$in_use" ]; then say "   kairos-ecs-task-execution (shared, reads both secrets) is still used by:$in_use — its secrets grant stays until those colours have been redeployed from the template"
else say "   kairos-ecs-task-execution: no colour uses it any more — removing its secrets grants"; strip_secrets kairos-ecs-task-execution; fi

# --- standby updater: the SSM Automation runbook + its role. UpdateService accepts loadBalancers
#     (a caller could attach the standby to the LIVE target group; the ECS service-linked role
#     registers the targets, so no ELB permission is needed) and IAM has no condition key for it.
#     So nothing on dev holds ecs:UpdateService at all: the deploy role may only START this runbook,
#     which forwards a task definition and fixes everything else (deploy/standby-update.automation.yaml).
UPDATER_ROLE=kairos-indexer-standby-updater
RUNBOOK=kairos-indexer-standby-update
UPDATER_TRUST='{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"ssm.amazonaws.com"},"Action":"sts:AssumeRole","Condition":{"StringEquals":{"aws:SourceAccount":"'"${ACCOUNT}"'"}}}]}'
UPDATER_POLICY=$(cat <<JSON
{"Version":"2012-10-17","Statement":[
 {"Sid":"UpdateStandbyOnly","Effect":"Allow","Action":["ecs:UpdateService"],"Resource":${SVC_ARNS},"Condition":{"StringEquals":{"aws:ResourceTag/live":"false"}}},
 {"Sid":"NeverTouchTheLiveService","Effect":"Deny","Action":["ecs:UpdateService"],"Resource":"*","Condition":{"StringEquals":{"aws:ResourceTag/live":"true"}}},
 {"Sid":"PassTaskRoles","Effect":"Allow","Action":["iam:PassRole"],"Resource":"arn:aws:iam::${ACCOUNT}:role/kairos-ecs-task-*","Condition":{"StringEquals":{"iam:PassedToService":"ecs-tasks.amazonaws.com"}}},
 {"Sid":"AssertTaskDefinitionRoles","Effect":"Allow","Action":["ecs:DescribeTaskDefinition"],"Resource":"*"}
]}
JSON
)
if aws iam get-role --role-name "$UPDATER_ROLE" >/dev/null 2>&1; then
  say "   $UPDATER_ROLE exists — converging trust + policy"; run aws iam update-assume-role-policy --role-name "$UPDATER_ROLE" --policy-document "$UPDATER_TRUST"
else
  say "   creating $UPDATER_ROLE (trust: ssm.amazonaws.com, this account only)"
  run aws iam create-role --role-name "$UPDATER_ROLE" --assume-role-policy-document "$UPDATER_TRUST" --tags Key=Project,Value=kairos Key=Component,Value=indexer-standby-updater
fi
run aws iam put-role-policy --role-name "$UPDATER_ROLE" --policy-name indexer-standby-updater --policy-document "$UPDATER_POLICY"
RUNBOOK_CONTENT=$(sed -e "s/\${ACCOUNT}/${ACCOUNT}/g" -e "s/\${REGION}/${REGION}/g" "$HERE/standby-update.automation.yaml")
if aws ssm describe-document --name "$RUNBOOK" >/dev/null 2>&1; then
  current=$(aws ssm get-document --name "$RUNBOOK" --document-format YAML --query Content --output text)
  if python3 -c "import sys,yaml; sys.exit(0 if yaml.safe_load(sys.argv[1])==yaml.safe_load(sys.argv[2]) else 1)" "$current" "$RUNBOOK_CONTENT" 2>/dev/null; then say "   runbook $RUNBOOK already as wanted"; else
    say "   runbook $RUNBOOK differs — updating to a new version and making it the default"
    if [ "$APPLY" = "--apply" ]; then
      ver=$(aws ssm update-document --name "$RUNBOOK" --content "$RUNBOOK_CONTENT" --document-format YAML --document-version '$LATEST' --query 'DocumentDescription.DocumentVersion' --output text)
      aws ssm update-document-default-version --name "$RUNBOOK" --document-version "$ver" >/dev/null
    else say "   (dry-run) aws ssm update-document --name $RUNBOOK ... && update-document-default-version"; fi
  fi
  # Superseded versions are DELETED: the deploy role is allowed to start only the \$DEFAULT version
  # (see StartStandbyRunbook below), but a version that no longer exists cannot be started by
  # anyone, whatever a future policy edit allows. (A version that is the default cannot be deleted.)
  default=$(aws ssm describe-document --name "$RUNBOOK" --query 'Document.DefaultVersion' --output text)
  for v in $(aws ssm list-document-versions --name "$RUNBOOK" --query 'DocumentVersions[].DocumentVersion' --output text); do
    [ "$v" = "$default" ] && continue
    say "   runbook $RUNBOOK: deleting superseded version $v (default is $default)"; run aws ssm delete-document --name "$RUNBOOK" --document-version "$v"
  done
else
  say "   creating runbook $RUNBOOK"
  run aws ssm create-document --name "$RUNBOOK" --document-type Automation --document-format YAML --content "$RUNBOOK_CONTENT" --tags Key=Project,Value=kairos
fi

# --- deploy role (dev + main branch subjects): standby deploys only. Explicit DENIES make this hold
#     even though its base policy is broad: it can never swap routing, move the live pointer,
#     UpdateService ANY service directly (only via the runbook above), or re-tag a service.
DEPLOY_POLICY=$(cat <<JSON
{"Version":"2012-10-17","Statement":[
 {"Sid":"AlbRead","Effect":"Allow","Action":["elasticloadbalancing:DescribeLoadBalancers","elasticloadbalancing:DescribeListeners","elasticloadbalancing:DescribeRules","elasticloadbalancing:DescribeTargetGroups"],"Resource":"*"},
 {"Sid":"StartStandbyRunbook","Effect":"Allow","Action":["ssm:StartAutomationExecution"],"Resource":["arn:aws:ssm:${REGION}:${ACCOUNT}:document/${RUNBOOK}","arn:aws:ssm:${REGION}:${ACCOUNT}:automation-definition/${RUNBOOK}:\$DEFAULT","arn:aws:ssm:${REGION}:${ACCOUNT}:automation-execution/*"]},
 {"Sid":"WatchStandbyRunbook","Effect":"Allow","Action":["ssm:GetAutomationExecution"],"Resource":"*"},
 {"Sid":"PassUpdaterToSsm","Effect":"Allow","Action":["iam:PassRole"],"Resource":"arn:aws:iam::${ACCOUNT}:role/${UPDATER_ROLE}","Condition":{"StringEquals":{"iam:PassedToService":"ssm.amazonaws.com"}}},
 {"Sid":"NeverUpdateServicesDirectly","Effect":"Deny","Action":["ecs:UpdateService","ecs:CreateService","ecs:DeleteService","ecs:RunTask","ecs:StartTask","ecs:ExecuteCommand","ecs:UpdateServicePrimaryTaskSet","ecs:CreateTaskSet"],"Resource":"*"},
 {"Sid":"ReleasePointerRead","Effect":"Allow","Action":["ssm:GetParameter"],"Resource":"arn:aws:ssm:${REGION}:${ACCOUNT}:parameter/kairos/indexer/*"},
 {"Sid":"RecordStandbySha","Effect":"Allow","Action":["ssm:PutParameter"],"Resource":["arn:aws:ssm:${REGION}:${ACCOUNT}:parameter/kairos/indexer/blue/sha","arn:aws:ssm:${REGION}:${ACCOUNT}:parameter/kairos/indexer/green/sha","arn:aws:ssm:${REGION}:${ACCOUNT}:parameter/kairos/indexer/blue/digest","arn:aws:ssm:${REGION}:${ACCOUNT}:parameter/kairos/indexer/green/digest"]},
 {"Sid":"DeployLock","Effect":"Allow","Action":["ssm:PutParameter","ssm:DeleteParameter"],"Resource":"arn:aws:ssm:${REGION}:${ACCOUNT}:parameter/kairos/indexer/deploy-lock"},
 {"Sid":"EcrDescribeForReuse","Effect":"Allow","Action":["ecr:DescribeImages","ecr:DescribeRepositories"],"Resource":"arn:aws:ecr:${REGION}:${ACCOUNT}:repository/kairos-indexer"},
 {"Sid":"NeverSwapRouting","Effect":"Deny","Action":["elasticloadbalancing:ModifyRule","elasticloadbalancing:ModifyListener","elasticloadbalancing:SetRulePriorities","elasticloadbalancing:DeleteRule","elasticloadbalancing:CreateRule"],"Resource":"*"},
 {"Sid":"NeverMoveLivePointer","Effect":"Deny","Action":["ssm:PutParameter","ssm:DeleteParameter"],"Resource":["arn:aws:ssm:${REGION}:${ACCOUNT}:parameter/kairos/indexer/live","arn:aws:ssm:${REGION}:${ACCOUNT}:parameter/kairos/indexer/previous-live/*","arn:aws:ssm:${REGION}:${ACCOUNT}:parameter/kairos/indexer/release/*","arn:aws:ssm:${REGION}:${ACCOUNT}:parameter/kairos/indexer/swap-lock"]},
 {"Sid":"NeverRetagServices","Effect":"Deny","Action":["ecs:TagResource","ecs:UntagResource"],"Resource":${SVC_ARNS}}
]}
JSON
)
run aws iam put-role-policy --role-name "$ROLE" --policy-name indexer-bluegreen --policy-document "$DEPLOY_POLICY"
# deploy role trust: branch subjects only (an earlier revision of this script added the environment subject here — remove it)
trust=$(aws iam get-role --role-name "$ROLE" --query Role.AssumeRolePolicyDocument --output json)
if printf '%s' "$trust" | grep -q "\"$ENV_SUB\""; then
  newtrust=$(printf '%s' "$trust" | python3 -c "
import json,sys; sub=sys.argv[1]; d=json.load(sys.stdin)
for st in d['Statement']:
    c=st.get('Condition',{}).get('StringEquals',{}); k='token.actions.githubusercontent.com:sub'
    if k in c:
        v=c[k] if isinstance(c[k],list) else [c[k]]; c[k]=[x for x in v if x!=sub]
print(json.dumps(d))" "$ENV_SUB")
  say "   removing $ENV_SUB from $ROLE trust (only $PROMOTE_ROLE may carry it)"
  run aws iam update-assume-role-policy --role-name "$ROLE" --policy-document "$newtrust"
else say "   $ROLE trust carries branch subjects only"; fi

say "== 2c. ECS service tags live=true|false (the deploy role is denied UpdateService on live=true)"
for color in blue green; do
  svc=$(j "['colors']['$color']['service']"); arn=$(aws ecs describe-services --cluster "$CLUSTER" --services "$svc" --query "services[0].serviceArn" --output text)
  want=$([ "$color" = "$LIVE" ] && echo true || echo false)
  have=$(aws ecs list-tags-for-resource --resource-arn "$arn" --query "tags[?key=='live'].value | [0]" --output text 2>/dev/null || echo None)
  if [ "$have" = "$want" ]; then say "   $svc live=$have"; else say "   $svc live: ${have} -> $want"; run aws ecs tag-resource --resource-arn "$arn" --tags key=live,value=$want; fi
done

say "== 3a. ECR tag immutability: promotion trusts idx-<sha> tags, and the deploy role can push images,"
say "       so a mutable repository would let a dev workflow overwrite an approved tag."
mut=$(aws ecr describe-repositories --repository-names kairos-indexer --query 'repositories[0].imageTagMutability' --output text)
if [ "$mut" = "IMMUTABLE" ]; then say "   kairos-indexer tags already IMMUTABLE"; else say "   kairos-indexer tags are $mut"; run aws ecr put-image-tag-mutability --repository-name kairos-indexer --image-tag-mutability IMMUTABLE; fi

say "== 3. ECR lifecycle: one deterministic rule set. ECR applies the FIRST matching rule by priority, so the"
say "       live-*/rollback-* pins (added at promotion) come before idx-*, and idx-* before anything broader."
WANT=$(python3 -c 'import json; print(json.dumps({"rules":[  {"rulePriority":1,"description":"Expire untagged images after 1 day","selection":{"tagStatus":"untagged","countType":"sinceImagePushed","countUnit":"days","countNumber":1},"action":{"type":"expire"}},  {"rulePriority":2,"description":"Keep the last 4 live-* images (the image a live task runs is pinned with this tag at promotion)","selection":{"tagStatus":"tagged","tagPatternList":["live-*"],"countType":"imageCountMoreThan","countNumber":4},"action":{"type":"expire"}},  {"rulePriority":3,"description":"Keep the last 4 rollback-* images (the previously live build, pinned at promotion)","selection":{"tagStatus":"tagged","tagPatternList":["rollback-*"],"countType":"imageCountMoreThan","countNumber":4},"action":{"type":"expire"}},  {"rulePriority":4,"description":"Keep last 40 idx-* images (standby builds)","selection":{"tagStatus":"tagged","tagPatternList":["idx-*"],"countType":"imageCountMoreThan","countNumber":40},"action":{"type":"expire"}},  {"rulePriority":5,"description":"Keep last 20 dev-* images (pre-blue/green tags)","selection":{"tagStatus":"tagged","tagPatternList":["dev-*"],"countType":"imageCountMoreThan","countNumber":20},"action":{"type":"expire"}},  {"rulePriority":6,"description":"Keep last 30 prod-* images (pre-blue/green tags)","selection":{"tagStatus":"tagged","tagPatternList":["prod-*"],"countType":"imageCountMoreThan","countNumber":30},"action":{"type":"expire"}},
 {"rulePriority":7,"description":"Keep last 100 cosign signature artifacts (sha256-*.sig)","selection":{"tagStatus":"tagged","tagPatternList":["sha256-*"],"countType":"imageCountMoreThan","countNumber":100},"action":{"type":"expire"}} ]}))')
cur=$(aws ecr get-lifecycle-policy --repository-name kairos-indexer --query lifecyclePolicyText --output text 2>/dev/null || echo '{}')
if python3 -c "import json,sys; a=json.loads(sys.argv[1]); b=json.loads(sys.argv[2]); sys.exit(0 if a==b else 1)" "$cur" "$WANT"; then say "   lifecycle policy already as wanted"; else
  printf '%s' "$cur" | python3 -c "import json,sys; [print('   current:',r['rulePriority'],r['description'],r['selection'].get('tagPatternList') or r['selection'].get('tagPrefixList') or r['selection']['tagStatus']) for r in json.load(sys.stdin).get('rules',[])]"
  run aws ecr put-lifecycle-policy --repository-name kairos-indexer --lifecycle-policy-text "$WANT"
fi

say "== done ($([ "$APPLY" = --apply ] && echo applied || echo dry-run)). Also add the GitHub Actions secret INDEXER_SLACK_WEBHOOK_URL for promotion announcements (optional)."
