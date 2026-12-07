#!/usr/bin/env bash
#
# rotate-rpc-urls.sh — rotate the QuickNode (or any) RPC URLs across every
# Kairos consumer from a single gitignored JSON file.
#
# Reads infra/rpc-urls.json (override with --file). Plain JSON, parsed with jq
# and NEVER sourced (so a stray line can't execute code), and gitignored so it
# is never committed. It defines the three canonical URLs:
#
#   {
#     "RPC_URL_BASE":    "https://....base-mainnet.quiknode.pro/<key>/",
#     "RPC_URL_MAINNET": "https://....ethereum-mainnet.quiknode.pro/<key>/",
#     "RPC_URL_SEPOLIA": "https://....ethereum-sepolia.quiknode.pro/<key>/"
#   }
#
# Where each URL lands (one set of URLs applied to both dev and prod):
#
#   Consumer                         Store                                  Keys
#   ───────────────────────────────────────────────────────────────────────────────────────
#   crank_oracles / pricing_oracle / kairos/lambda/crank-oracles/{env}      ETH_NODE_URL_{BASE,MAINNET,SEPOLIA}
#     pricing_oracle_victory
#   get_swap_market_data             kairos/lambda/swap-market-data/{env}   ETH_NODE_URL_{BASE,MAINNET,SEPOLIA}
#   keeper                           kairos/lambda/keeper/{env}             ETH_NODE_URL_{BASE,MAINNET,SEPOLIA}
#   indexer (Ponder/ECS)             kairos/indexer/{env}                   PONDER_RPC_URL_{BASE,MAINNET,SEPOLIA}
#   frontend (/api/rpc proxy)        Amplify app "protocol" env vars        RPC_URL_{BASE,MAINNET,SEPOLIA}
#
# The script NEVER echoes URL values, and passes secret-bearing payloads to the
# AWS CLI via chmod-600 temp files (file://...) rather than argv, so the URLs are
# not exposed in process listings. It is dry-run by default — pass --apply to
# write. Secret updates merge into the existing JSON (all other keys preserved).
#
# Usage:
#   infra/rotate-rpc-urls.sh [options]
#     --apply               Actually write (default: dry-run, prints what it would do)
#     --env dev|prod|all    Which environments' secrets to touch (default: all)
#     --file PATH           Read URLs from PATH (default: infra/rpc-urls.json)
#     --no-secrets          Skip Secrets Manager updates
#     --no-amplify          Skip the Amplify env-var update
#     --rollout             Roll consumers after updating: force a new ECS
#                           deployment (and inject PONDER_RPC_URL_MAINNET into the
#                           indexer task def if missing). Lambdas pick up new
#                           values on their next cold start.
#     --amplify-branch NAME With --rollout, start an Amplify release job on NAME
#     --redeploy-all-branches  Start an Amplify release job on every branch
#                           (main, dev, beta) so SSR picks up the new env vars
#     -h, --help
#
set -euo pipefail

PROFILE="kairos"
REGION="us-east-1"
AMPLIFY_APP_ID="dsw6rhkguxqza"   # Amplify app "protocol"
AMPLIFY_BRANCHES=(main dev beta) # branches redeployed by --redeploy-all-branches
ECS_CLUSTER="kairos-indexer"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
URLS_FILE="${SCRIPT_DIR}/rpc-urls.json"
TARGET_ENVS=(dev prod)
APPLY=0
DO_SECRETS=1
DO_AMPLIFY=1
DO_ROLLOUT=0
DO_REDEPLOY_BRANCHES=0
AMPLIFY_BRANCH=""

LAMBDA_SECRET_NAMES=(crank-oracles swap-market-data keeper)

# ── colors ──────────────────────────────────────────────────────────────────
if [ -t 1 ]; then R='\033[0;31m'; G='\033[0;32m'; Y='\033[0;33m'; B='\033[0;34m'; N='\033[0m'; else R= G= Y= B= N=; fi
ok()   { echo -e "${G}✓${N} $*"; }
info() { echo -e "${B}•${N} $*"; }
warn() { echo -e "${Y}!${N} $*"; }
die()  { echo -e "${R}✗ $*${N}" >&2; exit 1; }

# Secret-bearing payloads go through files in a private 0700 temp dir (file://),
# never argv, so RPC URLs can't leak via `ps`/process audit logs. The whole dir
# is removed on exit — and because it's created here in the parent shell, the
# trap still cleans up files that secure_tmp writes from inside a $(...) subshell.
WORKDIR=$(mktemp -d "${TMPDIR:-/tmp}/rotate-rpc.XXXXXX"); chmod 700 "$WORKDIR"
trap 'rm -rf "$WORKDIR"' EXIT
secure_tmp() { # secure_tmp "<content>" -> prints path to a file (in WORKDIR) holding it
  local f; f=$(mktemp "$WORKDIR/payload.XXXXXX")
  printf '%s' "$1" >"$f"; printf '%s' "$f"
}

# ── args ────────────────────────────────────────────────────────────────────
while [ $# -gt 0 ]; do
  case "$1" in
    --apply) APPLY=1 ;;
    --env) shift; case "$1" in dev) TARGET_ENVS=(dev);; prod) TARGET_ENVS=(prod);; all) TARGET_ENVS=(dev prod);; *) die "--env must be dev|prod|all";; esac ;;
    --file|--env-file) shift; URLS_FILE="$1" ;;
    --no-secrets) DO_SECRETS=0 ;;
    --no-amplify) DO_AMPLIFY=0 ;;
    --rollout) DO_ROLLOUT=1 ;;
    --redeploy-all-branches) DO_REDEPLOY_BRANCHES=1 ;;
    --amplify-branch) shift; AMPLIFY_BRANCH="$1" ;;
    -h|--help) sed -n '2,/^set -euo/p' "$0" | sed 's/^# \{0,1\}//; s/^#//'; exit 0 ;;
    *) die "unknown option: $1 (try --help)" ;;
  esac
  shift
done

command -v aws >/dev/null || die "aws CLI not found"
command -v jq  >/dev/null || die "jq not found"

# ── load + validate URLs (pure JSON, parsed with jq — never sourced) ─────────
[ -f "$URLS_FILE" ] || die "urls file not found: $URLS_FILE (copy infra/rpc-urls.example.json → infra/rpc-urls.json and fill in the URLs)"
jq -e . "$URLS_FILE" >/dev/null 2>&1 || die "$URLS_FILE is not valid JSON"
RPC_URL_BASE=$(jq -r '.RPC_URL_BASE // empty' "$URLS_FILE")
RPC_URL_MAINNET=$(jq -r '.RPC_URL_MAINNET // empty' "$URLS_FILE")
RPC_URL_SEPOLIA=$(jq -r '.RPC_URL_SEPOLIA // empty' "$URLS_FILE")
for v in RPC_URL_BASE RPC_URL_MAINNET RPC_URL_SEPOLIA; do
  [ -n "${!v:-}" ] || die "$v is missing or empty in $URLS_FILE"
  case "${!v}" in https://*) ;; *) die "$v must be an https:// URL" ;; esac
done

[ "$APPLY" -eq 1 ] || warn "DRY RUN — no changes will be written. Re-run with --apply to commit."
info "urls file:    $URLS_FILE"
info "environments: ${TARGET_ENVS[*]}"
echo

# ── Secrets Manager: merge the relevant keys, preserving all others ──────────
patch_secret() {
  local sid="$1" prefix="$2"
  if ! aws secretsmanager describe-secret --secret-id "$sid" --profile "$PROFILE" --region "$REGION" >/dev/null 2>&1; then
    warn "secret not found, skipping: $sid"; return 0
  fi
  if [ "$APPLY" -eq 0 ]; then
    info "[dry-run] would set ${prefix}_{BASE,MAINNET,SEPOLIA} in $sid"; return 0
  fi
  local current updated ver
  current=$(aws secretsmanager get-secret-value --secret-id "$sid" \
            --query SecretString --output text --profile "$PROFILE" --region "$REGION")
  # URL values are read by jq from the urls file (--slurpfile), never passed on
  # the jq command line; only the non-secret key prefix goes via --arg.
  updated=$(jq -c \
    --arg p "$prefix" --slurpfile u "$URLS_FILE" \
    '. + {($p+"_BASE"): $u[0].RPC_URL_BASE, ($p+"_MAINNET"): $u[0].RPC_URL_MAINNET, ($p+"_SEPOLIA"): $u[0].RPC_URL_SEPOLIA}' <<<"$current")
  ver=$(aws secretsmanager put-secret-value --secret-id "$sid" \
        --secret-string "file://$(secure_tmp "$updated")" \
        --query VersionId --output text --profile "$PROFILE" --region "$REGION")
  ok "updated $sid  (${prefix}_*, version ${ver:0:8})"
}

if [ "$DO_SECRETS" -eq 1 ]; then
  echo "── Secrets Manager ───────────────────────────────────────────"
  for env in "${TARGET_ENVS[@]}"; do
    for name in "${LAMBDA_SECRET_NAMES[@]}"; do
      patch_secret "kairos/lambda/${name}/${env}" "ETH_NODE_URL"
    done
    patch_secret "kairos/indexer/${env}" "PONDER_RPC_URL"
  done
  echo
fi

# ── Amplify: merge app-level env vars (one set serves all branches) ──────────
if [ "$DO_AMPLIFY" -eq 1 ]; then
  echo "── Amplify (app: protocol / $AMPLIFY_APP_ID) ─────────────────"
  if [ "$APPLY" -eq 0 ]; then
    info "[dry-run] would set RPC_URL_{BASE,MAINNET,SEPOLIA} on the Amplify app"
  else
    current=$(aws amplify get-app --app-id "$AMPLIFY_APP_ID" \
              --query 'app.environmentVariables' --output json --profile "$PROFILE" --region "$REGION")
    updated=$(jq -c --slurpfile u "$URLS_FILE" \
      '. + {RPC_URL_BASE: $u[0].RPC_URL_BASE, RPC_URL_MAINNET: $u[0].RPC_URL_MAINNET, RPC_URL_SEPOLIA: $u[0].RPC_URL_SEPOLIA}' <<<"${current:-\{\}}")
    aws amplify update-app --app-id "$AMPLIFY_APP_ID" \
      --environment-variables "file://$(secure_tmp "$updated")" \
      --profile "$PROFILE" --region "$REGION" >/dev/null
    ok "updated Amplify app env (a redeploy is required to pick it up — use --amplify-branch with --rollout)"
  fi
  echo
fi

# ── Rollout ──────────────────────────────────────────────────────────────────
# Indexer: ensure PONDER_RPC_URL_MAINNET is injected into the live task def
# (derived from the existing _BASE secret entry), then force a new deployment so
# rotated secret values are re-read at task start.
rollout_indexer() {
  local env="$1" family="kairos-indexer-${env}" service="kairos-indexer-${env}"
  local td new_td new_arn
  if ! td=$(aws ecs describe-task-definition --task-definition "$family" \
            --query 'taskDefinition' --output json --profile "$PROFILE" --region "$REGION" 2>/dev/null); then
    warn "no task definition $family — skipping indexer rollout for $env"; return 0
  fi
  if [ "$APPLY" -eq 0 ]; then
    info "[dry-run] would ensure PONDER_RPC_URL_MAINNET injection + force new deployment on $service"
    return 0
  fi
  # Add the mainnet secret entry if absent, reusing the _BASE entry's secret ARN.
  new_td=$(jq \
    '.containerDefinitions[0].secrets as $s
     | ($s[] | select(.name=="PONDER_RPC_URL_BASE") | .valueFrom) as $baseArn
     | if any($s[]; .name=="PONDER_RPC_URL_MAINNET") then .
       else .containerDefinitions[0].secrets += [{
         name: "PONDER_RPC_URL_MAINNET",
         valueFrom: ($baseArn | sub("PONDER_RPC_URL_BASE::$"; "PONDER_RPC_URL_MAINNET::"))
       }] end
     | del(.taskDefinitionArn, .revision, .status, .requiresAttributes,
           .compatibilities, .registeredAt, .registeredBy)' <<<"$td")
  new_arn=$(aws ecs register-task-definition --cli-input-json "file://$(secure_tmp "$new_td")" \
            --query 'taskDefinition.taskDefinitionArn' --output text --profile "$PROFILE" --region "$REGION")
  aws ecs update-service --cluster "$ECS_CLUSTER" --service "$service" \
    --task-definition "$new_arn" --force-new-deployment \
    --profile "$PROFILE" --region "$REGION" >/dev/null
  ok "indexer $env: registered ${new_arn##*/}, forced new deployment"
}

if [ "$DO_ROLLOUT" -eq 1 ]; then
  echo "── Rollout ───────────────────────────────────────────────────"
  for env in "${TARGET_ENVS[@]}"; do rollout_indexer "$env"; done
  warn "Lambdas re-read secrets on their next cold start — no redeploy issued. Invoke them or update config to force-refresh sooner."
  if [ -n "$AMPLIFY_BRANCH" ]; then
    if [ "$APPLY" -eq 0 ]; then
      info "[dry-run] would start Amplify release job on branch '$AMPLIFY_BRANCH'"
    else
      job=$(aws amplify start-job --app-id "$AMPLIFY_APP_ID" --branch-name "$AMPLIFY_BRANCH" \
            --job-type RELEASE --query 'jobSummary.jobId' --output text --profile "$PROFILE" --region "$REGION")
      ok "started Amplify release job $job on '$AMPLIFY_BRANCH'"
    fi
  elif [ "$DO_REDEPLOY_BRANCHES" -eq 0 ]; then
    warn "No --amplify-branch / --redeploy-all-branches given; trigger a frontend redeploy manually so the new env vars take effect."
  fi
  echo
fi

# ── Redeploy every Amplify branch (one RELEASE job each) ──────────────────────
if [ "$DO_REDEPLOY_BRANCHES" -eq 1 ]; then
  echo "── Amplify redeploy (branches: ${AMPLIFY_BRANCHES[*]}) ────────"
  for br in "${AMPLIFY_BRANCHES[@]}"; do
    if [ "$APPLY" -eq 0 ]; then
      info "[dry-run] would start Amplify release job on '$br'"
    else
      job=$(aws amplify start-job --app-id "$AMPLIFY_APP_ID" --branch-name "$br" \
            --job-type RELEASE --query 'jobSummary.jobId' --output text --profile "$PROFILE" --region "$REGION")
      ok "started Amplify release job $job on '$br'"
    fi
  done
  echo
fi

ok "Done.${APPLY:+}"
[ "$APPLY" -eq 1 ] || echo -e "${Y}(dry run — nothing was written)${N}"
