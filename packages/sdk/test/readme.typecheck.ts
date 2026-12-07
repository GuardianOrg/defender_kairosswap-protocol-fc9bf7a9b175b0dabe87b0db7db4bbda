// Compile-only check that the README quick start type-checks against the public API.
import { createPublicClient, createWalletClient, custom, http, parseUnits, type EIP1193Provider } from "viem";
import { mainnet } from "viem/chains";
import { createKairosClient, formatRate, FULL_EXIT_AMOUNT } from "../src";

export async function quickStart(ethereum: EIP1193Provider, RPC_URL: string) {
  const publicClient = createPublicClient({ chain: mainnet, transport: http(RPC_URL) });
  const transport = custom(ethereum);
  const [account] = await createWalletClient({ chain: mainnet, transport }).requestAddresses();
  const walletClient = createWalletClient({ account: account!, chain: mainnet, transport });
  const kairos = createKairosClient({ publicClient, walletClient });
  const pairs = await kairos.getMarketPairs();
  const market = pairs[0]!.payFixed!;
  const { quote, calls } = await kairos.prepareBuySwap({ marketId: market.id, notional: parseUnits("10000", 6), account: account! });
  formatRate(quote.fixedRate);
  await kairos.send(calls);
  await kairos.prepareWithdraw({ marketId: market.id, amount: FULL_EXIT_AMOUNT, account: account! });
  const stale = await kairos.getSettleableSwapIds({ marketId: market.id });
  await kairos.send(kairos.prepareSettle(stale));
  await kairos.send(await kairos.prepareWrap({ swapId: stale[0]!, account: account! }));
  await kairos.indexer.getWrappedPositions({ chainId: 1, owner: account! });
  await kairos.api.getHistoricalSwapRates({ chainId: 1, marketId: market.id, timeframe: "1h", from: Date.now() - 7 * 86_400_000 });
}
