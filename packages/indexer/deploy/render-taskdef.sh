#!/usr/bin/env bash
# render-taskdef.sh COLOR IMAGE_REF SHA -> prints the ECS task definition JSON for that colour.
#
# The task definition is a function of the repo tree (taskdef.template.json + colors.json) and
# three inputs: the colour, the image reference (registry/repo@sha256:digest) and the commit whose
# schema it indexes. There is deliberately no other input: no copying of the currently registered
# revision, no environment-specific overrides. The standby workflow registers exactly this; the
# promote workflow renders it again from main and requires the running revision to be identical
# (verify-taskdef.sh), so an entryPoint/command/env/secret/role/container change can only reach
# the live stack through a merge to main. Unknown placeholders fail the render.
set -euo pipefail
COLOR=$1; IMAGE=$2; SHA=$3
HERE="$(cd "$(dirname "$0")" && pwd)"
case "$COLOR" in blue|green) ;; *) echo "::error::colour must be blue|green (got '$COLOR')" >&2; exit 1 ;; esac
printf '%s' "$IMAGE" | grep -Eq '^[0-9]{12}\.dkr\.ecr\.[a-z0-9-]+\.amazonaws\.com/kairos-indexer@sha256:[0-9a-f]{64}$' || { echo "::error::image must be a digest-pinned kairos-indexer reference (got '$IMAGE')" >&2; exit 1; }
printf '%s' "$SHA" | grep -Eq '^[0-9a-f]{40}$' || { echo "::error::sha must be a 40-hex commit (got '$SHA')" >&2; exit 1; }
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
REGION=${AWS_REGION:-${AWS_DEFAULT_REGION:-us-east-1}}
python3 - "$HERE" "$COLOR" "$IMAGE" "$SHA" "$ACCOUNT" "$REGION" <<'PY'
import json, string, sys
here, color, image, sha, account, region = sys.argv[1:7]
cfg = json.load(open(f"{here}/colors.json"))["colors"][color]
tpl = open(f"{here}/taskdef.template.json").read()
vals = {"FAMILY": cfg["taskFamily"], "ENV": cfg["env"], "COLOR": color, "IMAGE": image, "SHA": sha,
        "SCHEMA": f"deploy_{sha[:8]}", "VIEWS_SCHEMA": "views", "ACCOUNT": account, "REGION": region}
out = string.Template(tpl).substitute(vals)  # KeyError on an unknown placeholder
print(json.dumps(json.loads(out), indent=2, sort_keys=True))
PY
