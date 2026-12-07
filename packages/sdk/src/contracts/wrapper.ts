import type { Address, Client, Hex } from "viem";
import { readContract } from "viem/actions";
import { redeemCall, setAuthorizationCall, wrapCall, wrapperClaimEscrowCall, wrapperSettleCall } from "./calls";
import { getKairosContracts, resolveChainId, toBytes32 } from "./shared";

interface ChainOption {
  chainId?: number;
}

export interface WrappedPositionDetails {
  tokenId: bigint;
  owner: Address;
  swapId: Hex;
  marketId: Hex;
  collateralBalance: bigint;
  notionalAmount: bigint;
  swapRate: bigint;
  entryTimestamp: bigint;
  settled: boolean;
  /** Payout already credited to the NFT, claimable with redeem. */
  redeemable: bigint;
}

/** Position details for a wrapped NFT (SwapPositionWrapper.getWrappedSwapDetails). */
export async function getWrappedPosition(client: Client, opts: ChainOption & { tokenId: bigint }): Promise<WrappedPositionDetails> {
  const { positionWrapper } = getKairosContracts(resolveChainId(client, opts.chainId));
  const [details, owner, redeemable] = await Promise.all([
    readContract(client, { ...positionWrapper, functionName: "getWrappedSwapDetails", args: [opts.tokenId] }),
    readContract(client, { ...positionWrapper, functionName: "ownerOf", args: [opts.tokenId] }),
    readContract(client, { ...positionWrapper, functionName: "redeemable", args: [opts.tokenId] }),
  ]);
  const [swapId, marketId, collateralBalance, notionalAmount, swapRate, entryTimestamp, settled] = details;
  return { tokenId: opts.tokenId, owner, swapId, marketId, collateralBalance, notionalAmount, swapRate, entryTimestamp, settled, redeemable };
}

/** NFT token id wrapping a swap, or null when the swap isn't wrapped. */
export async function getWrappedTokenId(client: Client, opts: ChainOption & { swapId: string }): Promise<bigint | null> {
  const { positionWrapper } = getKairosContracts(resolveChainId(client, opts.chainId));
  const tokenId = await readContract(client, {
    ...positionWrapper,
    functionName: "swapIdToTokenId",
    args: [toBytes32(opts.swapId, "swapId")],
  });
  return tokenId === 0n ? null : tokenId;
}

/**
 * Calls to wrap a swap: authorizes the wrapper on SwapCore first if `account` hasn't yet.
 * Send them in order.
 */
export async function getWrapCalls(client: Client, opts: ChainOption & { swapId: string; account: Address }) {
  const chainId = resolveChainId(client, opts.chainId);
  const { swapCore, positionWrapper } = getKairosContracts(chainId);
  const authorized = await readContract(client, {
    ...swapCore,
    functionName: "isAuthorized",
    args: [opts.account, positionWrapper.address],
  });
  const wrap = wrapCall(chainId, { swapId: opts.swapId });
  return authorized ? [wrap] : ([setAuthorizationCall(chainId, { operator: positionWrapper.address, status: true }), wrap] as const);
}

/**
 * Calls to redeem a wrapped position: settles it first if it has expired but nobody has settled
 * it (redeem reverts SwapNotSettled otherwise), and pulls any SwapCore escrow into the wrapper
 * (redeem reverts EscrowPending otherwise; claimEscrow itself reverts when nothing is held, so it
 * is only included when escrow exists). Send them in order. A position that hasn't expired
 * can't be redeemed; use `wrapperExitEarlyCall` instead.
 */
export async function getRedeemCalls(client: Client, opts: ChainOption & { tokenId: bigint }) {
  const chainId = resolveChainId(client, opts.chainId);
  const { swapCore, positionWrapper } = getKairosContracts(chainId);
  const details = await readContract(client, { ...positionWrapper, functionName: "getWrappedSwapDetails", args: [opts.tokenId] });
  const [swapId, , , , , , settled] = details;
  const calls = [];
  if (!settled) {
    // claimEscrow reverts (E400) when nothing is escrowed, so it can't be queued speculatively.
    // In the rare case this settlement's payout transfer fails into escrow, redeem reverts
    // EscrowPending; call getRedeemCalls again and it will include the claim.
    calls.push(wrapperSettleCall(chainId, { tokenIds: [opts.tokenId] }));
  } else {
    const escrowed = await readContract(client, { ...swapCore, functionName: "escrowedCollateral", args: [swapId] });
    if (escrowed > 0n) calls.push(wrapperClaimEscrowCall(chainId, { tokenId: opts.tokenId }));
  }
  calls.push(redeemCall(chainId, { tokenId: opts.tokenId }));
  return calls;
}

