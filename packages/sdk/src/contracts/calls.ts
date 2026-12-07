/**
 * Transaction builders. Each returns `{ address, abi, functionName, args }`, which you can pass to
 * viem (`simulateContract`, `writeContract`, `encodeFunctionData`), to wagmi (`useWriteContract`),
 * or encode into a Safe / account-abstraction batch. Nothing here touches the network.
 *
 * Token approvals: buySwap and supplyCollateral pull the swap token from msg.sender with
 * transferFrom, so approve SwapCore first (see `approveCall` / `ensureAllowance`).
 */
import type { Address } from "viem";
import type { BuySwapArgs } from "../types";
import { getKairosContracts, toBytes32 } from "./shared";

/** Open a swap. Build `args` with `buildBuySwapArgs(await getSwapQuote(...), ...)`. */
export function buySwapCall(chainId: number, args: BuySwapArgs) {
  return {
    ...getKairosContracts(chainId).swapCore,
    functionName: "buySwap",
    args: [toBytes32(args.marketId, "marketId"), args.notional, args.onBehalfOf, args.rateBound, args.maxMarkup, args.maxTotalIn],
  } as const;
}

export interface EarlyExitRequest {
  swapId: string;
  /** Floor on the total returned to the buyer (collateral ± net + bounty); 0n disables it. */
  minExitAmount: bigint;
}

/** Close swaps before expiry. Requires the market to allow early exit. */
export function exitSwapEarlyCall(chainId: number, args: { requests: readonly EarlyExitRequest[]; onBehalfOf: Address }) {
  return {
    ...getKairosContracts(chainId).swapCore,
    functionName: "exitSwapEarly",
    args: [args.requests.map(r => ({ swapId: toBytes32(r.swapId, "swapId"), minExitAmount: r.minExitAmount })), args.onBehalfOf],
  } as const;
}

/** Settle expired swaps (permissionless; pays whoever is owed). */
export function makePaymentCall(chainId: number, args: { swapIds: readonly string[] }) {
  return {
    ...getKairosContracts(chainId).swapCore,
    functionName: "makePayment",
    args: [args.swapIds.map(id => toBytes32(id, "swapId"))],
  } as const;
}

/**
 * Pull a settlement payout SwapCore parked in escrow because the token transfer failed.
 * For wrapped positions use `wrapperClaimEscrowCall`.
 */
export function claimEscrowCall(chainId: number, args: { swapId: string }) {
  return {
    ...getKairosContracts(chainId).swapCore,
    functionName: "claimEscrow",
    args: [toBytes32(args.swapId, "swapId")],
  } as const;
}

/** Deposit LP collateral. Build `minSharesOut` with `supplySlippage`. */
export function supplyCollateralCall(
  chainId: number,
  args: { marketId: string; amount: bigint; onBehalfOf: Address; minSharesOut: bigint },
) {
  return {
    ...getKairosContracts(chainId).swapCore,
    functionName: "supplyCollateral",
    args: [toBytes32(args.marketId, "marketId"), args.amount, args.onBehalfOf, args.minSharesOut],
  } as const;
}

/**
 * Withdraw LP collateral. `amount = FULL_EXIT_AMOUNT` redeems every share. Build the slippage
 * arguments with `withdrawSlippage`.
 */
export function withdrawCollateralCall(
  chainId: number,
  args: {
    marketId: string;
    amount: bigint;
    onBehalfOf: Address;
    receiver: Address;
    minCollateralOut: bigint;
    maxSharesToRedeem: bigint;
  },
) {
  return {
    ...getKairosContracts(chainId).swapCore,
    functionName: "withdrawCollateral",
    args: [
      toBytes32(args.marketId, "marketId"),
      args.amount,
      args.onBehalfOf,
      args.receiver,
      args.minCollateralOut,
      args.maxSharesToRedeem,
    ],
  } as const;
}

/**
 * Let `operator` act on your SwapCore positions (status true) or revoke it. Wrapping a position
 * as an NFT requires authorizing the SwapPositionWrapper first.
 */
export function setAuthorizationCall(chainId: number, args: { operator: Address; status: boolean }) {
  return {
    ...getKairosContracts(chainId).swapCore,
    functionName: "setAuthorization",
    args: [args.operator, args.status],
  } as const;
}

/**
 * `approve` with no declared return value. USDT's approve returns nothing, so decoding the
 * standard `bool` output makes viem's simulation throw; ignoring the output works for every token
 * (a token that returns false still fails the later transferFrom).
 */
export const approveAbi = [
  {
    type: "function",
    name: "approve",
    stateMutability: "nonpayable",
    inputs: [
      { name: "spender", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [],
  },
] as const;

/** ERC-20 approve for `spender` (SwapCore for buys and deposits). Safe for USDT. */
export function approveCall(args: { token: Address; spender: Address; amount: bigint }) {
  return { address: args.token, abi: approveAbi, functionName: "approve", args: [args.spender, args.amount] } as const;
}

// ── SwapPositionWrapper (position NFTs) ────────────────────────────────────────────────

/**
 * Wrap an open swap you own into an ERC-721. Requires `setAuthorizationCall({ operator: wrapper,
 * status: true })` first. While wrapped, unwrap/exitEarly/redeem are restricted to the NFT holder;
 * ERC-721 approvals move the NFT but do not let the operator manage the position.
 */
export function wrapCall(chainId: number, args: { swapId: string }) {
  return { ...getKairosContracts(chainId).positionWrapper, functionName: "wrap", args: [toBytes32(args.swapId, "swapId")] } as const;
}

/** Burn the NFT and return the (unsettled) swap to the holder. */
export function unwrapCall(chainId: number, args: { tokenId: bigint }) {
  return { ...getKairosContracts(chainId).positionWrapper, functionName: "unwrap", args: [args.tokenId] } as const;
}

/** Settle an expired wrapped position and credit its payout to the NFT (permissionless). */
export function wrapperSettleCall(chainId: number, args: { tokenIds: readonly bigint[] }) {
  const wrapper = getKairosContracts(chainId).positionWrapper;
  return args.tokenIds.length === 1
    ? ({ ...wrapper, functionName: "settle", args: [args.tokenIds[0]!] } as const)
    : ({ ...wrapper, functionName: "settleBatch", args: [[...args.tokenIds]] } as const);
}

/** Exit a wrapped position early (NFT holder only). `minExitAmount` as in exitSwapEarly. */
export function wrapperExitEarlyCall(chainId: number, args: { tokenId: bigint; minExitAmount: bigint }) {
  return {
    ...getKairosContracts(chainId).positionWrapper,
    functionName: "exitEarly",
    args: [args.tokenId, args.minExitAmount],
  } as const;
}

/** Move an escrowed payout into the wrapper so the NFT can be redeemed (permissionless). */
export function wrapperClaimEscrowCall(chainId: number, args: { tokenId: bigint }) {
  return { ...getKairosContracts(chainId).positionWrapper, functionName: "claimEscrow", args: [args.tokenId] } as const;
}

/**
 * Burn a settled position's NFT and receive its payout (NFT holder only). Reverts EscrowPending
 * while SwapCore holds escrow for the swap; call `wrapperClaimEscrowCall` first (or use
 * `getRedeemCalls`, which checks for you).
 */
export function redeemCall(chainId: number, args: { tokenId: bigint }) {
  return { ...getKairosContracts(chainId).positionWrapper, functionName: "redeem", args: [args.tokenId] } as const;
}
