# Changelog

## 0.1.0 (2026-10-14)

Initial release, extracted from the Kairos app.

- Contract reads: markets and pairs, pool state, base/reference rates, swap positions, LP positions, position NFTs.
- `getSwapQuote` / `buildBuySwapArgs`: buySwap pricing and slippage bounds, matching the contracts.
- Transaction builders for buySwap, early exit, settlement, LP supply/withdraw, escrow, authorization and the position wrapper; `getApprovalCalls` (USDT-safe); `sendCalls`.
- `createKairosClient` with `prepare*` flows.
- Indexer (GraphQL) and REST API clients for history, LP events, liquidations, daily metrics, token prices and historical swap rates.
- SwapFormulas mirrors, verified against the compiled Solidity.
- Revert decoding for every Kairos error code.
- `@kairosswap/sdk/react` (ESM-only, like wagmi): provider, query hooks and a transaction hook.
