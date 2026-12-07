# Indexer releases: blue/green

Two identical, long-lived indexer stacks, **blue** and **green**, each with its own ECS service,
database and Ponder sync cache. Exactly one is **live**. The names of the underlying AWS
resources are historical (`blue` = the service once called prod, `green` = the one once called
dev); treat them as colours, not environments. The mapping lives in `deploy/colors.json`.

| Host | Routes to |
|---|---|
| `idx.kairosswap.com` | the live colour (SSM parameter `/kairos/indexer/live`) |
| `idxdev.kairosswap.com` | the standby colour |

Both hosts sit on one ALB; which colour each host reaches is an ALB host-header rule. A
release changes those two rules and nothing else.

## The flow

1. **Push to `dev`** → `indexer-standby.yml` builds `idx-<sha>`, deploys it to the **standby**
   colour on a fresh schema, waits for `/ready`, records `<sha>` in `/kairos/indexer/<colour>/sha`.
   Any backfill for a new source happens here, on the standby's own database, never on the live one.
   Test on `idxdev.kairosswap.com`.
2. **Push to `main`** (the dev→main release merge) → `indexer-promote.yml`. No build, no
   re-index. It verifies, then swaps:
   - the standby's recorded commit is an ancestor of `main` and `packages/indexer` is identical
     between the two (main never promotes indexer code it has not indexed);
   - the standby task really runs image `idx-<that sha>`;
   - the standby answers `/ready` 200 and is within a few blocks of the live stack on every chain;
   - swap the two ALB rules (`idx` → standby, `idxdev` → old live), update the pointer, verify
     `idx` is ready from the promoted stack (auto-reverts if not), announce in Slack.
3. The old live is now the standby; the next `dev` push deploys there. Until then `idxdev`
   shows the previously promoted version.

## Rollback

Actions → *Indexer — promote standby to live* → Run workflow **on `main`** → `action: rollback`.
It refuses unless the standby's settled running **task definition revision and image digest** equal
the record the last promotion wrote for the stack it demoted (`/kairos/indexer/previous-live/*`,
written by the promote role only). A revision ARN is immutable, so this binds the image, entryPoint,
env, secrets and roles in one value; if dev has been pushed since, the standby runs another revision
and a "rollback" would be a promotion in disguise. Tags play no part.
The target must be `/ready`. The current live stack is **not** inspected or required to answer: the
facts about the stack being demoted come from `/kairos/indexer/release/*` (written at its promotion),
so a crashed release can always be rolled back, and the rollback leaves exact records behind for the
next promotion or a second rollback. Seconds.

## Guarantees: nothing reaches live without an approved dev → main merge

| Path | Control |
|---|---|
| Push to `main` | Branch protection: PR with 1 approval (after the last push), CI required and up to date, no force-push/deletion, enforced for admins |
| Promote job | Runs only in the `indexer-live` environment, which allows `main` only; assumes `github-actions-indexer-promote`, trusted **solely** by that environment's OIDC subject; verifies the standby commit is an ancestor of `main` with an identical indexer tree |
| Any workflow on `dev` (or a feature branch) | Assumes `github-actions-indexer-deploy`, which is explicitly **denied** `ModifyRule`, writes to `/kairos/indexer/{live,release/*,previous-live/*}`, re-tagging either service, and **every direct `ecs:UpdateService`/`RunTask`/`ExecuteCommand`**. It may only start the SSM Automation runbook `kairos-indexer-standby-update` (`deploy/standby-update.automation.yaml`), which forwards a task definition and fixes everything else: it cannot change a service's load balancer attachment (so a standby can never be pointed at the live target group), network config or roles, always sets ECS Exec off, and its own role is denied any service tagged `live=true`. Promotion also requires each service to be attached to exactly its own colour's target group, and tags the standby `live=true` **before** re-asserting its verified revision and routing to it, so there is no window in which a dev push can alter a stack that traffic is about to reach. |
| Build provenance | The standby workflow signs each image digest keylessly (Sigstore/cosign) with its GitHub OIDC identity and pins the task definition to that digest. Promotion verifies the signature on the **running** task's digest and requires the certificate's workflow identity (`indexer-standby.yml@refs/heads/dev`) and source commit to match the recorded commit, and that `packages/indexer` **and** the standby workflow are identical between that commit and `main`. Tags name bytes; signatures prove who built them and from what. |
| Credentials | Secrets are injected by per-colour execution roles that can read only their own colour's secret; the task role has no Secrets Manager access; the standby runbook asserts the task definition's execution and task roles match the service colour before `UpdateService`. |
| Running process | Promotion also requires the standby's `/info` to report the verified commit and image digest, so the process answering on the host is the one whose task definition and image were verified. |
| Runtime configuration | The task definition is **rendered from the tree** (`deploy/taskdef.template.json` + `colors.json`, `render-taskdef.sh`), never copied from a registered revision. Promotion re-renders it from `main` for the standby's colour, verified digest and commit, and requires the running revision to be identical (`verify-taskdef.sh`): any entryPoint/command override, extra container, volume, other role, other secret reference or extra env var fails. The running tasks must carry no per-task overrides and ECS Exec must be off (`settled-digest.sh`). |
| Rollback | Bound to an immutable revision: the standby's settled running task definition ARN and digest must equal `/kairos/indexer/previous-live/{taskdef,digest}` (writable only by the promote role, or by an operator running `bluegreen-setup.sh`). No tag-based exception. |
| Humans with AWS admin | Out of scope of CI; IAM hygiene |

Setup/convergence: `deploy/bluegreen-setup.sh --apply` (idempotent) and `infra/oidc-setup.sh`.

## Guard rails

- **Don't merge indexer changes during a standby deploy.** `indexer-standby-idle.yml` keeps a
  commit status `indexer-standby-idle` on every open PR. A PR whose files would trigger a standby
  deploy (`packages/indexer/**` or the standby workflow) is *pending* (with a link to the run)
  while an "Indexer — deploy to standby" run is queued or in progress and *success* otherwise;
  any other PR is *success* immediately, since merging it deploys nothing. Refreshed when a PR is
  pushed and when a standby run starts or finishes. Dev's branch protection requires it, so the
  merge button is blocked, with the reason shown, until the deploy has finished.

- Standby deploys and promotions run in separate concurrency groups (so a dev push can never cancel a queued promotion). Exclusion is a two-lock handshake in SSM: the standby holds `/kairos/indexer/deploy-lock` for its whole run (stale after 4 h) and only starts if no swap is in progress; the promote job waits for the deploy lock to clear, takes `/kairos/indexer/swap-lock` *before* verifying and holds it through the swap (stale after 15 min), and re-checks the deploy lock after taking it. Each side re-checks the other's lock after acquiring its own, so a standby update can never overlap a verification and swap, and neither side waits on the other's *run*, so they cannot deadlock.
- Promotion flips the ECS `live` tags and verifies them; if they cannot be applied the whole swap is restored, so routing and tags never disagree.
- The `indexer-live` GitHub environment wraps the promote job. Its deployment-branch policy is
  **main only** (set by the setup script): the OIDC subject for an environment carries no branch,
  so this policy is what stops a feature-branch workflow from assuming the deploy role through it.
  Add required reviewers there if a human approval is wanted before every swap.
- `deploy/resolve-colors.sh` fails closed if the SSM pointer and the ALB disagree.
- Health-check grace is 3 h so a slow backfill on the standby finishes once instead of being
  restarted by ECS.

## Adding a contract or oracle

Oracles, funding feeds and order book governance come from `watchlist.generated.ts`: run
`pnpm indexer:watchlist` after changing `market_whitelist.ts`, `prodMarkets.config.ts` or a book
list, and it groups the sources so nothing already indexed re-fetches (`watchlist.ts` says how).

For any other contract, never append an address to an existing multi-address source: Ponder
fetches a source's whole address list from its `startBlock`, so a changed list re-fetches the
whole source (167K mainnet blocks on 2026-09-17). Add a **new source** with `startBlock` at the
contract's deploy block. With blue/green that fetch happens on the standby only, but keep it
small anyway: the indexers still share the RPC account's per-second budget with pricing and the
site until they have a rate-limited endpoint of their own.

## One-time setup (done once, idempotent)

```bash
AWS_PROFILE=kairos bash packages/indexer/deploy/bluegreen-setup.sh          # dry run
AWS_PROFILE=kairos bash packages/indexer/deploy/bluegreen-setup.sh --apply
```

Writes the live pointer, per-colour commits and the live colour's release record to SSM (derived
from the ALB and the settled services, with your credentials); converges the `indexer-live` GitHub
environment to `main` only; creates/converges the promote role, the standby-updater role and its
SSM Automation runbook, the per-colour execution roles (and strips the secrets grants from the
task role and, once no colour uses it, from the old shared execution role), and the deploy role's
deny statements; deletes superseded runbook versions (the deploy role may start only the default
version, and a deleted version cannot be started at all); tags the services `live=true|false`;
enforces ECR tag immutability and the lifecycle rules; and checks that both secrets carry every key
the task-definition template references. It never restarts a service or changes routing. Run it
before merging this pipeline and again whenever it or the template changes.
Optionally add the GitHub Actions secret `INDEXER_SLACK_WEBHOOK_URL` for announcements.

Ordering when the runbook or the template changes together (as with the per-colour roles):
apply first, then merge. Between the two, a standby deploy rendered from the OLD template fails
closed at the runbook's role assertion (rerun after the merge). Merging first would register a
task definition naming a role that does not exist yet and burn the 3 h grace budget. The old
shared execution role keeps its secrets grant until BOTH colours have been redeployed from the
new template (the next promotion, then the next dev push), after which a further `--apply`
removes it.

## What is running where: `/info`

`https://idx.kairosswap.com/info` (live) and `https://idxdev.kairosswap.com/info` (standby) answer
with the deploy identity and health of that stack: commit (`PONDER_DEPLOY_SHA`), image digest
(`PONDER_IMAGE`), colour, schema, process and ECS task start time, and per chain the indexed block
against the chain head (lag, age). HTML in a browser, JSON with `Accept: application/json`; HTTP 200
when `/ready` is 200 and every chain's newest block is under 10 minutes old, 503 otherwise, so it
can be polled as a health check. The identity values come from the task definition the pipeline
renders and verifies, and promotion additionally requires the standby's `/info` to report the
verified commit and digest before it swaps routing.

## Operational notes

- Each colour's task posts to Slack labelled with its colour (`PONDER_COLOR`); the promote
  workflow announces which colour went live. Both colours' `SLACK_WEBHOOK_URL` secrets should
  point at the same indexer channel.
- Images: the standby build is `idx-<sha>`, signed with cosign (keyless; the digest and this repo's workflow path land in the public Rekor transparency log, never source). A rerun for the same commit reuses the existing tag only if its signature verifies. Promotion additionally tags the promoted image
  `live-<colour>-<sha>` and the demoted one `rollback-<colour>-<sha>` (tags are immutable, hence
  unique). ECR keeps the last 4 of each of those regardless of how many `idx-*` builds follow, so
  a live task can always pull its image on replacement.
- **Changing env vars, secret references, CPU/memory or the health check** is a code change: edit
  `deploy/taskdef.template.json`, merge to `dev` (the standby deploys with it), then to `main`.
  Console or CLI edits to a task definition do not persist (the next standby deploy re-renders) and
  a hand-registered revision on the standby blocks promotion until a rendered one replaces it.
  Secret *values* still live in Secrets Manager (`kairos/indexer/<env>`); a value change needs a
  task restart (see below), not a template change. A **new** secret reference in the template
  needs its key present in **both** colours' secrets first (ECS fails the task otherwise);
  `bluegreen-setup.sh` checks key names and refuses to apply while one is missing.
- ECS Exec stays off on both services; the standby runbook disables it on every deploy and
  promotion refuses a service that has it on.
- Standby deploys replace the task in place (`minimumHealthyPercent=0`, set by the runbook), so a
  rerun for the same commit — same `deploy_<sha>` schema — no longer deadlocks on Ponder's
  heartbeat lock. The standby carries no traffic, so the brief gap is free.
- The swap is all-or-nothing **including on cancellation**: the mutation sequence is guarded by a
  state file and an EXIT trap that runs `deploy/restore-routing.sh`, and an always-run step
  re-reads the state file in case the runner killed the trap. After the swap is committed nothing
  is undone; a failed record write fails the run and says to rerun `bluegreen-setup.sh --apply`.
- Locks: `/kairos/indexer/deploy-lock` (standby) and `swap-lock` (promotion) carry `at=<epoch>`;
  a lock is honoured only with a numeric, non-future timestamp younger than 4 h / 15 min, so a
  stale or bogus lock can never hold a promotion or rollback hostage.
- **Data plane:** both colours' databases live on one RDS instance, each with its own user
  (`indexer_dev` / `indexer_prod`, carried by that colour's secret). What decides which
  credentials a task can hold is its ECS **execution** role (it injects the secrets at start):
  `kairos-ecs-task-execution-blue` may read only `kairos/indexer/prod`, `-green` only
  `kairos/indexer/dev`, the task role reads no secrets at all, and the standby runbook refuses a
  task definition whose execution or task role is not the service colour's own. A standby task can
  therefore never hold the live colour's database credentials, whatever a dev push registers.
  Complementary, still to do: PostgreSQL grants CONNECT on every database to PUBLIC by default, so
  `indexer_dev` can still *open* the live database (no rights inside it); as the master user:
  `REVOKE CONNECT ON DATABASE kairos_indexer_prod FROM PUBLIC; GRANT CONNECT ON DATABASE
  kairos_indexer_prod TO indexer_prod;` and the same for `_dev`/`indexer_dev`.
- `ponder db prune` per database still applies (old `deploy_*` schemas are not auto-pruned).
- Same-schema restarts of the **live** task (e.g. after a secret value change) still need
  stop-then-start with operator credentials: Ponder holds a heartbeat lock on its schema and a
  rolling replacement deadlocks on it. (The standby is replaced in place by the runbook.)
