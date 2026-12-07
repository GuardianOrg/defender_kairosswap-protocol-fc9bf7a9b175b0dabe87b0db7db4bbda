# @kairosswap/sdk

TypeScript SDK for [KairosSwap](https://kairosswap.com), on-chain interest rate swaps: read
markets and positions, quote swaps exactly as the contracts price them, and build the
transactions to trade, provide liquidity and manage position NFTs.

- **viem-native.** Bring your own `PublicClient` / `WalletClient`. Works in Node 18+ and browsers.
- **Exact.** The swap math mirrors `SwapFormulas.sol` to the wei. It is fuzz-tested against the
  compiled Solidity (see [Verification](#verification)).
- **Composable.** Every transaction is a plain `{ address, abi, functionName, args }` object you
  can send with viem or wagmi, or batch through a Safe or smart account.
- **React optional.** `@kairosswap/sdk/react` adds wagmi + TanStack Query hooks. The core never imports React.
  Like wagmi, the React entry is ESM-only (`import`, not `require`); the core ships ESM and CommonJS.

Supported chains: Ethereum mainnet (1), Base (8453), Sepolia (11155111).

## Install

```bash
npm i @kairosswap/sdk viem
# React apps also need:
npm i wagmi @tanstack/react-query
```

## Concepts and units

| Thing | Representation |
|---|---|
| Rates, fees, risk premium, utilization | signed `bigint` WAD: `1e18` = 100% APR. Rates can be negative. |
| Leverage multiplier, share prices | `bigint` WAD: `2e18` = 2x |
| Token amounts (notional, collateral, LP shares) | `bigint` in the swap token's decimals (USDC/USDT: 6) |
| Floating-rate indices | `bigint` RAY (`1e27`) |
| Times | unix seconds |

Markets come in **pairs** created together and linked by `correspondingMarketId`:

- **`BUY_FIXED`**: the buyer **pays fixed**, receives floating. Use it to lock a borrow rate or bet on rates rising.
- **`BUY_FLOATING`**: the buyer **receives fixed**, pays floating. Use it to lock a yield or bet on rates falling.

A buyer posts collateral of roughly `notional × rate × term / leverage`, plus a prefunded liquidation
bounty and an upfront protocol fee. Liquidity providers deposit the swap token into a market's pool,
which takes the other side.

**Listed markets.** By default every market read returns only the markets the Kairos app lists.
Pass `includeUnlisted: true` to see everything on-chain. Unlisted markets include test, retired and
third-party markets, so treat them as unvetted. Chains with no listed markets return `[]`.

## Quick start

```ts
import { createPublicClient, createWalletClient, custom, http, parseUnits } from "viem";
import { mainnet } from "viem/chains";
import { createKairosClient, formatRate } from "@kairosswap/sdk";

const publicClient = createPublicClient({ chain: mainnet, transport: http(RPC_URL) });
const transport = custom(window.ethereum!);
const [account] = await createWalletClient({ chain: mainnet, transport }).requestAddresses();
const walletClient = createWalletClient({ account, chain: mainnet, transport });

const kairos = createKairosClient({ publicClient, walletClient });

// Markets, as pay-fixed / receive-fixed pairs
const pairs = await kairos.getMarketPairs();
const market = pairs[0]!.payFixed!;

// Quote 10,000 USDC notional, then open the swap (approval included)
const { quote, calls } = await kairos.prepareBuySwap({
  marketId: market.id,
  notional: parseUnits("10000", 6),
  account,
});
console.log(`pay ${formatRate(quote.fixedRate)} fixed, posting ${quote.totalRequired} units`);
await kairos.send(calls);
```

`prepareBuySwap` reads every input `buySwap` uses at one pinned block:
- the market's own base rate;
- the twin market's base rate (buyer collateral is sized off the larger magnitude of the two);
- the seasoned utilization fee;
- the risk premium oracle;
- the protocol fee rate;
- available liquidity.

It then applies slippage bounds the way the Kairos app does (`DEFAULT_SLIPPAGE`: 10 bps on the
rate, 10 bps on the markup, 50 bps on total tokens pulled). Pass `slippage: { rateBps: null }` to
disable a bound. It throws before you sign if `buySwap` would revert on capacity (E508) or on
dust (E503).

## Recipes

### Without the client wrapper

Every method is also a standalone function that takes a viem client, viem-actions style:

```ts
import { getSwapQuote, buildBuySwapArgs, buySwapCall, getApprovalCalls } from "@kairosswap/sdk";

const quote = await getSwapQuote(publicClient, { marketId, notional });
const args = buildBuySwapArgs(quote, { onBehalfOf: account, slippage: { totalInBps: 25 } });
const approvals = await getApprovalCalls(publicClient, {
  token: quote.swapToken, owner: account, spender: SWAP_CORE, amount: args.approvalAmount,
});
const buy = buySwapCall(1, args); // { address, abi, functionName: "buySwap", args }
```

### Close a position

```ts
// Early exit: simulates the exit and floors what you get back at the preview minus 50 bps
const { preview, calls } = await kairos.prepareEarlyExit({ swapId, account });
await kairos.send(calls);

// At expiry anyone can settle; the payout goes to whoever is owed
await kairos.send(kairos.prepareSettle([swapId]));
```

### Provide liquidity

```ts
const { preview, calls } = await kairos.prepareSupply({ marketId, amount: parseUnits("5000", 6), account });
await kairos.send(calls);

import { FULL_EXIT_AMOUNT } from "@kairosswap/sdk";
const exit = await kairos.prepareWithdraw({ marketId, amount: FULL_EXIT_AMOUNT, account });
```

`prepareSupply` refuses a wiped pool, one with outstanding shares and almost no collateral, where
a deposit would be diluted into worthless shares. `prepareWithdraw` always floors the collateral
received, because SwapCore turns any amount at or above your position's value into a full exit.

Deposits and withdrawals revert with E415 while the market has expired swaps nobody has settled
yet. Settle those first; anyone can:

```ts
const stale = await kairos.getSettleableSwapIds({ marketId });
if (stale.length) await kairos.send(kairos.prepareSettle(stale));
```

### Position NFTs

```ts
await kairos.send(await kairos.prepareWrap({ swapId, account }));  // authorizes the wrapper on first use
const nfts = await kairos.indexer.getWrappedPositions({ chainId: 1, owner: account });
await kairos.send(await kairos.prepareRedeem(tokenId));             // claims any escrow first
```

### History and analytics (indexer and API)

```ts
const swaps = await kairos.getSwapsByOwner(account);              // all pages, newest first
const lp = await kairos.indexer.getLpEvents({ chainId: 1, account });
const daily = await kairos.indexer.getMarketDailyMetrics({ chainId: 1, marketIds: [marketId] });
const rates = await kairos.api.getHistoricalSwapRates({
  chainId: 1, marketId, timeframe: "1h", from: Date.now() - 7 * 86_400_000,
});
```

Indexer amounts come back as `bigint`. Fields that aren't known yet are `null`, never `0`.

### Errors

```ts
import { describeError, parseKairosError } from "@kairosswap/sdk";

try {
  await kairos.send(calls);
} catch (e) {
  parseKairosError(e); // { name: "E513", message: "..." } for any Kairos revert
  console.error(describeError(e));
}
```

### React

```tsx
import { KairosProvider, useKairosClient, useSwapQuote, useKairosTransaction } from "@kairosswap/sdk/react";

// Inside your WagmiProvider + QueryClientProvider:
<KairosProvider>
  <App />
</KairosProvider>;
```

```tsx
function OpenSwap({ marketId, notional, account }) {
  const kairos = useKairosClient();
  const quote = useSwapQuote({ marketId, notional }); // refreshes every 12 s
  const tx = useKairosTransaction();                   // sends with the connected wagmi wallet

  const open = async () => {
    const { calls } = await kairos!.prepareBuySwap({ marketId, notional, account });
    tx.send(calls); // progress: tx.step / tx.totalSteps / tx.hashes; errors: tx.errorMessage
  };
  // ...
}
```

The provider builds its client from wagmi's public client, so it has no wallet and `client.send`
is unavailable there. Send through `useKairosTransaction`, which uses the connected wallet,
refuses a wallet on the wrong chain, and invalidates Kairos queries once anything is mined.

Hooks: `useMarkets`, `useMarket`, `useMarketPairs`, `usePoolState`, `useReferenceRate`,
`useSwapQuote`, `useSwapPosition`, `useSwapNetAmount`, `useLpPositions`, `useSwapsByOwner`,
`useWrappedPositions`, `useHistoricalSwapRates`. Each takes react-query options as its last
argument. Query keys start with `["kairos", chainId]`; use `kairosQueryKeys` to invalidate them.

### Lower level

- `getKairosContracts(chainId)` gives `{ address, abi }` for SwapCore, Views, SwapPositionWrapper and Admin.
- `swapCoreAbi`, `viewsAbi`, `swapPositionWrapperAbi`, `adminAbi` and `deployments` are exported `as const`, so viem infers every type.
- `calculateBuyerCollateral`, `calculateUtilizationFee`, `calculateAvailableLiquidity` and the other `SwapFormulas` mirrors work without an RPC. For a real quote, use `getSwapQuote`: it reads the seasoned utilization fee from chain, and that EMA can't be reproduced off-chain.

## Compliance

This SDK talks to public smart contracts and public data endpoints only. The Kairos app's own
terms acceptance, geographic restrictions and wallet screening are **not** part of the SDK.
Integrators are responsible for their own compliance obligations.

## Verification

- The `SwapFormulas` mirrors are tested against vectors captured from the compiled contract. Every
  mirrored function (results and reverts) was also diffed against the contract running in an EVM,
  compiled with the production settings: 100,000 random cases, zero mismatches.
- ABIs, addresses and the market list are generated from the KairosSwap deployments, and generation
  fails if a contract's interface differs between chains.

## License

MIT
