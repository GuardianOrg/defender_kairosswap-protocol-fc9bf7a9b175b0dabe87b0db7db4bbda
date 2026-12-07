# Swap Market Data Lambda

This AWS Lambda function fetches market data from SwapCore smart contracts across multiple networks and stores it in a MySQL database with multiple timeframes for charting and analysis.

## What the Lambda Does

One lambda function per environment (`dev-swap-market-data`, `prod-swap-market-data`) collects market data at five intervals. Each interval is a separate EventBridge rule on the same function, passing `{"timeframe": "..."}` in the invocation payload:

- **`5m`** - Every 5 minutes at :00, :05, :10, :15, etc.
- **`1h`** - Every hour at minute :00
- **`1d`** - Daily at midnight UTC
- **`1w`** - Weekly on Sunday at midnight UTC
- **`1mo`** - Monthly on the 1st at midnight UTC

Concurrent overlaps (e.g. midnight on the 1st fires `5m`+`1h`+`1d`+`1mo` at once) run as separate Lambda invocations in isolated sandboxes — same concurrency behavior as the legacy per-timeframe functions.

### Data Collected

Per tick, the lambda writes one row per `(market, tenor)` to `swap_market_history`. Tenors are discovered dynamically from each market's `riskPremiumOracle.tenorBuckets()` at startup; markets without a risk-premium oracle write a single row at the market's own `swapTerm` (from the Market struct), with `risk_premium_buy_fixed = risk_premium_buy_variable = 0`.

- `market_id`, `network`, `swap_core_address`, `timeframe`, `timestamp` — identification
- `tenor`: tenor in seconds (e.g. `2592000` for 30d; for markets with no risk-premium oracle, equals the market's `swapTerm`)
- `reference_rate`: the market's floating rate now. A cumulative-index oracle's (`RateConvention.Cumulative`) is the growth of its live `getCumulativeIndex()` over the last 15 minutes, read at the head and a block that far back, so the network's RPC must serve that much recent state; a spot oracle's is `Views.viewCurrentReferenceRate`. Views isn't used for the cumulative ones because it derives their rate from SwapCore's recorded index snapshots, which a spike between two snapshots is averaged out of. NULL when unknown.
- `base_rate`: `baseSwapRateOracle.getRateByTenor(tenor)`
- `risk_premium_buy_fixed`: BUY_FIXED side premium from `riskPremiumOracle.getUpRateByTenor(tenor)` (zero when no risk-premium oracle)
- `risk_premium_buy_variable`: BUY_FLOATING side premium from `riskPremiumOracle.getLoRateByTenor(tenor)` (zero when no risk-premium oracle)

### Rate Calculation by Timeframe

Rate values vary by timeframe:
- **5m timeframe**: Current on-chain reading (real-time)
- **1h timeframe**: Average of 5m rates over the past hour
- **1d timeframe**: Average of 5m rates over the past 24 hours
- **1w timeframe**: Average of 5m rates over the past week
- **1mo timeframe**: Average of 5m rates over the past 30 days

### Funding Sources

`FUNDING_SOURCES` (in `constants.ts`) are the funding feeds the funding order books settle on (`IFundingIndexSource`, e.g. the CRE feed relaying Hyperliquid's BTC funding). Their rate only changes when an hour settles, so every row is stamped at the settlement hour it runs to, not at the insert time:
- **1h timeframe**: every hour the feed has reported since the last stored 1h row (at most the latest 48 a run), each the hour's step in `cumulativeFundingAt`, annualized over 365 days — exactly the venue's printed rate. Written by the **5m** run: the 1h run fires on the hour, before the feed has reported the hour just settled, so an hour lands within minutes of its report instead of an hour late. The 1h run writes nothing for these sources.
- **1d / 1w / 1mo timeframes**: the average of the 24 / 168 / 720 stored 1h rows through the latest one (the hour before the run's midnight), written once per hour reached and counting an hour stored twice once. A window missing any hour (a new feed, an outage) writes nothing rather than a partial average.

Rows are keyed by the feed's address as `market_id` (and `swap_core_address`), with `tenor` 0. `scripts/backfill-funding.ts` fills the gaps from Hyperliquid's `fundingHistory`: missing 1h rows, and the average of every scheduled 1d / 1w / 1mo run with no row (dry run unless `--write`; re-running writes nothing new). Run it before a new feed's Lambda deploy, and again after an outage longer than 48 hours:

```bash
AWS_PROFILE=kairos SECRET_NAME=kairos/lambda/swap-market-data/dev \
  npx tsx scripts/backfill-funding.ts 0x037c26656c63008EfdF18712E284BeD95fd31014 BTC --days 365
```

## Quick Start

### 1. Environment Setup

Create a `.env` file with your database credentials:

```bash
# Development database
DATABASE_HOST=your-db-host
DATABASE_USER=your-db-user
DATABASE_PASS=your-db-password
DATABASE_DB=your-database-name

# RPC URLs for each network
ETH_NODE_URL_SEPOLIA=https://your-sepolia-rpc-url
ETH_NODE_URL_MAINNET=https://your-mainnet-rpc-url
ETH_NODE_URL_BASE=https://your-base-rpc-url
ETH_NODE_URL_ARBITRUM=https://your-arbitrum-rpc-url
ETH_NODE_URL_OPTIMISM=https://your-optimism-rpc-url
ETH_NODE_URL_POLYGON=https://your-polygon-rpc-url

# Production database (for prod deployment)
PROD_DATABASE_HOST=your-prod-db-host
PROD_DATABASE_USER=your-prod-db-user
PROD_DATABASE_PASS=your-prod-db-password
PROD_DATABASE_DB=your-prod-database
```

### 2. Database Setup

Single-table migration (2026-05-26): add a `tenor` dimension plus two risk-premium columns to `swap_market_history`. Existing rows are preserved; new columns backfill to 0.

```sql
ALTER TABLE swap_market_history
  ADD COLUMN tenor                     INT    NOT NULL DEFAULT 0,
  ADD COLUMN risk_premium_buy_fixed    DOUBLE NOT NULL DEFAULT 0,
  ADD COLUMN risk_premium_buy_variable DOUBLE NOT NULL DEFAULT 0;

-- New index includes `tenor`; pre-existing `idx_chart_queries` (without tenor)
-- can stay or be dropped manually — leaving it adds only minor write overhead.
ALTER TABLE swap_market_history
  ADD INDEX idx_chart_queries_tenor (market_id, network, tenor, timeframe, timestamp DESC);
```

### 3. Deploy Development Environment

```bash
# Deploy dev environment (default)
./deploy/deploy-lambdas.sh dev

# Or explicitly
./deploy/deploy-lambdas.sh dev
```

### 4. Deploy Production Environment

```bash
# Deploy production environment
./deploy/deploy-lambdas.sh prod
```

## Deployment Commands

### Development
```bash
./deploy/deploy-lambdas.sh dev
```
Creates/updates `dev-swap-market-data` plus its five schedule rules.

### Production
```bash
./deploy/deploy-lambdas.sh prod
```
Creates/updates `prod-swap-market-data` plus its five schedule rules.

### Migrating from the legacy per-timeframe functions

The schedule rules keep their legacy names (`<env>-swap-market-data-<tf>-schedule`), so deploying repoints the existing rules at the consolidated function in one step — the old `<env>-swap-market-data-{5m,1h,1d,1w,1mo}` functions are left without triggers. After verifying a full cycle, delete them (the deploy script prints the exact command).

## Prerequisites

1. **AWS CLI** installed and configured with `kairos` profile
2. **Node.js** 18+ installed
3. **MySQL Database** with the required schema
4. **IAM Role** (`ecs_instance_role`) with lambda execution permissions

## Database Schema

The lambda writes to a single table, `swap_market_history`, with per-`(market, tenor)` rows containing `reference_rate`, `base_rate`, and the `risk_premium_buy_fixed` / `risk_premium_buy_variable` band.

See [Database Setup](#2-database-setup) above for the canonical CREATE statement.

## Local Testing

```bash
# Install dependencies
yarn install

# Test all timeframes
./test-timeframes.sh

# Test specific timeframe
TIMEFRAME=5m npm run test
TIMEFRAME=1h npm run test
TIMEFRAME=1d npm run test
```

## Monitoring

### CloudWatch Logs
All timeframes share one log group per environment:
- `/aws/lambda/dev-swap-market-data`
- `/aws/lambda/prod-swap-market-data`

Filter by timeframe via the startup log line (`Starting swap market data fetch for timeframe: ...`).

### Test a Function
```bash
aws lambda invoke --function-name dev-swap-market-data --profile kairos --region us-east-1 \
  --cli-binary-format raw-in-base64-out --payload '{"timeframe":"5m"}' response.json && cat response.json
```

## Chart Queries

Per-market base rate + risk premium band at a given tenor:

```sql
-- 30-day-tenor base rate + risk band + realized reference rate, 5m resolution, last 24 hours
SELECT timestamp, reference_rate, base_rate, risk_premium_buy_fixed, risk_premium_buy_variable
FROM swap_market_history
WHERE market_id = '0x...'
  AND network = 'base'
  AND tenor = 2592000      -- 30 days in seconds
  AND timeframe = '5m'
  AND timestamp >= NOW() - INTERVAL 24 HOUR
ORDER BY timestamp;
```

Longer-timeframe charts (averaged rates):

```sql
-- 1-hour chart, last 30 days
SELECT timestamp, reference_rate, base_rate, risk_premium_buy_fixed, risk_premium_buy_variable
FROM swap_market_history
WHERE market_id = '0x...' AND tenor = 2592000 AND timeframe = '1h'
  AND timestamp >= NOW() - INTERVAL 30 DAY
ORDER BY timestamp;
```

## Architecture

The lambda is designed with clean separation of concerns:

- **`get_swap_market_data.ts`**: Main handler with high-level orchestration
- **`util/contractUtils.ts`**: Contract interaction utilities using viem
- **`util/databaseUtils.ts`**: Database operations and connection management
- **`util/averageUtils.ts`**: Timeframe-based reference rate calculations
- **`util/logger.ts`**: Logging utilities with Slack integration
- **`types.ts`**: TypeScript interfaces and types
- **`constants.ts`**: Configuration constants and network settings

## Configuration

### Contract Configuration

`SWAP_CORE_CONTRACTS` in `constants.ts` holds one address per network. The canonical source for these is the indexer's ABI files:

- `packages/indexer/abis/SwapCoreAbi.ts` → Base
- `packages/indexer/abis/SwapCoreSepoliaAbi.ts` → Sepolia

Cross-package imports are blocked by this lambda's tsconfig, so addresses are mirrored manually.

**After every SwapCore redeploy:**

1. Open the corresponding indexer ABI file and copy the new `address` field
2. Update the matching entry in `constants.ts`
3. Redeploy the lambda (`./deploy/deploy-lambdas.sh dev` / `prod`)

### Network Configuration

RPC URLs are configured via environment variables:
- `ETH_NODE_URL_SEPOLIA`
- `ETH_NODE_URL_MAINNET`
- `ETH_NODE_URL_BASE`
- `ETH_NODE_URL_ARBITRUM`
- `ETH_NODE_URL_OPTIMISM`
- `ETH_NODE_URL_POLYGON`

## Troubleshooting

### Common Issues

1. **Database Connection Failed**
   - Check environment variables in `.env`
   - Verify database is accessible from lambda VPC

2. **RPC Connection Failed**
   - Check RPC URLs in environment variables
   - Verify network connectivity

3. **No Data Stored**
   - Check CloudWatch logs for errors
   - Verify market IDs exist in contracts

4. **Scheduling Issues**
   - Functions run at precise intervals (5m at :00, :05, :10, etc.)
   - Check CloudWatch Events rules

### Cost Optimization

- **5-minute lambda**: Most expensive, consider if you need this frequency
- **1-hour lambda**: Good balance for most use cases
- **Daily/Weekly/Monthly**: Very cheap, good for long-term data

Adjust the schedules based on your needs and budget.

## Error Handling

- Database connection failures are caught and logged
- Individual contract failures don't stop processing of other contracts
- Market-level failures are logged but don't stop processing of other markets
- Comprehensive logging at all levels with Slack integration
- Fallback to current reference rate if historical data unavailable

## Performance Considerations

- Uses connection pooling for database operations
- Processes multiple networks concurrently
- Handles large numbers of markets efficiently
- Proper resource cleanup (connection pools, etc.)
- Optimized for AWS Lambda execution environment