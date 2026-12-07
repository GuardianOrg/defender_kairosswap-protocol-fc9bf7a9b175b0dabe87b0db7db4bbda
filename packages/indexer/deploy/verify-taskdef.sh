#!/usr/bin/env bash
# verify-taskdef.sh COLOR DIGEST SHA TASKDEF_ARN
# Renders the task definition this repo tree says COLOR must run for image DIGEST at commit SHA,
# fetches the registered revision TASKDEF_ARN, and requires them to be identical after canonical
# normalisation (read-only fields ECS adds on describe are dropped; null / false / empty values and
# a zero container cpu are dropped on both sides — every ECS boolean defaults to false, so absent
# and false are the same configuration; environment and secrets are order-insensitive).
# ANY other difference — an entryPoint or command, an extra container, a volume, another task or
# execution role, a different secret, an extra environment variable — fails. This is what binds a
# promotion to a trusted runtime configuration and not only to a signed image.
set -euo pipefail
COLOR=$1; DIGEST=$2; SHA=$3; TD_ARN=$4
HERE="$(cd "$(dirname "$0")" && pwd)"
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
REGION=${AWS_REGION:-${AWS_DEFAULT_REGION:-us-east-1}}
IMAGE="$ACCOUNT.dkr.ecr.$REGION.amazonaws.com/kairos-indexer@$DIGEST"
expected=$(bash "$HERE/render-taskdef.sh" "$COLOR" "$IMAGE" "$SHA")
actual=$(aws ecs describe-task-definition --task-definition "$TD_ARN" --query 'taskDefinition' --output json)
python3 - "$expected" "$actual" "$TD_ARN" <<'PY'
import difflib, json, sys
exp, act, arn = json.loads(sys.argv[1]), json.loads(sys.argv[2]), sys.argv[3]
READ_ONLY = {"taskDefinitionArn", "revision", "status", "requiresAttributes", "compatibilities",
             "registeredAt", "registeredBy", "deregisteredAt"}
def canon(v, key=None):
    if isinstance(v, dict):
        out = {}
        for k, x in v.items():
            if k in READ_ONLY: continue
            if k == "cpu" and x == 0: continue           # container-level cpu defaults to 0 on describe
            c = canon(x, k)
            if c is None or c is False or c == [] or c == {}: continue   # absent == default (false/empty)
            out[k] = c
        return out
    if isinstance(v, list):
        items = [canon(x) for x in v]
        if key in ("environment", "secrets"):
            items.sort(key=lambda e: json.dumps(e, sort_keys=True))
        return items
    return v
e, a = canon(exp), canon(act)
if e == a:
    c = a["containerDefinitions"]
    print(f"task definition ok: {arn} is exactly the release-controlled configuration "
          f"({len(c)} container, no entryPoint/command override, roles + secrets + env as in taskdef.template.json)")
    sys.exit(0)
print(f"::error::registered task definition {arn} differs from the configuration this tree defines (expected -> actual):")
for line in difflib.unified_diff(json.dumps(e, indent=1, sort_keys=True).splitlines(),
                                 json.dumps(a, indent=1, sort_keys=True).splitlines(),
                                 "expected", "actual", lineterm="", n=2):
    print(line)
sys.exit(1)
PY
