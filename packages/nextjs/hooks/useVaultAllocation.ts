import { useCallback, useState } from "react";
import { encodeAbiParameters, parseAbiParameters, parseUnits } from "viem";
import { usePublicClient, useWalletClient } from "wagmi";
import { ERC20_ABI, ERC4626_ABI } from "~~/utils/abis";
import { waitForTransactionReceiptCompat } from "~~/utils/safeWallet";
import { notification } from "~~/utils/scaffold-eth";

/**
 * ABI for MockVaultV2 allocation functions
 */
const VAULT_ABI = [
  {
    name: "allocate",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [
      { name: "adapter", type: "address" },
      { name: "data", type: "bytes" },
      { name: "assets", type: "uint256" },
    ],
    outputs: [],
  },
  {
    name: "deallocate",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [
      { name: "adapter", type: "address" },
      { name: "data", type: "bytes" },
      { name: "assets", type: "uint256" },
    ],
    outputs: [],
  },
  {
    name: "supplyBuyerCollateral",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [
      { name: "adapter", type: "address" },
      { name: "marketId", type: "bytes32" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [],
  },
  {
    name: "buySwap",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [
      { name: "adapter", type: "address" },
      { name: "marketId", type: "bytes32" },
      { name: "notionalAmount", type: "uint256" },
      { name: "assetsToSend", type: "uint256" },
    ],
    outputs: [],
  },
  {
    name: "makePayment",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [
      { name: "adapter", type: "address" },
      { name: "swapId", type: "bytes32" },
    ],
    outputs: [],
  },
  {
    name: "withdrawBuyerCollateral",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [
      { name: "adapter", type: "address" },
      { name: "marketId", type: "bytes32" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [],
  },
  {
    name: "exitSwapEarly",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [
      { name: "adapter", type: "address" },
      { name: "swapId", type: "bytes32" },
    ],
    outputs: [],
  },
  {
    name: "isAllocator",
    type: "function",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ name: "", type: "bool" }],
  },
  {
    name: "isAdapter",
    type: "function",
    stateMutability: "view",
    inputs: [{ name: "adapter", type: "address" }],
    outputs: [{ name: "", type: "bool" }],
  },
  {
    name: "owner",
    type: "function",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "address" }],
  },
  {
    name: "curator",
    type: "function",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "address" }],
  },
  {
    name: "asset",
    type: "function",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "address" }],
  },
  {
    name: "totalAssets",
    type: "function",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    name: "setIsAllocator",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [
      { name: "account", type: "address" },
      { name: "_isAllocator", type: "bool" },
    ],
    outputs: [],
  },
  {
    name: "addAdapter",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [{ name: "adapter", type: "address" }],
    outputs: [],
  },
] as const;

/**
 * ABI for KairosMarketAdapter (LP adapter) view functions
 */
const LP_ADAPTER_ABI = [
  {
    name: "realAssets",
    type: "function",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "assets", type: "uint256" }],
  },
  {
    name: "marketCount",
    type: "function",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    name: "getAllMarketIds",
    type: "function",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "bytes32[]" }],
  },
  {
    name: "sharesInMarket",
    type: "function",
    stateMutability: "view",
    inputs: [{ name: "marketId", type: "bytes32" }],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    name: "valueInMarket",
    type: "function",
    stateMutability: "view",
    inputs: [{ name: "marketId", type: "bytes32" }],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    name: "parentVault",
    type: "function",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "address" }],
  },
] as const;

/**
 * ABI for KairosBuyerAdapter view functions
 */
const BUYER_ADAPTER_ABI = [
  {
    name: "realAssets",
    type: "function",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "assets", type: "uint256" }],
  },
  {
    name: "collateralInMarket",
    type: "function",
    stateMutability: "view",
    inputs: [{ name: "marketId", type: "bytes32" }],
    outputs: [{ name: "total", type: "uint256" }],
  },
  {
    name: "getSwapIdsInMarket",
    type: "function",
    stateMutability: "view",
    inputs: [{ name: "marketId", type: "bytes32" }],
    outputs: [{ name: "", type: "bytes32[]" }],
  },
  {
    name: "getSwapIds",
    type: "function",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "bytes32[]" }],
  },
  {
    name: "parentVault",
    type: "function",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "address" }],
  },
] as const;

export interface VaultInfo {
  owner: `0x${string}`;
  curator: `0x${string}`;
  asset: `0x${string}`;
  totalAssets: bigint;
  isUserAllocator: boolean;
  isUserCurator: boolean;
  isAdapterAdded: boolean;
}

export interface MarketAllocation {
  marketId: `0x${string}`;
  shares: bigint;
  value: bigint;
}

export interface AdapterInfo {
  realAssets: bigint;
  marketCount: number;
  marketIds: `0x${string}`[];
  marketAllocations: MarketAllocation[];
}

export function useVaultAllocation(chainId: number) {
  const publicClient = usePublicClient({ chainId });
  const { data: walletClient } = useWalletClient({ chainId });

  const [isLoading, setIsLoading] = useState(false);

  /**
   * Fetch vault information
   */
  const getVaultInfo = useCallback(
    async (
      vaultAddress: `0x${string}`,
      adapterAddress: `0x${string}`,
      userAddress?: `0x${string}`,
    ): Promise<VaultInfo | null> => {
      if (!publicClient) return null;

      try {
        const [owner, curator, asset, totalAssets, isUserAllocator, isAdapterAdded] = await Promise.all([
          publicClient.readContract({
            address: vaultAddress,
            abi: VAULT_ABI,
            functionName: "owner",
          }),
          publicClient.readContract({
            address: vaultAddress,
            abi: VAULT_ABI,
            functionName: "curator",
          }),
          publicClient.readContract({
            address: vaultAddress,
            abi: VAULT_ABI,
            functionName: "asset",
          }),
          publicClient.readContract({
            address: vaultAddress,
            abi: VAULT_ABI,
            functionName: "totalAssets",
          }),
          userAddress
            ? publicClient.readContract({
                address: vaultAddress,
                abi: VAULT_ABI,
                functionName: "isAllocator",
                args: [userAddress],
              })
            : false,
          publicClient.readContract({
            address: vaultAddress,
            abi: VAULT_ABI,
            functionName: "isAdapter",
            args: [adapterAddress],
          }),
        ]);

        return {
          owner: owner as `0x${string}`,
          curator: curator as `0x${string}`,
          asset: asset as `0x${string}`,
          totalAssets,
          isUserAllocator: isUserAllocator as boolean,
          isUserCurator: userAddress
            ? userAddress.toLowerCase() === (curator as string).toLowerCase() ||
              userAddress.toLowerCase() === (owner as string).toLowerCase()
            : false,
          isAdapterAdded: isAdapterAdded as boolean,
        };
      } catch (error) {
        console.error("Error fetching vault info:", error);
        return null;
      }
    },
    [publicClient],
  );

  /**
   * Fetch adapter information for LP adapter (KairosMarketAdapter)
   */
  const getLpAdapterInfo = useCallback(
    async (adapterAddress: `0x${string}`): Promise<AdapterInfo | null> => {
      if (!publicClient) return null;

      try {
        const [realAssets, marketCount, marketIds] = await Promise.all([
          publicClient.readContract({
            address: adapterAddress,
            abi: LP_ADAPTER_ABI,
            functionName: "realAssets",
          }),
          publicClient.readContract({
            address: adapterAddress,
            abi: LP_ADAPTER_ABI,
            functionName: "marketCount",
          }),
          publicClient.readContract({
            address: adapterAddress,
            abi: LP_ADAPTER_ABI,
            functionName: "getAllMarketIds",
          }),
        ]);

        // Fetch per-market allocations (shares and value for LP positions)
        const marketAllocations: MarketAllocation[] = await Promise.all(
          (marketIds as `0x${string}`[]).map(async marketId => {
            const [shares, value] = await Promise.all([
              publicClient.readContract({
                address: adapterAddress,
                abi: LP_ADAPTER_ABI,
                functionName: "sharesInMarket",
                args: [marketId],
              }),
              publicClient.readContract({
                address: adapterAddress,
                abi: LP_ADAPTER_ABI,
                functionName: "valueInMarket",
                args: [marketId],
              }),
            ]);
            return {
              marketId,
              shares: shares as bigint,
              value: value as bigint,
            };
          }),
        );

        return {
          realAssets,
          marketCount: Number(marketCount),
          marketIds: marketIds as `0x${string}`[],
          marketAllocations,
        };
      } catch (error) {
        console.error("Error fetching LP adapter info:", error);
        return null;
      }
    },
    [publicClient],
  );

  /**
   * Fetch adapter information for Buyer adapter (KairosBuyerAdapter)
   */
  const getBuyerAdapterInfo = useCallback(
    async (adapterAddress: `0x${string}`, marketIds?: `0x${string}`[]): Promise<AdapterInfo | null> => {
      if (!publicClient) return null;

      try {
        const realAssets = await publicClient.readContract({
          address: adapterAddress,
          abi: BUYER_ADAPTER_ABI,
          functionName: "realAssets",
        });

        // Fetch per-market allocations if market IDs are provided
        const marketAllocations: MarketAllocation[] = marketIds
          ? await Promise.all(
              marketIds.map(async marketId => {
                const collateral = await publicClient.readContract({
                  address: adapterAddress,
                  abi: BUYER_ADAPTER_ABI,
                  functionName: "collateralInMarket",
                  args: [marketId],
                });
                return {
                  marketId,
                  shares: 0n,
                  value: collateral as bigint,
                };
              }),
            )
          : [];

        return {
          realAssets,
          marketCount: marketIds?.length ?? 0,
          marketIds: marketIds ?? [],
          marketAllocations,
        };
      } catch (error) {
        console.error("Error fetching buyer adapter info:", error);
        return null;
      }
    },
    [publicClient],
  );

  /**
   * Allocate funds to a Kairos market through the vault
   */
  const allocate = async (
    vaultAddress: `0x${string}`,
    adapterAddress: `0x${string}`,
    marketId: `0x${string}`,
    amount: string,
    decimals: number = 6,
  ): Promise<boolean> => {
    if (!walletClient || !publicClient) {
      notification.error("Please connect your wallet");
      return false;
    }

    setIsLoading(true);

    try {
      const amountBigInt = parseUnits(amount, decimals);

      // Encode (bytes32 marketId, uint256 minSharesOut) as the adapter expects
      const encodedData = encodeAbiParameters(parseAbiParameters("bytes32, uint256"), [marketId, 0n]);

      notification.info(`Allocating ${amount} to market...`);

      const hash = await walletClient.writeContract({
        address: vaultAddress,
        abi: VAULT_ABI,
        functionName: "allocate",
        args: [adapterAddress, encodedData, amountBigInt],
      });

      await waitForTransactionReceiptCompat(publicClient, { hash });

      notification.success("Allocation successful!");
      return true;
    } catch (error: any) {
      console.error("Allocation error:", error);
      notification.error(error.shortMessage || error.message || "Allocation failed");
      return false;
    } finally {
      setIsLoading(false);
    }
  };

  /**
   * Deallocate funds from a Kairos market through the vault
   */
  const deallocate = async (
    vaultAddress: `0x${string}`,
    adapterAddress: `0x${string}`,
    marketId: `0x${string}`,
    amount: string,
    decimals: number = 6,
  ): Promise<boolean> => {
    if (!walletClient || !publicClient) {
      notification.error("Please connect your wallet");
      return false;
    }

    setIsLoading(true);

    try {
      const amountBigInt = parseUnits(amount, decimals);

      // Encode (uint8 actionType, bytes32 marketId, uint256 minCollateralOut, bool fullAmount)
      // actionType 0 = ACTION_WITHDRAW
      const encodedData = encodeAbiParameters(parseAbiParameters("uint8, bytes32, uint256, bool"), [
        0,
        marketId,
        0n,
        false,
      ]);

      notification.info(`Deallocating ${amount} from market...`);

      const hash = await walletClient.writeContract({
        address: vaultAddress,
        abi: VAULT_ABI,
        functionName: "deallocate",
        args: [adapterAddress, encodedData, amountBigInt],
      });

      await waitForTransactionReceiptCompat(publicClient, { hash });

      notification.success("Deallocation successful!");
      return true;
    } catch (error: any) {
      console.error("Deallocation error:", error);
      notification.error(error.shortMessage || error.message || "Deallocation failed");
      return false;
    } finally {
      setIsLoading(false);
    }
  };

  /**
   * Supply collateral to buyer's global balance through the vault adapter
   */
  const supplyBuyerCollateral = async (
    vaultAddress: `0x${string}`,
    adapterAddress: `0x${string}`,
    marketId: `0x${string}`,
    amount: string,
    decimals: number = 6,
  ): Promise<boolean> => {
    if (!walletClient || !publicClient) {
      notification.error("Please connect your wallet");
      return false;
    }

    setIsLoading(true);

    try {
      const amountBigInt = parseUnits(amount, decimals);

      notification.info(`Supplying ${amount} collateral to buyer balance...`);

      const hash = await walletClient.writeContract({
        address: vaultAddress,
        abi: VAULT_ABI,
        functionName: "supplyBuyerCollateral",
        args: [adapterAddress, marketId, amountBigInt],
      });

      await waitForTransactionReceiptCompat(publicClient, { hash });

      notification.success("Collateral supplied successfully!");
      return true;
    } catch (error: any) {
      console.error("Supply collateral error:", error);
      notification.error(error.shortMessage || error.message || "Supply collateral failed");
      return false;
    } finally {
      setIsLoading(false);
    }
  };

  /**
   * Buy a swap position through the vault adapter (uses existing global balance)
   */
  const buySwap = async (
    vaultAddress: `0x${string}`,
    adapterAddress: `0x${string}`,
    marketId: `0x${string}`,
    notionalAmount: string,
    decimals: number = 6,
  ): Promise<{ success: boolean; txHash?: `0x${string}` }> => {
    if (!walletClient || !publicClient) {
      notification.error("Please connect your wallet");
      return { success: false };
    }

    setIsLoading(true);

    try {
      const amountBigInt = parseUnits(notionalAmount, decimals);

      // assetsToSend = notionalAmount as a generous buffer; adapter returns excess
      const assetsToSend = amountBigInt;

      notification.info(`Buying swap with notional ${notionalAmount}...`);

      const hash = await walletClient.writeContract({
        address: vaultAddress,
        abi: VAULT_ABI,
        functionName: "buySwap",
        args: [adapterAddress, marketId, amountBigInt, assetsToSend],
      });

      console.log(`[buySwap] Transaction hash: ${hash}`);

      await waitForTransactionReceiptCompat(publicClient, { hash });

      notification.success("Swap bought successfully!");
      return { success: true, txHash: hash };
    } catch (error: any) {
      console.error("Buy swap error:", error);
      notification.error(error.shortMessage || error.message || "Buy swap failed");
      return { success: false };
    } finally {
      setIsLoading(false);
    }
  };

  /**
   * Make payment to settle swap obligations through the vault adapter
   */
  const makePayment = async (
    vaultAddress: `0x${string}`,
    adapterAddress: `0x${string}`,
    swapId: `0x${string}`,
  ): Promise<boolean> => {
    if (!walletClient || !publicClient) {
      notification.error("Please connect your wallet");
      return false;
    }

    setIsLoading(true);

    try {
      notification.info("Making payment to settle obligations...");

      const hash = await walletClient.writeContract({
        address: vaultAddress,
        abi: VAULT_ABI,
        functionName: "makePayment",
        args: [adapterAddress, swapId],
      });

      await waitForTransactionReceiptCompat(publicClient, { hash });

      notification.success("Payment settled successfully!");
      return true;
    } catch (error: any) {
      console.error("Make payment error:", error);
      notification.error(error.shortMessage || error.message || "Make payment failed");
      return false;
    } finally {
      setIsLoading(false);
    }
  };

  /**
   * Exit a swap early through the vault adapter
   */
  const exitSwapEarly = async (
    vaultAddress: `0x${string}`,
    adapterAddress: `0x${string}`,
    swapId: `0x${string}`,
  ): Promise<boolean> => {
    if (!walletClient || !publicClient) {
      notification.error("Please connect your wallet");
      return false;
    }

    setIsLoading(true);

    try {
      notification.info("Exiting swap early...");

      const hash = await walletClient.writeContract({
        address: vaultAddress,
        abi: VAULT_ABI,
        functionName: "exitSwapEarly",
        args: [adapterAddress, swapId],
      });

      await waitForTransactionReceiptCompat(publicClient, { hash });

      notification.success("Swap exited successfully!");
      return true;
    } catch (error: any) {
      console.error("Exit swap early error:", error);
      notification.error(error.shortMessage || error.message || "Exit swap failed");
      return false;
    } finally {
      setIsLoading(false);
    }
  };

  /**
   * Withdraw collateral from buyer's global balance through the vault adapter
   */
  const withdrawBuyerCollateral = async (
    vaultAddress: `0x${string}`,
    adapterAddress: `0x${string}`,
    marketId: `0x${string}`,
    amount: string,
    decimals: number = 6,
  ): Promise<boolean> => {
    if (!walletClient || !publicClient) {
      notification.error("Please connect your wallet");
      return false;
    }

    setIsLoading(true);

    try {
      const amountBigInt = parseUnits(amount, decimals);

      notification.info(`Withdrawing ${amount} collateral from buyer balance...`);

      const hash = await walletClient.writeContract({
        address: vaultAddress,
        abi: VAULT_ABI,
        functionName: "withdrawBuyerCollateral",
        args: [adapterAddress, marketId, amountBigInt],
      });

      await waitForTransactionReceiptCompat(publicClient, { hash });

      notification.success("Collateral withdrawn successfully!");
      return true;
    } catch (error: any) {
      console.error("Withdraw buyer collateral error:", error);
      notification.error(error.shortMessage || error.message || "Withdraw collateral failed");
      return false;
    } finally {
      setIsLoading(false);
    }
  };

  /**
   * Add adapter to vault (curator only)
   */
  const addAdapter = async (vaultAddress: `0x${string}`, adapterAddress: `0x${string}`): Promise<boolean> => {
    if (!walletClient || !publicClient) {
      notification.error("Please connect your wallet");
      return false;
    }

    setIsLoading(true);

    try {
      notification.info("Adding adapter to vault...");

      const hash = await walletClient.writeContract({
        address: vaultAddress,
        abi: VAULT_ABI,
        functionName: "addAdapter",
        args: [adapterAddress],
      });

      await waitForTransactionReceiptCompat(publicClient, { hash });

      notification.success("Adapter added to vault!");
      return true;
    } catch (error: any) {
      console.error("Add adapter error:", error);
      notification.error(error.shortMessage || error.message || "Failed to add adapter");
      return false;
    } finally {
      setIsLoading(false);
    }
  };

  /**
   * Set allocator role (curator only)
   */
  const setAllocator = async (
    vaultAddress: `0x${string}`,
    allocatorAddress: `0x${string}`,
    isAllocator: boolean,
  ): Promise<boolean> => {
    if (!walletClient || !publicClient) {
      notification.error("Please connect your wallet");
      return false;
    }

    setIsLoading(true);

    try {
      notification.info(`${isAllocator ? "Adding" : "Removing"} allocator...`);

      const hash = await walletClient.writeContract({
        address: vaultAddress,
        abi: VAULT_ABI,
        functionName: "setIsAllocator",
        args: [allocatorAddress, isAllocator],
      });

      await waitForTransactionReceiptCompat(publicClient, { hash });

      notification.success(`Allocator ${isAllocator ? "added" : "removed"}!`);
      return true;
    } catch (error: any) {
      console.error("Set allocator error:", error);
      notification.error(error.shortMessage || error.message || "Failed to set allocator");
      return false;
    } finally {
      setIsLoading(false);
    }
  };

  /**
   * Deposit assets to vault using ERC4626 deposit
   */
  const depositToVault = async (
    vaultAddress: `0x${string}`,
    assetAddress: `0x${string}`,
    amount: string,
    decimals: number = 6,
  ): Promise<boolean> => {
    if (!walletClient || !publicClient) {
      notification.error("Please connect your wallet");
      return false;
    }

    const userAddress = walletClient.account?.address;
    if (!userAddress) {
      notification.error("No account connected");
      return false;
    }

    setIsLoading(true);

    try {
      const amountBigInt = parseUnits(amount, decimals);

      // Check current allowance
      const currentAllowance = await publicClient.readContract({
        address: assetAddress,
        abi: ERC20_ABI,
        functionName: "allowance",
        args: [userAddress, vaultAddress],
      });

      // Approve if needed
      if (currentAllowance < amountBigInt) {
        notification.info("Approving vault to spend tokens...");
        const approveHash = await walletClient.writeContract({
          address: assetAddress,
          abi: ERC20_ABI,
          functionName: "approve",
          args: [vaultAddress, amountBigInt],
        });
        await waitForTransactionReceiptCompat(publicClient, { hash: approveHash });
      }

      notification.info(`Depositing ${amount} to vault...`);

      const hash = await walletClient.writeContract({
        address: vaultAddress,
        abi: ERC4626_ABI,
        functionName: "deposit",
        args: [amountBigInt, userAddress],
      });

      await waitForTransactionReceiptCompat(publicClient, { hash });

      notification.success("Deposit successful!");
      return true;
    } catch (error: any) {
      console.error("Deposit error:", error);
      notification.error(error.shortMessage || error.message || "Deposit failed");
      return false;
    } finally {
      setIsLoading(false);
    }
  };

  /**
   * Withdraw assets from vault using ERC4626 withdraw
   */
  const withdrawFromVault = async (
    vaultAddress: `0x${string}`,
    amount: string,
    decimals: number = 6,
  ): Promise<boolean> => {
    if (!walletClient || !publicClient) {
      notification.error("Please connect your wallet");
      return false;
    }

    const userAddress = walletClient.account?.address;
    if (!userAddress) {
      notification.error("No account connected");
      return false;
    }

    setIsLoading(true);

    try {
      const amountBigInt = parseUnits(amount, decimals);

      notification.info(`Withdrawing ${amount} from vault...`);

      const hash = await walletClient.writeContract({
        address: vaultAddress,
        abi: ERC4626_ABI,
        functionName: "withdraw",
        args: [amountBigInt, userAddress, userAddress],
      });

      await waitForTransactionReceiptCompat(publicClient, { hash });

      notification.success("Withdrawal successful!");
      return true;
    } catch (error: any) {
      console.error("Withdraw error:", error);
      notification.error(error.shortMessage || error.message || "Withdrawal failed");
      return false;
    } finally {
      setIsLoading(false);
    }
  };

  /**
   * Get user's token balance
   */
  const getUserBalance = useCallback(
    async (assetAddress: `0x${string}`, userAddress: `0x${string}`): Promise<bigint> => {
      if (!publicClient) return 0n;

      try {
        const balance = await publicClient.readContract({
          address: assetAddress,
          abi: ERC20_ABI,
          functionName: "balanceOf",
          args: [userAddress],
        });
        return balance;
      } catch (error) {
        console.error("Error fetching balance:", error);
        return 0n;
      }
    },
    [publicClient],
  );

  return {
    getVaultInfo,
    getLpAdapterInfo,
    getBuyerAdapterInfo,
    allocate,
    deallocate,
    supplyBuyerCollateral,
    buySwap,
    makePayment,
    exitSwapEarly,
    withdrawBuyerCollateral,
    addAdapter,
    setAllocator,
    depositToVault,
    withdrawFromVault,
    getUserBalance,
    isLoading,
  };
}
