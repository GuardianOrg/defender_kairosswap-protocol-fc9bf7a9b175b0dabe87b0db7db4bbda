# Plan: Early-access launch tasks (frontend)

Branch: `claude/optimistic-galileo-5cip2f` (off `dev` @ 706ab11). Scope: `packages/nextjs` only
(plus a small API route). No contract, indexer, or infra changes.

## Findings from the scout

| Area | What exists today | Gap |
|---|---|---|
| Market whitelist | `market_whitelist.json` (empty ⇒ gate OFF) + `utils/marketWhitelist.ts` `useMarketWhitelist()`; consumed by `app/market/home/page.tsx` (list + Earn) and `app/market/[marketId]/page.tsx` (Unknown Market modal + banner, session-scoped ack) | Not chain-scoped; no prod/dev distinction; no "Prod Only" toggle; the mainnet 1d USDC market ids are not in the repo (indexer is unreachable from this container) |
| Homepage metrics | `hooks/useProtocolHeroStats.ts` → `useProtocolMetrics()` with **no chain filter** (sums `protocolMetrics` across every indexed chain) + on-chain SwapCore token balances on the active chain | Protocol-wide; must aggregate only whitelisted markets |
| Networks | `NEXT_PUBLIC_ENABLED_CHAINS` (Amplify console, not in repo) filters `getTargetNetworks()`; `MarketNetworkFilter` and the "Switch Network" row in `AddressInfoDropdown` already hide at ≤1 network | `getTargetNetworks()` falls back to **all four chains** when the env var is unset/malformed; RainbowKit `initialChain={base}` hard-coded; zustand store seeds `targetNetwork = base` (corrected client-side by an effect); `AutoSwitchToAllowedChain` re-parses the env var itself; docs/comments say "production: base" |
| Early access gate | Nothing. Patterns to reuse: `components/Modal.tsx`, `UnknownMarketModal` (non-dismissible), `app/api/compliance/route.ts` (rate limiter + origin check) | Build modal + `localStorage` marker + API endpoint with 10 static codes |

Evidence prod = **Ethereum mainnet**: `NetworkBanner` ("Now Trading on Ethereum Mainnet"), hero pill
("Live on Ethereum Mainnet"), `deployments/mainnet/*_aave_v3_usdc_borrow_1d_{up,lo}.json`, indexer
mainnet `startBlock: 25856185`. `.env.example` still says `production: NEXT_PUBLIC_ENABLED_CHAINS=base` (stale).

## Task 1 — Market whitelist: prod-only markets + "Prod Only" dev toggle

- [x] `market_whitelist.json` → chain-keyed: `{ "1": ["<BUY_FIXED 1d USDC>", "<BUY_FLOATING 1d USDC>"], "8453": [], "11155111": [], "31337": [] }`
      (chainId strings → lowercase market ids). Document the shape at the top of `utils/marketWhitelist.ts`.
- [x] `useMarketWhitelist()` becomes env + chain aware:
      - `enforced` = `NEXT_PUBLIC_ENV === "prod"` **OR** dev toggle on (`localStorage kairos:prodOnlyMarkets === "true"`, held in a small zustand store so every consumer re-renders on flip — no reload).
      - `isWhitelisted(id)` checks the **active chain's** list (`useTargetNetwork`).
      - Prod is fail-closed: an empty list for the active chain shows **no** markets (existing "No markets in this app's allowlist" empty state). Dev with toggle off: everything.
      - Keep the pure `isMarketWhitelisted(chainId, id)` helper for non-hook call sites.
- [x] `ProdOnlyToggle` (DaisyUI `toggle` + "Prod Only" label) in the markets filter bar, rendered only when `NEXT_PUBLIC_ENV !== "prod"`. Persists to localStorage.
- [x] **Leak audit** — every surface that lists, ranks, tickers, or aggregates markets must go through the whitelist when enforced:
      `app/market/home/page.tsx` (Buy + Earn tables, Hero props), `components/heroes/HeroTicker.tsx`, `components/heroes/HeroLiveMarkets.tsx` (Hot Markets / Top Yields rails — check they don't refetch all ids on their own), `components/landing/LandingHero.tsx` + `components/landing/*`, `app/market/list/page.tsx`, `app/market/predictions/page.tsx` + `PredictionCards`, `components/MarketsTableCombined.tsx`, `app/portfolio/page.tsx` (positions in off-list markets stay visible but must not render an off-list market as a link/row without the unknown marker — decide: keep positions, mark market), `app/leaderboard`, `app/vaults/*` + `VaultMarketAllocations`, `app/fix-rate` + `utils/fixRate.ts`, `app/nft/page.tsx`, `components/SupplyLiquidityWidget.tsx`, `components/OrderWidget.tsx` (sibling/corresponding market links), `MarketDropdownOption`, `app/sitemap.ts`, `useRecentSwapCounts` / `useAllMarketLifetimeVolume` consumers. `app/tools/**` is dev-only (Amplify deletes it on `main`) — leave alone.
- [x] Direct link to an off-list market keeps working and shows the existing `UnknownMarketBanner` + `UnknownMarketModal` (already wired in `app/market/[marketId]/page.tsx`); verify it fires under the new chain-scoped check on both prod and dev-with-toggle.
- [x] `.env.example` / comments: document prod behaviour.
- [ ] Verify: `pnpm next:lint --max-warnings=0`, `pnpm next:check-types`, `pnpm next:build`; manual: toggle on dev with a sepolia id in the list → only that pair shows everywhere.

## Task 2 — Homepage metrics from whitelisted markets only

- [x] `useProtocolHeroStats`: when the whitelist is enforced, replace the protocol-wide numbers with per-market aggregates for the active chain's whitelisted ids (`hooks/useIndexer.ts` `useMarketSetMetrics` + `useProtocolMetrics(chain, enabled)`; `hooks/useProtocolHeroStats.ts` `useAllowlistedCollateralUsd`):
      - **Total Volume Swapped** = Σ `marketMetricsDaily.volumeOpenedUsd` (`where: { chain, marketId_in }`, paginate 1000/page).
      - **Swaps Initiated** = Σ `marketMetricsDaily.swapsOpened` (same rows).
      - **Collateral Posted** = Σ `pool.totalCollateral` (on-chain `SwapCore.markets(id)` reads pinned to the active network — `useAllMarketsData` follows the wallet's chain) + Σ open swaps' `buyerCollateral` + `liquidationBounty` (indexer `swapss(where: { chain, marketId_in, status: "open" })`), USD via `useTokenPrices` (1:1 fallback as today).
      - Loading renders "—" as today; a failed fetch also renders "—" (never a guessed $0). Zero allowlisted ids → $0 / 0 / $0. When not enforced (dev, toggle off) the protocol-wide path is unchanged (and the allowlist queries are not issued).
- [x] Both heroes (`components/heroes/Blueprint.tsx`, `KairosV1Hero.tsx`) and the landing hero consume the hook unchanged.
- [ ] Verify with dev toggle: numbers change when flipping; sanity-check the mainnet pair sums against `/tools/protocol-metrics` once ids are in.

## Task 3 — Prod shows mainnet only; no page defaults elsewhere; single-network UX

- [x] `getTargetNetworks()`: when `NEXT_PUBLIC_ENV === "prod"` and `NEXT_PUBLIC_ENABLED_CHAINS` is unset or matches nothing → **mainnet only** (fail closed), never "everything". Apply the env filter during SSR too (only the `isDev`/localhost bypass needs `window`) so server and client agree.
- [x] `AutoSwitchToAllowedChain` reuses `getTargetNetworks()` instead of re-parsing the env var.
- [x] RainbowKit `initialChain`: first **enabled** network, not hard-coded `base`.
- [x] Store seed: `targetNetwork` initialised from the first enabled network (so no base RPC reads before the corrective effect on prod).
- [x] Audit every route for hard-coded chains (`chains.base`, `8453`, `sepolia`, `mainnet.id`, `?chain=`), default-network assumptions, and `deployedContracts[<literal chainId>]`: `/`, `/markets`, `/earn`, `/market/[id]`, `/portfolio`, `/leaderboard`, `/vaults`, `/fix-rate`, `/nft`, `/settings`, `/faucet`, `/blockexplorer`, header/footer.
- [x] Single-network UX: `MarketNetworkFilter` hidden (already), `AddressInfoDropdown` "Switch Network" hidden (already), `NetworkOptions`/`WrongNetworkDropdown` still offers the one allowed chain when the wallet is elsewhere (correct — keep). Confirm `NetworkInfo` footer text and `NetworkBanner` copy match mainnet.
- [x] Docs: `.env.example`, `scaffold.config.ts`, `networks.ts` comments → "production: mainnet".
- [x] **Confirmed by Vince (2026-09-09)**: the Amplify `main` branch env has `NEXT_PUBLIC_ENV=prod` and `NEXT_PUBLIC_ENABLED_CHAINS=mainnet`. Note: before this branch the value `mainnet` matched nothing (viem names chain 1 "Ethereum"), so the switcher fell through to every chain; the parser now accepts the indexer key too and fails closed on prod.

### Prod network checklist

What the code now guarantees on a prod build (`NEXT_PUBLIC_ENV=prod`):
- `getTargetNetworks()` returns **mainnet only** when `NEXT_PUBLIC_ENABLED_CHAINS` is unset or matches nothing (never the full scaffold list). The env filter also applies during SSR; only the localhost/`isDev` bypass is client-only (dev-only hydration trade-off, documented in `networks.ts`).
- The zustand store seeds `targetNetwork` from the first enabled network, RainbowKit's `initialChain` follows the store, and `AutoSwitchToAllowedChain` derives its allowlist from `getTargetNetworks()` — nothing renders, reads, or proposes Base before the first effect.
- wagmi's default chain (what a bare `usePublicClient()` / `useChainId()` resolves to with no wallet) leads with the first enabled network (`services/web3/wagmiConfig.tsx`), and once wagmi's status settles on `disconnected`, `AutoSwitchToAllowedChain` pins it to the browse network. Independently of that, every `usePublicClient()` outside `app/tools/**` is now pinned to `targetNetwork.id`, so a wallet sitting on a disallowed chain (or a `wagmi.store` chainId persisted from a Base-era session) can no longer route the app's contract reads to Base.
- `?chain=` deep links accept the same tokens as `NEXT_PUBLIC_ENABLED_CHAINS` (`1`, `ethereum`, `mainnet`).
- `useTargetNetwork` follows the wallet only onto an enabled network. A wallet on any other chain leaves the browse network alone: the header shows the "Wrong network" dropdown offering the enabled chain and the auto-switch prompts the hop once wagmi reports `connected` (keyed on `status`, so a wallet that auto-reconnects on a disallowed chain is prompted too).
- Single-network UX: `MarketNetworkFilter` and the "Switch Network" row hide at one enabled network; `WrongNetworkDropdown` keeps "Switch to Ethereum". `/settings` approves the active chain's USDC (was hard-coded to Base USDC).

The ONE thing the operator must confirm, in the Amplify console for the `main` branch: `NEXT_PUBLIC_ENV=prod` and `NEXT_PUBLIC_ENABLED_CHAINS=mainnet`. A missing var is now safe (mainnet fallback); an explicit `base` there would still expose Base.

## Task 4 — Early-access code gate on the market page

- [x] API: `app/api/early-access/route.ts` — `POST { code }` → `200 { ok: true }` / `401 { ok: false }`; codes in `app/api/early-access/codes.ts` (10 static codes, format `KAIROS-XXXX-XXXX`, matched case-insensitively after trim); `createRateLimiter` (e.g. 10/min/IP) + `isAllowedOrigin` like the compliance route; never echoes the list. (Alternative if preferred: Express `packages/api/src/routes/earlyAccess.ts` — deploys to EB on push to dev/main.)
- [x] `components/EarlyAccessModal.tsx`: non-dismissible `Modal`, code input (`input input-bordered`), submit → fetch endpoint; on success write `localStorage kairos:earlyAccess = <iso date>` and close; on failure inline error; "Back to markets" escape link. Shown on `/market/[marketId]` before any other modal (Unknown Market comes after). Never asks again once the marker exists.
- [x] Gate logic lives in `utils/earlyAccess.ts` + `components/EarlyAccessGate.tsx` (hostname rule, storage-unavailable fallback like `termsAcceptance.ts`; tester opt-in via `kairos:earlyAccessPreview`).
- [x] Verify: lint/types pass; route exercised against a local `next dev`: good code 200, bad code 401, malformed body 400, 11th request in a minute 429 (rate limiter runs before the match). Modal flow verified by code review; live check on prod is the remaining manual step.

## Verification (all tasks)
`pnpm next:lint --max-warnings=0 && pnpm next:check-types && pnpm next:test && pnpm next:build` from repo root; review section appended below when done.

## Review (2026-09-09)

**Shipped on `claude/optimistic-galileo-5cip2f` (PR #1229), frontend only.**

- Task 1 — allowlist: chain-keyed `market_whitelist.json` (mainnet pair seeded), `useMarketWhitelist()` enforced on prod / dev toggle, fail closed. Leak audit covered the hero ticker and rails, landing page, legacy `/market/list` + `/market/predictions`, `MarketsTableCombined`, fix-rate picker, portfolio (own positions stay visible by design), vaults (unsupported on prod chains), sitemap (no market URLs). Off-list direct links land behind the existing `UnknownMarketModal` + `UnknownMarketBanner`; the modal effect now assigns state from the resolved chain so a stored ack survives reloads and a market allowlisted on the real chain never shows it. Hero shows an explicit empty state when the allowlist leaves nothing.
- Task 2 — metrics: `useProtocolHeroStats` switches to per-market aggregates (`useMarketSetMetrics`: `marketMetricsDaily` volume + swaps, open-swap buyer collateral; on-chain `markets(id).pool.totalCollateral`) whenever the allowlist is enforced; "—" on unknown, $0 only for a genuinely empty allowlist.
- Task 3 — networks: `getTargetNetworks()` accepts `mainnet`, applies the env filter in SSR, and fails closed to mainnet on prod builds; store seed, RainbowKit `initialChain` and wagmi's `chains[0]` follow the first enabled network; every `usePublicClient()` outside `app/tools/**` is pinned to `targetNetwork.id`; `AutoSwitchToAllowedChain` keys on wagmi `status` so auto-reconnects on a disallowed chain are prompted; `/settings` uses the active chain's USDC; metadata copy says Ethereum.
- Task 4 — early access: `POST /api/early-access` (10 static codes, origin check, 10/min/IP), `EarlyAccessGate` in the market layout, prod hostname only, `kairos:earlyAccess` marker, tester opt-in key. `Modal` body-scroll lock is reference-counted so stacked modals behave.

**Verification**: `pnpm next:lint --max-warnings=0`, `pnpm next:check-types`, `pnpm next:test`, `pnpm next:build` all green locally; CI runs the same plus contracts. The indexer is unreachable from the sandbox, so the two new GraphQL shapes were validated against existing `marketId_in` precedents — flip "Prod Only" on dev.kairosswap.com and watch the hero numbers shrink to the allowlisted pair as the remaining manual check.

**Follow-ups (not in this PR)**: `useAllMarketsData` drops failed reads and can misalign `markets[i]`/`marketIds[i]` for consumers that pair by index (only `MarketDirectionSelector` was hardened here); `components/MarketDropdownOption.tsx` has no consumers; `app/portfolio/page.tsx` still logs to the console on render.
