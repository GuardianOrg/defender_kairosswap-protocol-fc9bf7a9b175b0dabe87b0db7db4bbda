# Plan: wallet position discovery on /fix-rate (+ `desired_markets` demand log)

Branch: `claude/fixed-rate-yield-debt-widget-mm8j41` (off `dev`). Scope: `packages/nextjs`,
`packages/api`, `infra/schema/migrations`. No contract or indexer changes.

## What exists today (scout)

| Area | Today | Gap |
|---|---|---|
| Debt prefill | `useAaveUserDebt` (utils/fixRate.ts) introspects the selected market's reference oracle: `downstream()` → `pool()` / `borrowToken()` → `getUserReserveData`. | **Dead on mainnet.** Live markets point at `UpgradableTenorRateOracle → IndexBaseRateV1`, which has neither `pool()` nor `borrowToken()`, so every read fails (allowFailure) and nothing is ever prefilled. Aave-only, debt-only, one reserve at a time. |
| Rate-source picker | `useFixRateMarketGroups` groups BUY_FIXED markets by (reference oracle, swapToken) and labels them from `description()` (`Aave V3 Ethereum USDC index-TWAR base rate…`). | Nothing ties a wallet's positions to a group. |
| Live markets | Mainnet: Aave V3 USDC + USDT borrow (1d/30d/60d/90d). Base: test markets on Aave/Compound/Morpho USDC borrow + Aave USDC **supply** indices. | No prod supply-side ("lock my yield") market yet; the fix-rate page only quotes BUY_FIXED. |
| Backend | Express API (`packages/api`) on MySQL, Pyway migrations (`infra/schema/migrations`, next = `V8_00`). Existing POST pattern: `routes/terms.ts` (validation → `db.query` → 201/409). | No demand-capture table. |
| Known addresses in repo | Aave V3 data providers (mainnet `0x0a16…bECD`, Base `0x0F43…C73A`), Comets (mainnet/Base cUSDCv3), Morpho Blue singleton + 4 mainnet / 3 Base USDC market ids (`deploy/dev/04_deploy_pool_rate_oracles.ts`), Lido stETH/wstETH. | Everything else must come from public docs — the container has no RPC access, so a verify script is part of the deliverable. |

## Improved proposal

1. **Registry, not oracle introspection.** A declarative `PositionSourceAdapter` per venue, keyed
   by chain id, listing *probes*. Two probe styles as requested — `erc20BalanceProbe` (debt/receipt
   tokens that are 1:1 with the underlying) and `callProbe` (direct view call) — plus composites
   for share-based venues (ERC-4626, Morpho Blue shares, cToken exchange rates). All probes on a
   chain run in **one multicall** (`useReadContracts`, allowFailure) and duplicate calls are merged.
   Adding a venue = one file exporting an adapter + one line in the registry.
2. **Debt *and* yield in the same pass.** A yield position with no market is the strongest
   `desired_markets` signal we can capture, so detect both sides from day one.
3. **Match by venue + asset + side, never by market id.** `venueMatch` regex against the
   reference oracle's `description()`, asset == `swapToken`, and side ↔ rateType (debt → BUY_FIXED
   on a borrow index, yield → BUY_FLOATING on a supply index). Optional `descriptionMatch` on a
   probe for venues where the market is finer than the asset (Morpho collateral). New markets
   light up automatically; when the BUY_FLOATING quote path lands on /fix-rate, yield positions
   match with no adapter changes.
4. **Select box UX.** One "Detected in your wallet" select above the amount. Matched positions are
   selectable and, on select, set asset + rate source + amount. Unmatched positions appear as
   disabled options under "No market yet — noted". If exactly one matched position exists and
   the user hasn't typed, it is auto-selected once per (wallet, chain). Editing the amount keeps a
   one-click "Use detected balance" link (existing behaviour, generalised).
5. **`desired_markets` as an upsert, not an event log.** Unique key
   (wallet, chain, protocol, asset, side) with `first_seen_at`, `last_seen_at`, `seen_count`,
   latest `amount_raw` / `amount_usd`, `source_address`, `surface`. Demand can be sized
   (`SUM(amount_usd) GROUP BY protocol, asset_symbol, side`) without one row per page view.
   Rate-limited per IP; the address is self-reported (no wallet signature — it's telemetry, and a
   signature prompt for telemetry is worse UX than a spoofable row).
6. **Verify script.** `pnpm --filter @se-2/nextjs verify:positions` reads `symbol()/decimals()`
   for every registry asset and dry-runs every probe against an RPC. Run it before enabling any
   adapter whose addresses came from public docs rather than this repo (marked in the registry).

## Yield / debt sources — recommendation

Tier 1 (shipped in this PR, mainnet + Base where the venue exists):

| Venue | Probe | Side | Notes |
|---|---|---|---|
| Aave V3 | `getUserReserveData` on the Pool Data Provider (repo address) | debt + yield | USDC, USDT, DAI, WETH (mainnet); USDC, WETH, cbBTC (Base). Matches live markets today. |
| Aave V4 | Spoke `getUserTotalDebt` / `getUserSuppliedAssets` per reserve; the reserve table is **discovered** on-chain (`getReserveCount` + `getReserve(i)`, cached per session) because reserve ids are not in any address book | debt + yield | Main, Bluechip, Lido/EtherFi/Kelp eSpokes, Ethena, Lombard BTC spokes (mainnet, addresses from bgd-labs/aave-address-book 2026-09). Every listed reserve, no per-asset config. |
| Compound V3 | `borrowBalanceOf` / `balanceOf` on each Comet | debt + yield | cUSDCv3 (repo), cWETHv3, cUSDTv3; Base cUSDCv3 (repo), cWETHv3, cUSDbCv3 |
| Morpho Blue | `position(id,user)` + `market(id)` share math | debt + yield | Repo market ids: wstETH/WBTC/cbBTC/tBTC → USDC (mainnet), ETH/cbBTC/LBTC → USDC (Base) |
| MetaMorpho | ERC-4626 | yield | Steakhouse USDC (mainnet), Moonwell Flagship USDC (Base) |
| SparkLend | Aave-V3-fork data provider | debt + yield | DAI, USDC, USDS, WETH (mainnet) |
| Sky | ERC-4626 | yield | sDAI (DSR), sUSDS (SSR) |
| Ethena | ERC-4626 | yield | sUSDe → USDe |
| Fluid | ERC-4626 fTokens | yield | fUSDC, fUSDT (mainnet). Vault debt is NFT-based — tier 2. |
| Compound V2 (legacy) | `borrowBalanceStored` / `balanceOf × exchangeRateStored` | debt + yield | cUSDC, cDAI, cUSDT — still carries debt, rates ~0 |
| Moonwell (Base) | Compound-V2 style | debt + yield | mUSDC, mWETH |
| Lido | stETH balance, wstETH × `stEthPerToken` | yield (ETH) | There is already an `eth_staking` risk oracle on Base — a natural next market |

Tier 2 (add when there is a market or the demand log says so): Euler V2 EVaults (`debtOf` +
ERC-4626), Fluid vault debt (positions are NFTs → `FluidVaultResolver`), Seamless (Base, Aave
fork), Aave V3 Lido/EtherFi instances, Maple syrupUSDC, Pendle PT holders (already fixed — a
*variable*-rate upsell, not a fix-rate lead), Venus/Kamino/etc. once those chains are targets.

Discovery beyond a static registry (tier 3): Morpho's GraphQL API and DeBank/Zerion/Zapper
portfolio APIs enumerate a wallet's positions across every market/vault without us listing
addresses. Best done server-side (keys, rate limits) as a `/wallet-positions` API route that
returns the same `DetectedPosition` shape, so the widget doesn't change.

Follow-ups this PR deliberately leaves out: multi-chain scan with a "switch network" hint,
the BUY_FLOATING ("lock my yield") quote path on /fix-rate, an internal `GET /desired-markets`
aggregate for a dashboard, and health-factor / liquidation-buffer hints next to a detected debt.

## Tasks

- [x] `utils/walletPositions/` — types, probe builders, adapters, registry, `useWalletPositions`, matcher, `reportDesiredMarket`
- [x] `components/DetectedPositionsSelect.tsx` — the select box
- [x] `/fix-rate` integration; retire `useAaveUserDebt` (superseded, dead on mainnet)
- [x] `FixRateMarketGroup.rateType` + `rateKind` (borrow/supply) for side-aware matching
- [x] API: `POST /desired-markets` (rate-limited upsert) + `no-store`; README route table
- [x] Migration `V8_00__desired_markets.sql`
- [x] Pure-function tests (`test:positions`, wired into root `next:test`) + `verify:positions` RPC script
- [x] `pnpm next:lint`, `pnpm next:check-types`, `pnpm next:test`, API `tsc`

## Review round 1 (PR #1285 bot comments)

- Compound V2 `venueMatch` also matched every Comet oracle ("COMPOUND USDC Borrow APR") → a V2
  borrower could be prefilled into a V3 swap. Now V2 requires an explicit "V2"; V3 excludes it.
  Same hardening for Aave: V3 excludes explicit V2/V4 tags, V4 requires "Aave V4".
- Demand reports collided on the DB key (stETH + wstETH → lido/WETH/yield; all Morpho USDC
  markets → morpho-blue/USDC/debt) and only the first survived. Reports are now aggregated per
  key on the client (amounts and USD summed) before posting.
- Aave V4 added (see table). Framework gained an optional per-adapter *discovery* round for
  venues whose reserve table lives on-chain.

## Review

- `pnpm --filter @se-2/nextjs check-types` ✓, `lint --max-warnings=0` ✓, `test:positions` ✓ (46 checks),
  API `tsc --noEmit` ✓.
- `pnpm next:build` could not be trusted in the sandbox: the frozen install is blocked (proxy 403 on
  the `era-contracts` GitHub tarball hardhat pulls), and the non-frozen install it fell back to
  resolves a `@noble/curves` / `@noble/hashes` pair that fails webpack inside wagmi's Safe connector
  — nothing in the trace is from this change. CI's frozen install is the real check.
- No RPC access from the sandbox, so registry addresses that are not already in this repo (Spark,
  Sky, Ethena, Fluid, Compound V2, Moonwell, mainnet cUSDTv3/cWETHv3, MetaMorpho vaults) are
  unverified on-chain. Run `RPC_URL_1=… RPC_URL_8453=… pnpm --filter @se-2/nextjs verify:positions`
  before merging; a wrong address only costs a missed detection, never a wrong number.
- `useAaveUserDebt` was removed from `utils/fixRate.ts`: its only consumer was /fix-rate and it was
  already dead against the mainnet oracle stack.
