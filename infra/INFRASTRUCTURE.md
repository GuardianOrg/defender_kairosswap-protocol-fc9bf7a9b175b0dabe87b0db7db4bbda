# KairosSwap Infrastructure

> Region `us-east-1` | Profile `kairos`
>
> Last updated: 2026-04-09

## Architecture Overview

```
                              GitHub (kairosswap/protocol)
                              ├── push to dev/main
                              │
             ┌────────────────┼────────────────┐
             │                │                │
        API Workflow    Indexer Workflow    Lint Workflow
        (OIDC auth)      (OIDC auth)       (no secrets)
             │                │
             ▼                ▼
        ┌─────────┐    ┌──────────┐
        │   S3    │    │   ECR    │
        │ (EB zip)│    │ (Docker) │
        └────┬────┘    └────┬─────┘
             │              │
             ▼              ▼
     ┌──────────────┐  ┌──────────────────┐
     │ Elastic      │  │ ECS Fargate      │
     │ Beanstalk    │  │ Cluster          │
     │              │  │                  │
     │ ┌──────────┐ │  │ ┌──────────────┐ │
     │ │ API Dev  │ │  │ │ Indexer Dev  │ │
     │ │ (t3.micro│ │  │ │ (0.5vCPU/1GB)│ │
     │ └──────────┘ │  │ └──────────────┘ │
     │ ┌──────────┐ │  │ ┌──────────────┐ │
     │ │ API Prod │ │  │ │ Indexer Prod │ │
     │ │ (t3.micro│ │  │ │ (0.5vCPU/1GB)│ │
     │ └──────────┘ │  │ └──────────────┘ │
     └──────┬───────┘  └────────┬─────────┘
            │                   │
            ▼                   ▼
     ┌──────────────┐  ┌──────────────────┐
     │ RDS MySQL    │  │ RDS PostgreSQL   │
     │ kairosdb01   │  │ kairos-indexer-pg│
     │ (db.t3.small)│  │ (db.t4g.micro)  │
     └──────────────┘  └─────────────────-┘
```

## Deploy Pipelines

### API (Express → Elastic Beanstalk)

```
Push to dev or main (packages/api/**)
  │
  ├─ Build TypeScript, create zip
  ├─ OIDC → assume github-actions-api-deploy role
  ├─ Upload zip to S3 (elasticbeanstalk-us-east-1-*)
  ├─ Create EB application version
  └─ Update EB environment
      ├─ Dev: kairos-api-dev-si (single instance)
      └─ Prod: kairos-api-prod (ALB + auto-scaling)
```

**IAM Role:** `github-actions-api-deploy`
- EB: CreateApplicationVersion, UpdateEnvironment, Describe*
- S3: Full access to EB bucket only
- CloudFormation: Describe/Update on `awseb-*` stacks
- EC2: Describe only
- AutoScaling: Describe + Suspend/ResumeProcesses (EB pauses the ASG during a deploy)
- ELB: DescribeTargetGroups/DescribeTargetHealth, plus Register/DeregisterTargets on
  `awseb-*` target groups only. Prod uses a Rolling deployment policy, and EB runs the
  batch rotation with the deploying role's credentials, so without these every prod
  deploy fails at "Batch 1" with an `elasticloadbalancing` AccessDenied (2026-09-09 →
  2026-09-22 incident: prod silently stayed on a stale build for two weeks)

### Indexer (Ponder → ECS Fargate)

```
Push to dev or main (packages/indexer/**)
  │
  ├─ OIDC → assume github-actions-indexer-deploy role
  ├─ Build Docker image
  ├─ Push to ECR (kairos-indexer)
  ├─ Register new ECS task definition
  ├─ Update ECS service (force new deployment)
  └─ Wait for service stability
      ├─ Dev: kairos-indexer-dev
      └─ Prod: kairos-indexer-prod
```

**IAM Role:** `github-actions-indexer-deploy`
- ECR: Push images to `kairos-indexer` repo
- ECS: UpdateService, RegisterTaskDefinition, Describe*
- IAM: PassRole for `kairos-ecs-task-*` roles

### Lambda Functions (Manual deploy — no CI/CD)

```
Run deploy script locally (packages/lambdas/*/deploy/)
  │
  ├─ Requires local AWS credentials (not in CI/CD)
  ├─ Build + zip (or Docker image for pricing_oracle)
  ├─ Upload to S3 or ECR
  ├─ Create/update Lambda function
  └─ Create/update EventBridge schedule
```

## Network Architecture

```
Internet
  │
  ├─── api.kairosswap.com ──────► EB ALB (awseb--AWSEB-*)
  │    (HTTPS only, TLS 1.2+)      ├─► API Prod (EC2 t3.micro)
  │    HTTP → 301 redirect          └─► [Auto-scaling group]
  │
  ├─── idxdev.kairosswap.com ──► Indexer ALB (kairos-indexer-alb)
  │    (HTTPS only, TLS 1.3)       └─► ECS Fargate (kairos-indexer-dev)
  │
  └─── idx.kairosswap.com ─────► Indexer ALB (same ALB, host routing)
       (HTTPS only, TLS 1.3)       └─► ECS Fargate (kairos-indexer-prod)

WAF Protection:
  ├─ kairos-backend-waf → API ALB
  └─ kairos-indexer-waf → Indexer ALB
     Rules: IP reputation, common exploits, geo-blocking,
            method allowlist, rate limiting (1000 req/5min/IP),
            body size limits
```

## Database

| Instance | Engine | Class | Databases | Access |
|----------|--------|-------|-----------|--------|
| `kairosdb01` | MySQL 8.4 | db.t3.small | `kairos_db` | EB instances, Multi-AZ |
| `kairos-indexer-pg` | PostgreSQL 16 | db.t4g.micro | `kairos_indexer_dev`, `kairos_indexer_prod` | ECS tasks only |

**Indexer DB Users:**
- `indexer_dev` — owns all tables in `kairos_indexer_dev`
- `indexer_prod` — owns all tables in `kairos_indexer_prod`
- `kairos_admin` — master user for admin tasks

**Security:** Both encrypted (KMS), 7-day backup retention, deletion protection enabled. Indexer Postgres is private (no public access), SSL encrypted.

## Lambda Functions

| Function | Runtime | Trigger | Secret |
|----------|---------|---------|--------|
| `dev-pricing-oracle` | Container (Node) | EventBridge (every 12h) | `kairos/lambda/crank-oracles/dev` |
| `dev-crank-oracles` | Node.js 22 | EventBridge (every 1min) | `kairos/lambda/crank-oracles/dev` |
| `dev-swap-market-data` | Node.js 22 | EventBridge (5 rules, one per timeframe, each passing `{"timeframe": ...}`) | `kairos/lambda/swap-market-data/dev` |
| `dev-viper-triage` | Node.js 22 | API Gateway HTTP API (`viper-triage-dev`), bearer-token gated in-handler | `kairos/lambda/viper_triage/dev` |

**IAM Roles:** Lambdas are split across three roles by trust level. The split exists so that
an internet-reachable handler can never reach the protocol's signing keys.

| Role | Used by | Grants |
|------|---------|--------|
| `kairos-lambda-kms-signer-role` | `dev/prod-keeper`, `dev/prod-risk-premium-oracle-*` | `kms:Sign`/`GetPublicKey` on the two signer keys, the four signer secrets, `s3:PutObject` on `kairos-victory-runs/victory_runs/*` |
| `kairos-lambda-public-role` | `dev-viper-triage` (internet-reachable) | `s3:GetObject/PutObject` on `kairos-viper/triage/<env>/*`, `secretsmanager:GetSecretValue` on its own secret only, **explicit Deny** on `kms:Sign`/`GetPublicKey`/`CreateGrant` |
| `kairos-lambda-execution-role` | `dev/prod-swap-market-data` | Secrets Manager. **No KMS.** |

**KMS signing is default-deny account-wide.** Both signer key policies
(`alias/kairos-keeper-signer-dev` → `cbaf1a0d…`, `alias/kairos-oracle-signer` → `d3df82b0…`)
carry an explicit `Deny` on `kms:Sign` and `kms:CreateGrant` for every principal whose
`aws:PrincipalArn` is not `kairos-lambda-kms-signer-role` — including account admins.
Granting `kms:Sign` in an identity policy is therefore not sufficient to sign; the key
policy must also be changed. Account root retains key *administration* (so there is no
lockout), but cannot sign.

> Adding a new lambda? Put it on `kairos-lambda-public-role` if anything on the internet can
> reach it, `kairos-lambda-execution-role` otherwise. Only add it to the signer role if it
> genuinely must sign. Never widen a signer key policy to verify a change.

## Amplify Hosting (build spec)

The root **`amplify.yml` is the build spec for every Amplify app connected to this repo** —
when it is present, Amplify ignores the build spec stored in the console for *all* of them.
It is a monorepo spec: each app builds the single `applications:` entry whose `appRoot`
matches that app's `AMPLIFY_MONOREPO_APP_ROOT`. An app whose root has no entry in the file
fails immediately with `CustomerError: Invalid monorepo spec, no matching appRoot found in
build spec` — so a new Amplify app needs an entry here, not just console settings.

| `appRoot` | App | Output |
|-----------|-----|--------|
| `packages/nextjs` | Main site (`dev.kairosswap.com` / `kairosswap.com`), Next.js SSR on Amplify compute | `.next` |
| `packages/viper` | Viper triage board (`viper.kairosswap.com`), static Preact SPA | `ui/dist` |

Env vars stay per-branch in the console. For the main site, `NEXT_PUBLIC_*` are baked into
the client bundle at build; server-only secrets (`RPC_*`, `IPINFO_TOKEN`, `TRM_API_KEY`) are
written to `.env.production` during the build phase for the SSR runtime.

## Viper Triage Board

Shared, password-gated triage board for the Viper security reviewer, live at
**`https://viper.kairosswap.com`**. Deploy scripts: `packages/lambdas/viper_triage/deploy/deploy.sh`
(backend), `infra/viper-apigateway-setup.sh` (API front door), `infra/viper-domain-setup.sh` (DNS).

- **Frontend:** static Preact SPA (`packages/viper/ui`) on Amplify app `dda1qiq2z2szc`, branch `dev`, branch **basic auth** on (gates the SPA *and* the `/data/*` findings snapshot — nothing is public). Build spec: root `amplify.yml` (`appRoot: packages/viper`). Findings ship as a committed static snapshot (`packages/viper/data/published/`, produced by `viper publish`).
- **Domain:** `viper.kairosswap.com` → Amplify (service-managed CloudFront `d233fajaukces7.cloudfront.net`), ACM cert auto-provisioned; Amplify auto-manages the Route53 records (A-alias + cert validation) in zone `kairosswap.com` since the zone is in-account.
- **Triage write API:** `dev-viper-triage` Lambda over the `kairos-viper` S3 store (conditional writes), fronted by an **API Gateway HTTP API** (`viper-triage-dev`, `https://nv1h2nt175.execute-api.us-east-1.amazonaws.com`). Per-user tokens (`kairos/lambda/viper_triage/dev` → `TOKENS` map) ride in `Authorization: Bearer` and are login + attribution; the resolver accepts only own-property keys (no prototype-chain bypass); the handler owns CORS (reflects `ALLOWED_ORIGINS`). API Gateway is used rather than a public Function URL / CloudFront-fronted URL (simpler, and it worked before the account was verified).

## Secrets

All secrets are stored in AWS Secrets Manager. No AWS credentials are stored in GitHub — CI/CD uses OIDC for AWS access. Lambda deploys are manual (local AWS profile) and have no CI/CD pipeline.

## S3 Buckets

| Bucket | Purpose | Public Access Block |
|--------|---------|-------------------|
| `elasticbeanstalk-us-east-1-*` | EB deployment artifacts | Blocked |
| `kairos-lambda-deployments` | Lambda ZIP packages | Blocked |
| `kairos-pricing-oracle` | Oracle forecast cache | Blocked |
| `kairos-viper` | Viper triage store (`triage/<env>/triage.json`, versioned) | Blocked |

## ECR Repositories

| Repository | Tag Mutability | Scan on Push | Lifecycle |
|------------|---------------|-------------|-----------|
| `kairos-indexer` | Immutable | Yes | Keep last 10, expire untagged after 1 day |
| `kairos-pricing-oracle` | Immutable | Yes | Keep last 10, expire untagged after 1 day |

## IAM

### OIDC Roles (GitHub Actions)

| Role | Trusted Repo | Permissions |
|------|-------------|-------------|
| `github-actions-api-deploy` | `kairosswap/protocol` (dev + main only) | EB deploy only |
| `github-actions-indexer-deploy` | `kairosswap/protocol` (dev + main only) | ECR push + ECS deploy only |

### Service Roles

| Role | Service | Permissions |
|------|---------|-------------|
| `kairos-ecs-task-execution-blue` / `-green` | ECS Tasks | Pull ECR images, write CloudWatch logs, read ONLY that colour's indexer secret (`kairos/indexer/prod` for blue, `/dev` for green); the standby runbook refuses a task definition with the other colour's role |
| `kairos-ecs-task-execution` | ECS Tasks | Legacy shared execution role; its secrets grant is removed by `bluegreen-setup.sh` once no colour's deployment uses it |
| `kairos-ecs-task-role` | ECS Tasks | No permissions (Ponder reads env only; secrets are injected by the execution role) |
| `kairos-lambda-execution-role` | Lambda | Secrets Manager, S3, CloudWatch (no KMS) |
| `kairos-lambda-kms-signer-role` | Lambda | KMS sign (signer keys), signer secrets, victory run archive |
| `kairos-lambda-public-role` | Lambda | Triage store + own secret; KMS signing explicitly denied |
| `kairos-eventbridge-scheduler-role` | EventBridge | Invoke specific Lambda functions |

## Monitoring & Alerts

**SNS Topic:** `kairos-alerts` → AWS Chatbot → Slack `#log-aws`

| Alarm | Condition |
|-------|-----------|
| `kairos-rds-mysql-cpu-high` | MySQL CPU > 80% for 15 min |
| `kairos-rds-mysql-storage-low` | MySQL free storage < 2 GB |
| `kairos-rds-pg-cpu-high` | Postgres CPU > 80% for 15 min |
| `kairos-rds-pg-storage-low` | Postgres free storage < 2 GB |
| `kairos-api-alb-5xx-high` | API ALB > 10 5xx errors in 10 min |
| `kairos-ecs-indexer-task-failures` | ECS indexer 0 running tasks for 10 min |
| `kairos-billing-threshold` | Estimated charges > $200 |

**EventBridge Rule:** `kairos-lambda-deploy-notify` — fires on any Lambda code update → SNS → Slack

## Security Groups

Security groups are managed via AWS Console/CLI. Run `aws ec2 describe-security-groups --profile kairos` to inspect.

