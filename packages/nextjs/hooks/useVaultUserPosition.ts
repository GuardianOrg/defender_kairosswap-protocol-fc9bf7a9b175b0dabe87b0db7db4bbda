import { useCallback, useEffect, useState } from "react";
import { parseUnits } from "viem";
import { useAccount, usePublicClient, useWalletClient } from "wagmi";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { markRpcFresh } from "~~/services/web3/rpcFreshness";
import { ERC20_ABI, ERC4626_ABI } from "~~/utils/abis";
import { waitForTransactionReceiptCompat } from "~~/utils/safeWallet";
import { notification } from "~~/utils/scaffold-eth";

export interface UserVaultPosition {
  shares: bigint;
  assetsValue: bigint;
  maxWithdrawable: bigint;
  walletBalance: bigint;
}

interface UseVaultUserPositionResult {
  position: UserVaultPosition;
  isLoading: boolean;
  isDepositing: boolean;
  isWithdrawing: boolean;
  deposit: (amount: string) => Promise<boolean>;
  withdraw: (amount: string) => Promise<boolean>;
  refetch: () => Promise<void>;
}

/**
 * Hook for managing user's vault position (deposits/withdrawals)
 */
export function useVaultUserPosition(
  vaultAddress: `0x${string}` | undefined,
  assetAddress: `0x${string}` | undefined,
  assetDecimals: number = 6,
): UseVaultUserPositionResult {
  const { address: connectedAddress } = useAccount();
  const { targetNetwork } = useTargetNetwork();
  const publicClient = usePublicClient({ chainId: targetNetwork.id });
  const { data: walletClient } = useWalletClient({ chainId: targetNetwork.id });

  const [position, setPosition] = useState<UserVaultPosition>({
    shares: 0n,
    assetsValue: 0n,
    maxWithdrawable: 0n,
    walletBalance: 0n,
  });
  const [isLoading, setIsLoading] = useState(false);
  const [isDepositing, setIsDepositing] = useState(false);
  const [isWithdrawing, setIsWithdrawing] = useState(false);

  const fetchPosition = useCallback(async () => {
    if (!publicClient || !connectedAddress || !vaultAddress || !assetAddress) {
      setPosition({ shares: 0n, assetsValue: 0n, maxWithdrawable: 0n, walletBalance: 0n });
      return;
    }

    setIsLoading(true);
    try {
      const [shares, walletBalance, maxWithdraw] = await Promise.all([
        publicClient.readContract({
          address: vaultAddress,
          abi: ERC4626_ABI,
          functionName: "balanceOf",
          args: [connectedAddress],
        }),
        publicClient.readContract({
          address: assetAddress,
          abi: ERC20_ABI,
          functionName: "balanceOf",
          args: [connectedAddress],
        }),
        publicClient
          .readContract({
            address: vaultAddress,
            abi: ERC4626_ABI,
            functionName: "maxWithdraw",
            args: [connectedAddress],
          })
          .catch(() => 0n),
      ]);

      let assetsValue = 0n;
      if (shares > 0n) {
        try {
          assetsValue = await publicClient.readContract({
            address: vaultAddress,
            abi: ERC4626_ABI,
            functionName: "convertToAssets",
            args: [shares],
          });
        } catch {
          assetsValue = maxWithdraw;
        }
      }

      setPosition({ shares, assetsValue, maxWithdrawable: maxWithdraw, walletBalance });
    } catch (error) {
      console.error("Error fetching user vault position:", error);
    } finally {
      setIsLoading(false);
    }
  }, [publicClient, connectedAddress, vaultAddress, assetAddress]);

  useEffect(() => {
    fetchPosition();
  }, [fetchPosition]);

  const deposit = useCallback(
    async (amount: string): Promise<boolean> => {
      if (!walletClient || !publicClient || !connectedAddress || !vaultAddress || !assetAddress) {
        notification.error("Wallet not connected");
        return false;
      }

      setIsDepositing(true);
      try {
        const amountBigInt = parseUnits(amount, assetDecimals);

        const allowance = await publicClient.readContract({
          address: assetAddress,
          abi: ERC20_ABI,
          functionName: "allowance",
          args: [connectedAddress, vaultAddress],
        });

        if (allowance < amountBigInt) {
          notification.info("Approving token spend...");
          const approveHash = await walletClient.writeContract({
            address: assetAddress,
            abi: ERC20_ABI,
            functionName: "approve",
            args: [vaultAddress, amountBigInt],
          });
          await waitForTransactionReceiptCompat(publicClient, { hash: approveHash });
        }

        notification.info(`Depositing ${amount}...`);
        const depositHash = await walletClient.writeContract({
          address: vaultAddress,
          abi: ERC4626_ABI,
          functionName: "deposit",
          args: [amountBigInt, connectedAddress],
        });
        await waitForTransactionReceiptCompat(publicClient, { hash: depositHash });

        notification.success("Deposit successful!");
        // Bypass the proxy's response cache for the position refetch that follows.
        markRpcFresh();
        await fetchPosition();
        return true;
      } catch (error: any) {
        console.error("Deposit error:", error);
        notification.error(error.shortMessage || error.message || "Deposit failed");
        return false;
      } finally {
        setIsDepositing(false);
      }
    },
    [walletClient, publicClient, connectedAddress, vaultAddress, assetAddress, assetDecimals, fetchPosition],
  );

  const withdraw = useCallback(
    async (amount: string): Promise<boolean> => {
      if (!walletClient || !publicClient || !connectedAddress || !vaultAddress) {
        notification.error("Wallet not connected");
        return false;
      }

      setIsWithdrawing(true);
      try {
        const amountBigInt = parseUnits(amount, assetDecimals);

        notification.info(`Withdrawing ${amount}...`);
        const withdrawHash = await walletClient.writeContract({
          address: vaultAddress,
          abi: ERC4626_ABI,
          functionName: "withdraw",
          args: [amountBigInt, connectedAddress, connectedAddress],
        });
        await waitForTransactionReceiptCompat(publicClient, { hash: withdrawHash });

        notification.success("Withdrawal successful!");
        // Bypass the proxy's response cache for the position refetch that follows.
        markRpcFresh();
        await fetchPosition();
        return true;
      } catch (error: any) {
        console.error("Withdraw error:", error);
        notification.error(error.shortMessage || error.message || "Withdrawal failed");
        return false;
      } finally {
        setIsWithdrawing(false);
      }
    },
    [walletClient, publicClient, connectedAddress, vaultAddress, assetDecimals, fetchPosition],
  );

  return {
    position,
    isLoading,
    isDepositing,
    isWithdrawing,
    deposit,
    withdraw,
    refetch: fetchPosition,
  };
}
