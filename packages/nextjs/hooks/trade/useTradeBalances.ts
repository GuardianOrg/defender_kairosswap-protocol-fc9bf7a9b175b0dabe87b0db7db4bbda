import { useCallback } from "react";
import { type Address, erc20Abi, isAddress } from "viem";
import { useAccount, useBalance, useReadContract } from "wagmi";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { isSafeConnector } from "~~/utils/safeWallet";

/** How often both balances are re-read while /get-started is open: often enough that a top-up shows within a step. */
export const TRADE_BALANCE_POLL_MS = 15_000;

export type TradeBalances = {
  /** `token.balanceOf(owner)` in base units. Undefined while loading, without an owner, or if it never loaded. */
  tokenBalance: bigint | undefined;
  /**
   * The ETH balance of the wallet that pays the network fee, in wei: the owner's. Undefined on the same terms, and
   * always undefined under a Safe, where the owner who executes the transaction pays the gas from their own wallet
   * and the Safe's own ETH says nothing about it. `0n` is a real zero, so `ethBalance === 0n` is "Add ETH".
   */
  ethBalance: bigint | undefined;
  /** Re-reads both now, e.g. right after a buy or an approval is mined. */
  refetch: () => void;
};

const asAddress = (value: string | undefined): Address | undefined =>
  value && isAddress(value, { strict: false }) ? value : undefined;

/**
 * The wallet balances /get-started checks before a buy (tasks/plan-guided-trade.md §6): the swap token, for "Not enough
 * USDC" and the Max chip, and ETH, for "Add ETH for the network fee". Both are pinned to the app's target network,
 * not the wallet's, and polled every `TRADE_BALANCE_POLL_MS`. A missing value is `undefined`, never `0n`, so a
 * balance that has not loaded can never read as an empty wallet. Under a Safe the ETH balance is not read at all
 * (see `ethBalance`), so a Safe that holds no ETH can still approve and buy, as it can in OrderWidget.
 */
export const useTradeBalances = (token: string | undefined, owner: string | undefined): TradeBalances => {
  const { targetNetwork } = useTargetNetwork();
  const chainId = targetNetwork.id;
  const tokenAddress = asAddress(token);
  const ownerAddress = asAddress(owner);
  // A Safe's transactions are executed, and their gas paid, by one of its owners (or a relayer), not by the Safe.
  const { connector } = useAccount();
  const ownerPaysGas = !isSafeConnector(connector);

  const tokenRead = useReadContract({
    address: tokenAddress,
    abi: erc20Abi,
    functionName: "balanceOf",
    args: ownerAddress ? [ownerAddress] : undefined,
    chainId,
    query: { enabled: !!tokenAddress && !!ownerAddress, refetchInterval: TRADE_BALANCE_POLL_MS },
  });

  const ethRead = useBalance({
    address: ownerAddress,
    chainId,
    query: { enabled: !!ownerAddress && ownerPaysGas, refetchInterval: TRADE_BALANCE_POLL_MS },
  });

  const { refetch: refetchToken } = tokenRead;
  const { refetch: refetchEth } = ethRead;
  const refetch = useCallback(() => {
    void refetchToken();
    void refetchEth();
  }, [refetchToken, refetchEth]);

  return {
    tokenBalance: tokenAddress && ownerAddress && typeof tokenRead.data === "bigint" ? tokenRead.data : undefined,
    ethBalance:
      ownerAddress && ownerPaysGas && typeof ethRead.data?.value === "bigint" ? ethRead.data.value : undefined,
    refetch,
  };
};
