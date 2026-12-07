#!/usr/bin/env bash
# settled-digest.sh CLUSTER SERVICE TARGET_GROUP_ARN -> prints "<image digest> <task definition arn>"
# for SERVICE, after requiring: the service is attached to exactly ONE load balancer target group,
# TARGET_GROUP_ARN (its own colour's), on container ponder:42069 — a service attached to the other
# colour's group would feed traffic meant for that colour; exactly one ECS deployment (PRIMARY,
# rolloutState COMPLETED, running == desired == 1); every running task on that deployment's task
# definition, with one common image digest and no per-task overrides (a task started with a
# command/environment override is not what its task definition says it is); and ECS Exec disabled
# on the service (an exec session could alter files inside a verified container). Anything else
# exits non-zero with a reason on stderr. A standby run cancelled mid-rollout releases its lock
# while ECS keeps replacing the task; nothing must be verified or recorded until that has settled.
set -euo pipefail
CLUSTER=$1; SVC=$2; TG_ARN=$3
svc=$(aws ecs describe-services --cluster "$CLUSTER" --services "$SVC" --query 'services[0]' --output json)
[ "$svc" != "null" ] && [ -n "$svc" ] || { echo "::error::service $SVC not found in $CLUSTER" >&2; exit 1; }
python3 - "$SVC" "$TG_ARN" "$svc" <<'PY'
import json, sys
svc, tg = sys.argv[1], sys.argv[2]
s = json.loads(sys.argv[3])
lbs = s.get("loadBalancers") or []
want = [{"targetGroupArn": tg, "containerName": "ponder", "containerPort": 42069}]
if [{k: lb.get(k) for k in ("targetGroupArn", "containerName", "containerPort")} for lb in lbs] != want:
    print(f"::error::{svc} load balancer attachment is {lbs}, expected exactly its own target group {tg} on ponder:42069", file=sys.stderr); sys.exit(1)
PY
read -r n exec_enabled <<<"$(printf '%s' "$svc" | python3 -c 'import json,sys; s=json.load(sys.stdin); print(len(s.get("deployments",[])), str(s.get("enableExecuteCommand", False)).lower())')"
[ "$exec_enabled" = "false" ] || { echo "::error::$SVC has ECS Exec enabled; a verified container must not be reachable for interactive modification" >&2; exit 1; }
[ "$n" = "1" ] || { echo "::error::$SVC has $n deployments in flight; wait for ECS to settle" >&2; exit 1; }
read -r rollout running desired td <<<"$(printf '%s' "$svc" | python3 -c 'import json,sys; d=json.load(sys.stdin)["deployments"][0]; print(d.get("rolloutState"), d.get("runningCount"), d.get("desiredCount"), d.get("taskDefinition"))')"
[ "$rollout" = "COMPLETED" ] && [ "$running" = "1" ] && [ "$desired" = "1" ] || { echo "::error::$SVC deployment not settled (rollout=$rollout running=$running/$desired)" >&2; exit 1; }
tasks=$(aws ecs list-tasks --cluster "$CLUSTER" --service-name "$SVC" --desired-status RUNNING --query 'taskArns' --output text)
[ -n "$tasks" ] && [ "$tasks" != "None" ] || { echo "::error::no running tasks on $SVC" >&2; exit 1; }
tasks_json=$(aws ecs describe-tasks --cluster "$CLUSTER" --tasks $tasks --query 'tasks' --output json)
python3 - "$td" "$SVC" "$tasks_json" <<'PY'
import json, sys
td, svc = sys.argv[1], sys.argv[2]
tasks = json.loads(sys.argv[3])
digests = set()
for t in tasks:
    if t.get("taskDefinitionArn") != td:
        print(f"::error::a running task on {svc} is not on the settled task definition {td}", file=sys.stderr); sys.exit(1)
    ov = t.get("overrides") or {}
    # ECS reports empty override lists (e.g. inferenceAcceleratorOverrides: []) on every task;
    # only a NON-EMPTY override (command, environment, cpu/memory, roles...) is a real override.
    extra = {k for k, v in ov.items() if k != "containerOverrides" and v} \
          | {k for c in ov.get("containerOverrides", []) for k, v in c.items() if k != "name" and v}
    if extra:
        print(f"::error::a running task on {svc} carries runtime overrides {sorted(extra)}; it is not what its task definition declares", file=sys.stderr); sys.exit(1)
    cs = t.get("containers") or []
    if len(cs) != 1:
        print(f"::error::a running task on {svc} has {len(cs)} containers, expected 1", file=sys.stderr); sys.exit(1)
    digests.add(cs[0].get("imageDigest") or "")
if len(digests) != 1 or "" in digests:
    print(f"::error::running tasks on {svc} report different or missing image digests", file=sys.stderr); sys.exit(1)
print(f"{digests.pop()} {td}")
PY
