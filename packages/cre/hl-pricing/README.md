# hl-pricing

Pricing for the Hyperliquid BTC funding swap: the per-tenor center (30, 60, 90 days) the fixed leg
is quoted around, plus a constant premium pair per tenor. The model is
`research/hyperliquid_funding/hyperliquid_funding_oracle_pipeline_note.md`; its `quote_today.py`
is the answer key.

`pricing.ts` is the arithmetic, pure and in bigint WAD (annualized fractions):

| Tenor | Center | Fallback | Last fallback |
|---|---|---|---|
| 30d | Boros implied, constant 30-day maturity | 30d Binance basis + venue spread | reversion |
| 60d | midpoint of the 30d and 90d centers | | reversion, when 90d has reverted |
| 90d | 90d Binance basis + venue spread | | reversion |

- Venue spread: mean of hourly (Hyperliquid − Binance funding) over the 90 days ending at Binance's
  latest print, on at least 70% of hours.
- Basis: (F / S − 1) × 365 / days per quarterly future, interpolated by time to expiry, flat outside;
  a future in its last 7 days is dropped.
- Boros: the two contracts around 30 days interpolated, else one within 20-45 days; contracts in
  their last 3 days or without a trade in 24 hours are dropped, dollar-collateral markets first.
- Reversion: 10.95% + β × (Hyperliquid 24h mean − 10.95%), β = 0.3 at 30d, 0.2 at 60d and 90d.

`testdata/snapshot-2026-10-01.json` holds the research snapshot's inputs for 2026-10-01 17:00 UTC and
`quote_today.py`'s values for them; `bun test` must reproduce them to within 1e-9 percentage points.

`main.ts` runs hourly at :05. Every node fetches Hyperliquid `fundingHistory`, the live Boros
markets, the basis venue and the funding venue, and computes the pricing inputs: Boros 30d, basis at
30d and 90d, the venue spread and the Hyperliquid 24h mean, each with an availability flag. The DON
medians every value and flag, so an input counts only when most nodes have it, and prices the
centers once from the agreed inputs. Each source's status (`ok`, `http 451`, …) is counted across
nodes and logged.

The DON's nodes get HTTP 451 from Binance's futures API, so staging reads:

- **Basis from Deribit** (`basisVenue`): futures marks against Deribit's BTC index, one call. Basis
  is arbitraged across exchanges, so it matches Binance's.
- **Funding from Binance's monthly archive** (`fundingVenue: binanceArchive`,
  `data.binance.vision`), four zip files. Funding is not arbitraged: Deribit's perp has no fixed
  interest term and pays about 1.8 pp below Binance, so it must not stand in for the spread, which
  the premiums were fitted to. A month's file appears around 08:00 UTC on the 1st of the next, so
  the window ends up to a month back. The model owner accepted that; `quote_today.py` did the same.

- `local-simulation`: prices and logs.
- `production`: also reports to `CreTenorPricingFeed` at `receiver`:
  `abi.encode(uint256 observedAt, int256[] centers, uint256[] ups, uint256[] los, uint8[] sources)` per
  tenor (30, 60, 90), premiums from `premiumPairs` at `premiumLevel`, sources 0 boros, 1 basis+spread,
  2 midpoint, 3 reversion. `report.test.ts` pins the encoding against `cast abi-encode`, and the
  receiver's Foundry suite accepts the same bytes.

```bash
cre workflow simulate hl-pricing --target local-simulation --non-interactive --trigger-index 0
```

Deploy: pin the feed at deploy, as in hl-funding's README: set `receiver` in `config.staging.json` to
the deployer's next CREATE address, `cre workflow hash hl-pricing --target staging-settings`, then
`deploy-cre-pricing-feed --workflow-id <ID>` (packages/hardhat) and `cre workflow deploy hl-pricing
--target staging-settings`. Staging: `hl-pricing-staging` (workflow ID `0x00b9e8fd…ed08`) →
`CreTenorPricingFeed_hl_btc_v2` (`0xA6c04B4Bb0E8C0656f140a4BCf32f631D40d5208`). Not running: deleted from
the registry on 2026-11-04 to free a slot for `hl-funding-eth-staging`, so the feed is stale. To restore
it, free a slot and run `cre workflow deploy` as above; re-pin the feed if the printed ID differs.
A staging run makes at most 13 of the 15 HTTP calls CRE allows (Hyperliquid 6, Boros 2, Deribit 1,
archive 4). The deployed DON's response limit sits below the documented 250 KB (a ~107 KB response
failed); archive files are about 1 KB.

## Before production

- **Revisit the funding staleness (daily tail).** With the monthly archive, the spread ignores the
  current month: six days into October the 90d center was 7.72 against 7.96 with October included,
  and the gap grows through the month. The archive publishes the 1-minute premium index daily
  (`daily/premiumIndexKlines/BTCUSDT/1m/`, ~28 KB, by ~08:00 UTC the next day), and Binance funding
  is rebuilt from it as the weighted average of the 8h interval's 1-minute premium index (weights
  1..480) + clamp(0.01% − that average, ±0.05%); September rebuilt this way averaged 5.48% against
  5.51% published. One file per day exceeds the call budget late in a month, so it needs on-chain
  memory: a daily run rebuilds yesterday's prints and stores them in the pricing feed, and the hourly
  run reads them back with an EVM read. That is a receiver change and redeploy.
