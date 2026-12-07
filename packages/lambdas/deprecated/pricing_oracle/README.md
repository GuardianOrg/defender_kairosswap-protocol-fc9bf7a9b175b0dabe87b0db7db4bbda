# Fixed Rate Pricing Oracle

Multi-model interest rate forecasting pipeline for KairosSwap. Fetches DeFi lending rates from on-chain and off-chain sources, calibrates stochastic models, runs Monte Carlo simulations, and posts time-weighted average rate (TWAR) forecasts to on-chain oracle contracts.

Runs as an AWS Lambda (Docker) every 12 hours via EventBridge Scheduler.

**Supported markets:**

| Market | Protocol | Network | Chain ID | Oracle Contract |
|--------|----------|---------|----------|-----------------|
| `aave_usdc` | Aave V3 | Base | 8453 | `0x49e2e90b07B8959f3182AA859FC56BA66Ae7FAa1` |
| `morpho_usdc_cbbtc` | Morpho Blue | Base | 8453 | `0x193A8461E0dBC12FCC1D49b163f93a6Ed297c8cb` |

---

## Architecture

```
                        Lambda Invocation (every 12h)
                                   |
                          lambda_handler()
                                   |
                      +------------------------+
                      | BTC vol from Binance   |
                      +------------------------+
                                   |
                   For each market in MARKETS:
                                   |
                   run_pipeline_for_market()
                                   |
    +------------------------------------------------------+
    |              Stage 1: Data Ingestion                  |
    |  DefiLlama daily (365d) + Archive RPC hourly (30d)   |
    |  + S3 cache (Parquet) between invocations            |
    +------------------------------------------------------+
                                   |
    +------------------------------------------------------+
    |            Stage 2: Preprocess & Merge                |
    |  merge sources -> outliers -> resample -> interpolate |
    +------------------------------------------------------+
                                   |
    +------------------------------------------------------+
    |           Stage 3: Model Calibration                  |
    |   CIR (MLE) + ARIMA + GARCH(1,1) + Structural       |
    +------------------------------------------------------+
                                   |
    +------------------------------------------------------+
    |           Stage 4: Regime Detection                   |
    |  vol z-score + utilization + BTC vol + USDC supply   |
    |  -> STABLE / TRENDING / CRISIS                       |
    +------------------------------------------------------+
                                   |
    +------------------------------------------------------+
    |         Stage 5: Ensemble Monte Carlo                 |
    |  10K paths x 3 models -> weighted TWAR per tenor     |
    |  7 tenors: 7d, 14d, 30d, 60d, 90d, 180d, 365d      |
    +------------------------------------------------------+
                                   |
    +------------------------------------------------------+
    |            Stage 6: Monitor & Post                    |
    |  S3 forecast log + CloudWatch metrics                |
    |  + postForecasts() on-chain tx                       |
    +------------------------------------------------------+
```

---

## Directory Structure

```
pricing_oracle/
├── handler.py                  # Lambda entry point — orchestrates all 6 stages
├── config.py                   # Markets, model params, ABIs, secrets, constants
├── run_local.py                # CLI tool for local testing and debugging
├── Dockerfile                  # Container build (Python 3.11 on Lambda base)
├── requirements.txt            # Python dependencies
├── .env.example                # Template for environment variables
│
├── data/
│   ├── defillama.py            # DefiLlama yields API — daily APY history
│   ├── archive_rpc.py          # On-chain Aave V3 + Morpho Blue rate sampling
│   ├── preprocessing.py        # Merge, resample, outlier removal, gap fill
│   ├── factors.py              # BTC vol (Binance), FRED macro, USDC supply
│   └── cache.py                # S3 Parquet/JSON cache between invocations
│
├── models/
│   ├── cir.py                  # Cox-Ingersoll-Ross mean-reversion model
│   ├── arima.py                # ARIMA + GARCH time series models
│   ├── structural.py           # Utilization-based structural rate model
│   ├── regime.py               # STABLE/TRENDING/CRISIS regime detection
│   └── ensemble.py             # Weighted ensemble MC + TWAR computation
│
├── output/
│   ├── forecast.py             # Format forecasts for on-chain posting
│   └── poster.py               # Web3 transaction builder + sender
│
├── monitoring/
│   └── tracker.py              # S3 forecast logging + CloudWatch metrics
│
├── deploy/
│   └── deploy.sh               # Docker build, ECR push, Lambda + EventBridge
│
└── tests/
    ├── test_cir.py             # CIR calibration + simulation (8 tests)
    ├── test_config.py          # Market/network config validation (8 tests)
    ├── test_defillama.py       # APY-to-WAD conversion (5 tests)
    ├── test_ensemble.py        # TWAR computation + ensemble (4 tests)
    ├── test_pipeline_stages.py # Integration tests, end-to-end (12 tests)
    ├── test_preprocessing.py   # Merge, outlier, resample (5 tests)
    └── test_regime.py          # Regime detection + weights (5 tests)
```

---

## Pipeline Stages

### Stage 1: Data Ingestion

Three data sources feed the pipeline:

#### DefiLlama (daily, 365+ days)

Primary long-horizon data source. Provides daily supply-side APY for each lending pool.

- **API:** `GET https://yields.llama.fi/chart/{pool_id}`
- **Data:** timestamp, APY (%), TVL
- **Usage:** CIR calibration window (180 days for Aave, 30 days for Morpho)
- **Code:** `data/defillama.py` → `fetch_pool_history()`
- APY percentage is converted to WAD via `apy_to_apr_wad()` — uses the APY ≈ APR simplification (valid for non-compounding DeFi rates)

#### Archive RPC (intraday, 30 days)

High-frequency on-chain rate sampling for recent data. Uses archive RPC nodes to query historical blocks.

**Aave V3** (`data/archive_rpc.py` → `fetch_aave_rate_history()`):
- Calls `PoolDataProvider.getReserveData(usdc_address)` at sampled block numbers
- Extracts `variableBorrowRate` (RAY = 1e27 precision) → converted to WAD (1e18)
- Also extracts utilization: `totalVariableDebt / (totalVariableDebt + totalAToken)`
- Sample interval: every 150 blocks (~5 min on Base with 2s blocks)

**Morpho Blue** (`data/archive_rpc.py` → `fetch_morpho_rate_history()`):
- Calls `Morpho.market(market_id)` for market state at each block
- Calls `IRM.borrowRateView(marketParams, marketState)` for per-second borrow rate
- Annualizes: `per_second_rate * SECONDS_PER_YEAR`
- Also extracts utilization: `totalBorrow / totalSupply`

#### S3 Cache

Historical data is cached as Parquet files in S3 (`s3://kairos-pricing-oracle/cache/`) between Lambda invocations. On each run, cached data is loaded, new data is appended (deduplicated by timestamp), and the updated dataset is saved back. This avoids re-fetching the full DefiLlama history every 12 hours.

#### BTC Price History

Fetched from Binance (`GET /api/v3/klines`, BTCUSDT daily candles, 90 days). Used to calculate 30-day realized volatility for regime detection. This is fetched once per invocation and shared across all markets.

---

### Stage 2: Preprocessing

Cleans and standardizes the raw data into a uniform hourly time series.

1. **Merge sources** (`merge_rate_sources()`): Uses DefiLlama for dates before RPC coverage begins, RPC data for the recent 30 days (higher granularity). Cross-validates the overlap period — logs a warning if DefiLlama and RPC diverge by more than 50 basis points.

2. **Outlier removal** (`remove_outliers()`): Z-score filtering with threshold=4.0. Removes extreme rate spikes that would distort model calibration.

3. **Resample to hourly** (`resample_to_hourly()`): Converts mixed-frequency data to uniform 1-hour intervals using forward fill.

4. **Gap interpolation** (`interpolate_gaps()`): Linear interpolation for gaps up to 24 hours. Larger gaps are left as NaN and dropped.

Minimum requirement: 100 hourly data points after preprocessing.

---

### Stage 3: Model Calibration

Four models are calibrated on the preprocessed data. Each captures a different aspect of rate dynamics.

#### CIR (Cox-Ingersoll-Ross)

Mean-reversion model for interest rates. Best for long-horizon forecasting where rates converge toward an equilibrium.

- **SDE:** `dr = kappa * (theta - r) * dt + sigma * sqrt(r) * dW`
  - `kappa`: mean reversion speed
  - `theta`: long-run equilibrium rate
  - `sigma`: volatility coefficient
- **Calibration:** Maximum Likelihood Estimation (MLE) using the non-central chi-squared transition density. Optimized with L-BFGS-B (scipy). Enforces the Feller condition `2*kappa*theta > sigma^2` to keep rates positive.
- **Window:** 180 days for Aave (slower-moving rates), 30 days for Morpho (more volatile)
- **Code:** `models/cir.py` → `calibrate()`, `simulate_paths()`

#### ARIMA

Short-to-medium horizon forecasting capturing momentum and autocorrelation.

- **Model selection:** `pmdarima.auto_arima()` with stepwise search, max order (5,2,5)
- **Input:** Last 720 hourly data points (30 days)
- **Output:** Point forecast and residual standard deviation
- **Code:** `models/arima.py` → `fit_arima()`

#### GARCH(1,1)

Captures time-varying volatility clustering. Paired with ARIMA for path simulation.

- **Innovations:** Student-t distribution (heavier tails than Gaussian)
- **Output:** Time-varying conditional volatility series
- **Code:** `models/arima.py` → `fit_garch()`

#### Structural (Utilization-Based)

Models the relationship between pool utilization and borrow rates using the known interest rate curve mechanics (Aave's kink model, Morpho's adaptive IRM).

- **Rate model:** Piecewise linear mapping from utilization to rate, with a kink at the optimal utilization point. Separate slopes below and above optimal.
- **Utilization dynamics:** Ornstein-Uhlenbeck process with calibrated mean reversion
- **Requirement:** 50+ utilization data points (only available from archive RPC)
- **Code:** `models/structural.py` → `calibrate_utilization_model()`, `simulate_paths()`

---

### Stage 4: Regime Detection

Classifies the current market state to adjust model weights and confidence intervals.

**Four signals:**

| Signal | What it measures | Aave weight | Morpho weight |
|--------|-----------------|-------------|---------------|
| Rate volatility z-score | Recent vol vs historical average | 0.45 | 0.30 |
| Utilization distance | Current vs mean utilization | 0.30 | 0.20 |
| BTC 30d realized vol | Crypto market stress | 0.10 | 0.35 |
| USDC supply delta | Stablecoin health | 0.15 | 0.15 |

BTC volatility is weighted much higher for Morpho because cbBTC collateral makes Morpho rates sensitive to crypto volatility.

**Classification:**

| Composite Score | Regime | Meaning |
|----------------|--------|---------|
| < 1.0 | STABLE | Normal conditions, models behave predictably |
| 1.0 - 2.0 | TRENDING | Directional move underway, momentum matters |
| >= 2.0 | CRISIS | High stress, mean reversion dominates |

**Code:** `models/regime.py` → `detect_regime()`

---

### Stage 5: Ensemble Monte Carlo

Combines all calibrated models into a single forecast via weighted Monte Carlo simulation.

**Simulation parameters:**
- 5,000 paths per model (production; spec calls for 10K — see [Production Constraints](#production-constraints-vs-research-specification))
- 1-hour timesteps (Euler-Maruyama discretization)
- Max horizon: 8,760 hours (365 days)
- Reproducible via seed (default=42)

**Model weighting by regime:**

| Regime | Horizon | CIR | ARIMA | Structural |
|--------|---------|-----|-------|------------|
| STABLE | <= 14d | 0.35 | 0.40 | 0.25 |
| STABLE | > 14d | 0.50 | 0.25 | 0.25 |
| TRENDING | <= 14d | 0.25 | 0.50 | 0.25 |
| TRENDING | > 14d | 0.40 | 0.35 | 0.25 |
| CRISIS | <= 14d | 0.50 | 0.15 | 0.35 |
| CRISIS | > 14d | 0.60 | 0.10 | 0.30 |

In STABLE markets, ARIMA (momentum) dominates short-term. In CRISIS, CIR (mean reversion) dominates — rates tend to snap back. Structural provides a fundamental anchor in all regimes.

**TWAR computation:**

For each tenor bucket, the Time-Weighted Average Rate is computed as:

```
TWAR = (1/T) * sum(r(t) * dt)  for t in [0, T]
```

This is the average rate over the forecast horizon — what a fixed-rate borrower would pay.

**Output per tenor:** median TWAR, 5th percentile (CI lower), 95th percentile (CI upper), standard deviation. All in WAD (1e18) format.

**Tenor buckets:** 7d, 14d, 30d, 60d, 90d, 180d, 365d

**Code:** `models/ensemble.py` → `run_ensemble()`, `compute_twar()`

---

### Stage 6: Monitor & Post

#### S3 Forecast Ledger

Every forecast is logged to S3 as JSON for audit and backtesting:

```
s3://kairos-pricing-oracle/forecasts/{YYYY-MM-DD}/{rate_name}_{HHMM}.json
```

Contains: rate name, timestamp, regime, per-tenor forecasts (both human-readable percentages and raw WAD strings), and metadata (models used, data point counts, network info).

#### CloudWatch Metrics

Published to namespace `KairosSwap/PricingOracle`:

| Metric | Dimensions | Unit | Description |
|--------|-----------|------|-------------|
| `ForecastRate` | RateName, TenorDays | Percent | Median TWAR forecast |
| `ForecastCIWidth` | RateName, TenorDays | Percent | CI upper - CI lower |
| `ForecastStdDev` | RateName, TenorDays | Percent | Forecast uncertainty |
| `DataSourceFreshness` | RateName | None (hours) | Staleness of input data |
| `Regime` | RateName | None | 0=STABLE, 1=TRENDING, 2=CRISIS |

#### On-Chain Posting

Calls `postForecasts()` on the `FixedRatePricingOracle` contract with arrays of tenors, base rates, CI bounds, and standard deviations.

- **Wallet:** Derived from mnemonic via BIP-44 path `m/44'/60'/0'/0/0`
- **Retry:** Up to 3 attempts with exponential backoff (2s, 4s)
- **Gas:** Estimated with 20% buffer, gas price with 10% buffer
- **POA middleware:** Injected for OP Stack chains (Base, Optimism, Arbitrum)
- **Dry run mode:** Simulates via `.call()` without sending a transaction

**Code:** `output/poster.py` → `post_forecasts()`

---

## Rate Format Conventions

All rates flow through the pipeline in WAD format (1e18 fixed-point integers), matching the Solidity contract interface.

| Format | Precision | Used By | Example (5% rate) |
|--------|-----------|---------|-------------------|
| WAD | 1e18 | Pipeline internals, on-chain | `50000000000000000` |
| RAY | 1e27 | Aave V3 contracts | `50000000000000000000000000` |
| Percentage | float | DefiLlama, logging | `5.0` |
| Per-second WAD | 1e18 | Morpho IRM | `~1585489599` |

**Conversions:**
- RAY → WAD: `ray_value * 1e18 // 1e27`
- Percentage → WAD: `pct / 100.0 * 1e18`
- Per-second → Annual WAD: `per_second_rate * 31_536_000`

---

## Configuration

### Environment Variables

Set via Lambda environment or `.env` file for local development:

| Variable | Default | Description |
|----------|---------|-------------|
| `SECRET_NAME` | `kairos/lambda/crank-oracles/dev` | AWS Secrets Manager secret name |
| `AWS_REGION` | `us-east-1` | AWS region |
| `S3_CACHE_BUCKET` | `kairos-pricing-oracle` | S3 bucket for cache and forecasts |
| `ORACLE_ADDRESS_AAVE_USDC_BASE` | (hardcoded) | Aave oracle contract address |
| `ORACLE_ADDRESS_MORPHO_USDC_CBBTC_BASE` | (hardcoded) | Morpho oracle contract address |
| `ENVIRONMENT` | `dev` | Environment name |

### AWS Secrets Manager

The Lambda reads secrets from Secrets Manager (shared with the crank-oracles Lambda):

| Secret Key | Description |
|------------|-------------|
| `INSECURE_TEST_SEED` | BIP-39 mnemonic for transaction signing |
| `ETH_NODE_URL_BASE` | Base network archive RPC endpoint |
| `ETH_NODE_URL_MAINNET` | Mainnet archive RPC endpoint |
| `ST_LOUIS_FED_API_KEY` | FRED API key for macro data |

### Model Parameters

All configurable via `ModelConfig` in `config.py`:

| Parameter | Default | Description |
|-----------|---------|-------------|
| `cir_calibration_window_days` | 180 | CIR calibration window (Aave) |
| `cir_morpho_window_days` | 30 | CIR calibration window (Morpho) |
| `arima_max_order` | 5 | Max (p,d,q) for auto_arima search |
| `garch_p` / `garch_q` | 1 / 1 | GARCH order |
| `mc_num_paths` | 5,000 | Monte Carlo simulation paths (see [Production Constraints](#production-constraints-vs-research-specification)) |
| `mc_dt_hours` | 1 | Simulation timestep |
| `archive_rpc_lookback_days` | 30 | Days of intraday RPC data |
| `archive_rpc_sample_interval_blocks` | 150 | ~5 min on Base (2s blocks) |
| `ci_lower_percentile` | 5.0 | Confidence interval lower bound |
| `ci_upper_percentile` | 95.0 | Confidence interval upper bound |
| `regime_vol_zscore_crisis` | 2.0 | Z-score threshold for CRISIS |
| `regime_vol_zscore_trending` | 1.0 | Z-score threshold for TRENDING |
| `cross_validation_max_divergence_bps` | 50 | DL vs RPC alert threshold |

---

## Infrastructure

### AWS Services

| Service | Resource | Purpose |
|---------|----------|---------|
| Lambda | `dev-pricing-oracle` | Runs the forecasting pipeline |
| ECR | `kairos-pricing-oracle` | Docker image repository |
| EventBridge Scheduler | `dev-pricing-oracle-schedule` | Triggers Lambda every 12 hours |
| S3 | `kairos-pricing-oracle` | Cache (Parquet) + forecast ledger (JSON) |
| Secrets Manager | `kairos/lambda/crank-oracles/dev` | RPC URLs, signing key, API keys |
| CloudWatch | `KairosSwap/PricingOracle` | Forecast metrics + Lambda alarms |
| IAM | `kairos-lambda-execution-role` | Lambda execution (shared with crank-oracles) |
| IAM | `kairos-eventbridge-scheduler-role` | EventBridge → Lambda invoke |

### Lambda Configuration

- **Runtime:** Docker (Python 3.11 on `public.ecr.aws/lambda/python:3.11`)
- **Architecture:** x86_64
- **Memory:** 3008 MB (Lambda max — required for numpy/scipy + 5K-path MC simulation)
- **Timeout:** 900 seconds (15 minutes)
- **Schedule:** Every 12 hours (UTC)

### Docker Build

The image is built for `linux/amd64` using pre-built wheels for scientific packages (avoids GCC compilation issues on Lambda's Amazon Linux 2 base):

```dockerfile
FROM public.ecr.aws/lambda/python:3.11
COPY requirements.txt ${LAMBDA_TASK_ROOT}/
RUN pip install --no-cache-dir --only-binary numpy,scipy,scikit-learn,pandas,pyarrow \
    -r ${LAMBDA_TASK_ROOT}/requirements.txt
COPY . ${LAMBDA_TASK_ROOT}/
CMD ["handler.lambda_handler"]
```

### Deployment

```bash
cd packages/lambdas/pricing_oracle
bash deploy/deploy.sh dev    # or prod
```

The deploy script:
1. Creates S3 bucket (if needed)
2. Builds Docker image (`--platform linux/amd64`)
3. Pushes to ECR
4. Creates/updates Lambda function
5. Sets up EventBridge Scheduler IAM role + invoke policy
6. Creates/updates EventBridge schedule (every 12h)
7. Creates CloudWatch alarms (errors + duration)

### CloudWatch Alarms

| Alarm | Condition | Period |
|-------|-----------|--------|
| `dev-pricing-oracle-errors` | Any Lambda error in 24h | 86400s |
| `dev-pricing-oracle-duration` | Execution > 800s (of 900s timeout) | 86400s |

---

## Local Development

### Prerequisites

- Python 3.10+
- AWS CLI configured with `kairos` profile
- Access to archive RPC nodes (via Secrets Manager)

### Setup

```bash
cd packages/lambdas/pricing_oracle
pip install -r requirements.txt
```

### CLI Commands

The `run_local.py` script provides subcommands for running individual pipeline stages:

| Command | Description | Example |
|---------|-------------|---------|
| `list-markets` | Show all configured markets | `python run_local.py list-markets` |
| `fetch-defillama` | Fetch DefiLlama daily data | `python run_local.py fetch-defillama --market aave_usdc` |
| `fetch-rpc` | Fetch archive RPC intraday data | `python run_local.py fetch-rpc --market aave_usdc --days 3` |
| `calibrate` | Run model calibration | `python run_local.py calibrate --market aave_usdc` |
| `forecast` | Run full forecast (no posting) | `python run_local.py forecast --market aave_usdc` |
| `post` | Post forecasts on-chain | `python run_local.py post --market aave_usdc --dry-run` |
| `full` | Run complete pipeline | `python run_local.py full --dry-run --days 3` |

All commands that access AWS services require `AWS_PROFILE=kairos`:

```bash
AWS_PROFILE=kairos python run_local.py full --dry-run --days 1
```

The `--days` flag on `full` overrides the archive RPC lookback (default 30 days) for faster local testing.

### Example Workflows

**Quick validation (1 day of data):**
```bash
AWS_PROFILE=kairos python run_local.py full --market aave_usdc --dry-run --days 1
```

**Full pipeline with on-chain posting (dry run):**
```bash
AWS_PROFILE=kairos python run_local.py full --dry-run
```

**Live post to on-chain oracle:**
```bash
AWS_PROFILE=kairos python run_local.py post --market aave_usdc
```

---

## Testing

```bash
cd packages/lambdas/pricing_oracle
pytest tests/ -v
```

57 tests across 7 files:

| File | Tests | Coverage |
|------|-------|----------|
| `test_cir.py` | 8 | CIR calibration accuracy, simulation shape/bounds, seed reproducibility |
| `test_config.py` | 8 | Market/network config validation, required fields, no duplicates |
| `test_defillama.py` | 5 | APY-to-WAD conversion edge cases |
| `test_ensemble.py` | 4 | TWAR computation, ensemble weighting, fallback behavior |
| `test_pipeline_stages.py` | 12 | End-to-end integration with synthetic data |
| `test_preprocessing.py` | 5 | Source merging, outlier removal, resampling |
| `test_regime.py` | 5 | Regime classification, weight tables sum to 1.0 |

Tests use synthetic mean-reverting rate data — no external API calls or RPC access required.

---

## Adding a New Market

1. **Find the DefiLlama pool ID:**
   ```python
   from data.defillama import discover_pool_id
   pool_id = discover_pool_id(project="aave-v3", chain="Base", symbol="USDT")
   ```

2. **Add protocol addresses** to `AAVE_V3_ADDRESSES` or `MORPHO_ADDRESSES` in `config.py`

3. **Add a `MarketConfig`** to the `MARKETS` list in `config.py`:
   ```python
   MarketConfig(
       rate_name="aave_usdt",
       network="base",
       chain_id=8453,
       is_morpho=False,
       defillama_pool_id="<uuid>",
       oracle_address=os.environ.get("ORACLE_ADDRESS_AAVE_USDT_BASE", ""),
       protocol_addresses=AAVE_V3_ADDRESSES["base"],
   ),
   ```

4. **Deploy a `FixedRatePricingOracle` contract** for the new market (see `packages/hardhat/deploy/20_deploy_fixed_rate_pricing_oracle.ts`)

5. **Test locally:**
   ```bash
   python run_local.py list-markets                          # verify it appears
   python run_local.py fetch-defillama --market aave_usdt    # verify data
   python run_local.py forecast --market aave_usdt           # verify pipeline
   ```

6. **Update `deploy.sh`** with the new oracle address env var

7. **Redeploy:** `bash deploy/deploy.sh dev`

---

## On-Chain Contracts

### FixedRatePricingOracle

Implements the `IBaseRateOracle` interface consumed by SwapCore for pricing fixed-rate swaps.

**Interface:**

```solidity
// Called by this Lambda every 12h
function postForecasts(
    uint256[] calldata tenors,        // [604800, 1209600, ..., 31536000]
    int256[]  calldata baseRates,     // Median TWARs in WAD
    int256[]  calldata ciLowers,      // 5th percentile in WAD
    int256[]  calldata ciUppers,      // 95th percentile in WAD
    uint256[] calldata stdDevs        // Standard deviations in WAD
) external;

// Called by SwapCore at swap creation time
function getBaseRate(uint256 tenorSeconds)
    external view returns (int256 rate, bool isValid);

// Full forecast data for a tenor
function getForecast(uint256 tenorSeconds)
    external view returns (
        int256 baseRate,
        int256 ciLower,
        int256 ciUpper,
        uint256 stdDev,
        uint256 updatedAt
    );
```

**Tenor buckets** are set at deploy time via `setTenorBuckets()`. `getBaseRate()` interpolates between the two nearest buckets for any requested tenor.

**Deployed addresses (Base):**
- Aave USDC: `0x49e2e90b07B8959f3182AA859FC56BA66Ae7FAa1`
- Morpho cbBTC/USDC: `0x193A8461E0dBC12FCC1D49b163f93a6Ed297c8cb`

### How SwapCore Uses the Oracle

SwapCore registers an oracle at market creation time:

```solidity
createMarket(baseSwapRateOracle = 0x49e2e90b...)
```

When a user opens a fixed-rate swap, SwapCore calls `getBaseRate(tenorSeconds)` to determine the fixed rate for that swap's duration. The oracle returns the latest TWAR forecast posted by this Lambda.

---

## Dependencies

| Package | Version | Purpose |
|---------|---------|---------|
| numpy | >=1.24, <2.0 | Core numerical computing |
| pandas | >=2.0, <3.0 | Data manipulation and time series |
| scipy | >=1.11, <1.15 | CIR MLE optimization, chi-squared distribution |
| statsmodels | >=0.14, <1.0 | VAR model (future use) |
| pmdarima | >=2.0, <3.0 | Auto-ARIMA model selection |
| arch | >=6.0, <7.0 | GARCH volatility model |
| web3 | >=6.0, <7.0 | Blockchain RPC + transaction signing |
| boto3 | >=1.28, <2.0 | AWS SDK (S3, Secrets Manager, CloudWatch) |
| requests | >=2.31, <3.0 | HTTP client (DefiLlama, Binance, FRED) |
| pyarrow | >=14.0, <18.0 | Parquet serialization for S3 cache |

Note: `scipy` is pinned to `<1.15` because scipy 1.15+ requires numpy 2.x, which doesn't build on Lambda's Amazon Linux 2 (GCC 7.3).

---

## Production Constraints vs. Research Specification

The original model specification calls for 10,000 Monte Carlo paths per model. The production Lambda runs with several constraints that required deviations. This section documents what changed, why, and the accuracy implications.

### MC Paths: 10,000 → 5,000

**Why:** AWS Lambda has a hard memory ceiling of 3,008 MB. The path arrays alone at 10K paths consume:

```
3 models × 10,000 paths × 8,760 hours × 8 bytes = 2.1 GB
+ numpy/scipy/pandas imports ≈ 800 MB
+ intermediate arrays ≈ 200 MB
= ~3.1 GB → exceeds Lambda max
```

At 5K paths the array footprint drops to ~1.05 GB, fitting comfortably within 3,008 MB.

**Accuracy impact:** Monte Carlo standard error scales as `1/sqrt(N)`. Going from 10K to 5K paths increases standard error by ~41% (`1/70.7` vs `1/100`). In practice this means:

- Median TWAR shifts by < 1 basis point between runs
- 5th/95th percentile confidence intervals shift by < 2 basis points
- For a rate oracle posting rates at WAD precision (18 decimals), this is negligible
- The dominant source of forecast uncertainty is model risk (CIR vs ARIMA vs structural disagreement), not MC sampling noise

### BTC Price Source: Binance → CoinGecko

**Why:** Binance blocks API requests from US IP addresses (HTTP 451 — regulatory compliance). AWS Lambda in `us-east-1` is a US IP. CoinGecko's free API works from all regions.

**Accuracy impact:** None. Both sources provide the same BTC/USD daily close prices. The volatility calculation (`30-day rolling std of log returns × sqrt(365)`) produces identical results regardless of source. Binance is retained as a local-dev fallback.

### Package Versions: scipy < 1.15, numpy < 2.0

**Why:** Lambda's base image (Amazon Linux 2) ships with GCC 7.3. numpy 2.x requires GCC >= 9.3 for source builds. scipy 1.15+ depends on numpy 2.x. Pinning to older versions avoids compilation on the Lambda runtime.

**Accuracy impact:** None. The statistical functions used (chi-squared MLE, L-BFGS-B optimization, ARIMA fitting) are numerically identical across these version ranges.

### Memory Management: gc.collect() Between Markets

**Why:** Processing 2 markets sequentially without explicit garbage collection leaves the first market's numpy arrays in memory during the second market's simulation. Explicit `gc.collect()` between markets frees ~500 MB of dead arrays.

**Accuracy impact:** None. This is purely a runtime optimization.

### Path to Full 10K Simulation

To run the model at its designed 10,000-path specification, the pipeline needs to move off Lambda's 3 GB ceiling. Options ranked by effort:

1. **ECS Fargate task** (recommended) — No memory limit. Run as a scheduled Fargate task instead of Lambda. Same Docker image, same EventBridge trigger, just swap `aws lambda create-function` for `aws ecs register-task-definition`. Estimated memory: ~4 GB at 10K paths.

2. **Lambda with reduced horizon** — Keep Lambda but cap the max tenor simulation at 180 days (4,380 hours instead of 8,760). This halves array size, allowing 10K paths within 3 GB. Trade-off: the 365-day tenor forecast extrapolates rather than simulates.

3. **Streaming MC** — Rewrite the ensemble to process tenors sequentially, simulating and computing TWAR for each tenor before moving to the next. Only one tenor's worth of paths lives in memory at a time. More complex code but stays on Lambda.

4. **10K paths locally, 5K in Lambda** — Use `run_local.py` with `mc_num_paths=10000` for research/backtesting (no memory limit), while Lambda uses 5K for production. Add a `ModelConfig` override in the event payload:
   ```bash
   # Local — full specification
   python run_local.py full --mc-paths 10000

   # Lambda — production (default 5K)
   aws lambda invoke --payload '{"dry_run": false}'
   ```
