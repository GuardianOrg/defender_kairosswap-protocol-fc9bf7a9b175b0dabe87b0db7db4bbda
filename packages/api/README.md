# KairosSwap API

Express backend for KairosSwap. Serves historical swap rate data from the Kairos MySQL database.

## Local Development

1. Copy `.env.example` to `.env` and fill in database credentials:
   ```bash
   cp .env.example .env
   ```

2. From the repo root:
   ```bash
   pnpm api:dev
   ```
   Server starts on `http://localhost:8080`.

3. Test:
   ```bash
   curl http://localhost:8080/health
   curl "http://localhost:8080/historical_swap_rates?market_id=1&network=base&beginstamp=2024-01-01"
   ```

## Routes

| Method | Path | Description |
|--------|------|-------------|
| GET | `/health` | Health check |
| GET | `/historical_swap_rates` | Historical swap rate data |
| POST | `/terms/accept` | Record a signed Terms acceptance |
| POST | `/contact` | Contact form (Turnstile-gated) |
| POST | `/desired-markets` | Record a wallet position with no matching market yet (demand capture) |
| POST | `/term-preferences` | Record a fixed-rate term picked on `/borrow`, including not-yet-offered longer terms |
| GET | `/referral/:referralId` | Whether a referral code belongs to an existing user |
| GET | `/referral/:referralId/count` | How many users that referral code has referred |
| GET | `/referral/wallet/:address` | Whether a wallet is a user and already has a referrer |
| POST | `/referral/attach` | Attach a signed referrer to a user that has none (never overwrites) |
| GET | `/internal/referral-bindings` | Playbook Quest referral bindings (server-to-server, `Authorization: Bearer <INTERNAL_API_KEY>`) |

### GET /historical_swap_rates

Query params:
- `market_id` (required) — Market identifier
- `beginstamp` (required) — Start timestamp (e.g. `2024-01-01`)
- `network` (optional, default `base`) — `mainnet`, `sepolia`, `base`, `arbitrum`, `optimism`
- `timeframe` (optional, default `5m`) — `5m`, `1h`, `1d`, `1w`, `1mo`

### POST /desired-markets

Written by the `/fix-rate` widget when it detects a debt or yield position in the connected wallet
that no live market can fix. Upserts one row per (wallet, chain, protocol, asset, side) in
`desired_markets` (migration `V8_00`), bumping `seen_count` / `last_seen_at` and refreshing the
amount on repeats. Rate-limited to 30 posts per IP per minute. The wallet address is self-reported.

JSON body: `address`, `chainId`, `protocol` (slug, e.g. `aave-v3`), `protocolName`, `marketName`,
`side` (`debt` | `yield`), `asset`, `assetSymbol`, `assetDecimals`, `amountRaw` (base units, string),
`amountUsd` (number | null), `source` (contract probed), `surface` (e.g. `fix-rate`).

Sizing demand:

```sql
SELECT protocol, asset_symbol, side, COUNT(*) AS wallets, SUM(amount_usd) AS usd
FROM desired_markets GROUP BY 1, 2, 3 ORDER BY usd DESC;
```

### POST /term-preferences

Written by the `/borrow` page every time a visitor picks a fixed-rate term — the live terms and the
"Longer" terms (6 months, 1 year, 2 years) that are shown as coming soon. Upserts one row per
(wallet, chain, asset, term) in `term_preferences` (migration `V11_00`), bumping `seen_count` /
`last_seen_at` on repeats. `address` is optional; without one the row is stored with a NULL wallet
and is not deduped. Rate-limited to 30 posts per IP per minute. The wallet address is self-reported.

JSON body: `address` (optional), `chainId`, `asset`, `assetSymbol`, `termDays` (integer),
`available` (boolean — whether a live market offered the term), `surface` (e.g. `borrow`).

```sql
SELECT asset_symbol, term_days, available, COUNT(DISTINCT wallet_address) AS wallets, SUM(seen_count) AS picks
FROM term_preferences GROUP BY 1, 2, 3 ORDER BY 1, 2;
```

### POST /terms/accept

Records a wallet's EIP-712-signed Terms attestation. Two tables (migration `V10_00`): `users`,
one row per wallet created on the first acceptance — the wallet's own `referral_id` (hash of the
address, `src/util/referralId.ts`) and `referred_by`, the referrer code bound into that first
signed attestation, set once and never changed; and `terms_acceptances`, one row per (wallet,
Terms version) holding the acceptance metadata only — server time, the client's signed-at, the
signature, and the referrer string that signature bound. A first acceptance writes both in one
transaction; a later Terms version adds an acceptance row only.

### GET /referral/:referralId

Answers `200 { valid: true }` when `referralId` (8 base62 chars, case-sensitive) is the referral
code of a wallet that has signed the Terms (`users.referral_id`, indexed), `404 { valid: false }`
otherwise, `400` for a malformed id. The owning address is never returned. Not rate-limited per
IP (it was built for a server-side caller sharing one egress address).

Was used by the frontend's early-access gate (`POST /api/early-access`, since removed); the
frontend has no caller today. The referral itself is recorded by `POST /terms/accept` (the frontend stashes the code and the signed attestation
carries it into `users.referred_by`) or, for a wallet that had already signed the Terms, by
`POST /referral/attach`.

### GET /referral/:referralId/count

`200 { count }` — the number of distinct users whose signed attestation named this code — or
`404 { valid: false }` when no user owns the code. Read by the portfolio referral widget straight
from the browser, so it is rate-limited to 30 requests per IP per minute. Informational only:
signing the Terms is free, so the count is Sybil-able.

### GET /referral/wallet/:address

`200 { registered, referred }` — whether the wallet has a `users` row and whether its
`referred_by` is set. The frontend asks before prompting for a referral signature. Never returns
the referrer or the wallet's own code. 30 requests per IP per minute.

### POST /referral/attach

Body `{ address, referrer, signature }`. Fills `users.referred_by` for a wallet that signed the
Terms without a referrer (the code arrived on a `?rid=` link after its first attestation). `signature` is the wallet's EIP-712 signature over the
referral message (`src/util/referralAttestation.ts`, domain `Kairos Referral`), verified like the
Terms attestation (recovery for EOAs, ERC-1271 for contract wallets), so a referral can't be
spoofed onto someone else's wallet. The write is `UPDATE … WHERE referred_by IS NULL`: an
existing referrer is never overwritten. `200 { attached: true }`, `409 { attached: false }` when
the wallet already has a referrer, `404` when the wallet has no `users` row, `400` for malformed
input, self-referral, an unknown referrer code or a bad signature. 10 requests per IP per minute.

**Grant:** the API's DB user needs `UPDATE` on `users` (until now it only needed SELECT/INSERT).
With database-level grants nothing changes; with table-level ones run
`GRANT UPDATE ON users TO <api user>` before deploying, or this endpoint answers 500.

### GET /internal/referral-bindings

Server-to-server only, behind `Authorization: Bearer <INTERNAL_API_KEY>` (`src/util/internalAuth.ts`;
the Next.js server sends `KAIROS_API_INTERNAL_KEY`, the same value). `503 { error: "Not configured" }`
when the key is unset or shorter than 32 chars, `401 { error: "Unauthorized" }` for a missing or wrong
bearer. Never cached (`Cache-Control: no-store`). It lives under `/internal` because
`GET /referral/:referralId` would match any 8-character segment under `/referral/`.

Query: `before` (required), unix seconds, an integer between 2024-01-01 and now + 400 days, else `400`.

`200 { before, bindings }`, `bindings` being every user with a referrer (`users.referred_by`) who
signed up before `before`, ordered by sign-up then wallet:

```json
{ "friend": "0x…", "referrer": "0x…", "referrerCode": "MJK7CPLn", "signedUpAt": 1793836800 }
```

`friend` / `referrer` are lowercased; `referrer` is `null` when the code belongs to no user.
`signedUpAt` is `users.created_at`, unix seconds. Every referral counts, however old, so nothing is
filtered here. The final calc reads the same rows offline (`src/util/referralBindings.ts` is shared):

```bash
pnpm --filter @se-2/api export:referral-bindings --before <quest endTs, unix seconds> --out bindings.json
```

### Rollout (the quest's referral endpoint)

No schema change. Put `INTERNAL_API_KEY` (`openssl rand -hex 32`, one per environment) in `kairos/api/{env}` (the API
reads it at startup) and the same value as `KAIROS_API_INTERNAL_KEY` in the Amplify branch env.

### Schema rollout (migration `V10_00`)

`V10_00__users_per_wallet_terms_acceptances.sql` splits the V9 table into `users` (one row per
wallet) and `terms_acceptances` (one row per wallet per Terms version), keeping every row: V9's
table is renamed to `users_v9` and `kairos_ref` is left in place until `V11_00` drops both after
prod is verified. It needs an admin DB user; if the app user's grants are table-level, re-grant
SELECT/INSERT on the new `users` and `terms_acceptances` (a grant on `users` follows the rename).
Its first statements abort, before any DDL, if a wallet has no `referral_id` (only possible on a
database upgraded from V8 in one go, where V9's backfill never ran): run
`pnpm --filter @se-2/api backfill:referral-ids` with that database's `DATABASE_*` env vars, then
re-run `migrate.sh`.

The V9 API build reads columns the new `users` no longer has, so `POST /terms/accept` answers 500
between the migration and the deploy (the frontend retries after 30 s without re-signing); the
referral lookups keep working. Per environment: `infra/schema/migrate.sh` with the admin override,
then merge immediately so the new build deploys.

## AWS Setup

### 1. Secrets Manager

Create two secrets in `us-east-1`:

- **Dev:** `kairos/api/dev`
- **Prod:** `kairos/api/prod`

JSON body:
```json
{
  "DATABASE_HOST": "...",
  "DATABASE_USER": "...",
  "DATABASE_PASS": "...",
  "DATABASE_DB": "...",
  "RPC_URL_MAINNET": "https://...",
  "RPC_URL_BASE": "https://...",
  "RPC_URL_SEPOLIA": "https://...",
  "INTERNAL_API_KEY": "<openssl rand -hex 32>"
}
```

The `RPC_URL_*` keys are needed to verify Terms attestations signed by contract wallets (Safe
multisigs) via ERC-1271; EOA signatures need no RPC. With none set, a contract-wallet attestation
gets a 500 (and a Slack alert) rather than being recorded. Env vars of the same name override them.

`INTERNAL_API_KEY` (at least 32 chars, different per environment) gates `/internal/*`; without it
those routes answer 503. The Next.js server needs the same value as `KAIROS_API_INTERNAL_KEY`.

Use the same DB credentials as the lambda secrets (`kairos/lambda/swap-market-data/{env}`).

### 2. Elastic Beanstalk

Create an EB application `kairos-api` with two environments:

| Environment | EB Name | Platform | Domain |
|-------------|---------|----------|--------|
| Dev | `kairos-api-dev` | Node.js 20 on Amazon Linux 2023 | `apidev.kairosswap.com` |
| Prod | `kairos-api-prod` | Node.js 20 on Amazon Linux 2023 | `api.kairosswap.com` |

Set environment variables in each EB environment:
- `SECRET_NAME` = `kairos/api/dev` (or `kairos/api/prod`)
- `NODE_ENV` = `development` (or `production`)
- `PORT` = `8080`

### 3. IAM

The EB instance role needs permission to read secrets:

```json
{
  "Effect": "Allow",
  "Action": "secretsmanager:GetSecretValue",
  "Resource": "arn:aws:secretsmanager:us-east-1:*:secret:kairos/api/*"
}
```

### 4. DNS (kairos AWS)

In the `kairosswap.com` Route 53 hosted zone (in the `kairos` account, zone `Z04751533GLM7R4TT7PIM`), create A-alias records to the EB ALB:
- `apidev.kairosswap.com` → EB dev environment ALB
- `api.kairosswap.com` → EB prod environment ALB

### 5. GitHub Actions Secrets

Add to the repo's GitHub Actions secrets:
- `AWS_ACCESS_KEY_ID`
- `AWS_SECRET_ACCESS_KEY`

## Deployment

Deployments are automatic via GitHub Actions:
- Push to `dev` branch → deploys to `kairos-api-dev` → `apidev.kairosswap.com`
- Push to `main` branch → deploys to `kairos-api-prod` → `api.kairosswap.com`

Only triggers when files in `packages/api/` change.
