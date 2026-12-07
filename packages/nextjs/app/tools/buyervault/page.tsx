"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import type { NextPage } from "next";
import { formatUnits } from "viem";
import { useAccount, usePublicClient } from "wagmi";
import PositionsTableWidget from "~~/components/PositionsTableWidget";
import { Address } from "~~/components/scaffold-eth";
import deployedContracts from "~~/contracts/deployedContracts";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { BuyerAdapterStep, useCreateBuyerAdapter } from "~~/hooks/useCreateBuyerAdapter";
import { VaultConfig, VaultCreationStep, useCreateVault } from "~~/hooks/useCreateVault";
import { useCreatedAdapters } from "~~/hooks/useCreatedAdapters";
import { useSwaps } from "~~/hooks/useIndexer";
import { type Market, usePositionsData } from "~~/hooks/usePositionsData";
import { VaultInfo, useVaultAllocation } from "~~/hooks/useVaultAllocation";
import { indexerChainName, notification } from "~~/utils/scaffold-eth";
import { processMarketData } from "~~/utils/swapMarkets";

const STEP_LABELS: Record<VaultCreationStep, string> = {
  idle: "Ready",
  creating_vault: "Creating Morpho Vault V2...",
  setting_curator: "Setting temporary curator...",
  setting_allocator: "Setting allocator role...",
  setting_registry: "Configuring adapter registry...",
  setting_sentinel: "Setting sentinel...",
  transferring_curator: "Transferring curator role...",
  transferring_owner: "Transferring ownership...",
  complete: "Complete!",
  error: "Error",
};

const ADAPTER_STEP_LABELS: Record<BuyerAdapterStep, string> = {
  idle: "Ready",
  creating_adapter: "Creating buyer adapter...",
  adding_adapter: "Adding adapter to vault...",
  setting_caps: "Setting allocation caps...",
  complete: "Complete!",
  error: "Error",
};

const BuyerVaultPage: NextPage = () => {
  const { address: connectedAddress, isConnected } = useAccount();
  const { targetNetwork } = useTargetNetwork();

  const { createVault, reset, isCreating, currentStep, error, result, isSupported, defaultAsset } = useCreateVault();

  const {
    createBuyerAdapter,
    reset: resetAdapter,
    isCreating: isCreatingAdapter,
    step: adapterStep,
    error: adapterError,
    result: adapterResult,
    factoryAddress: buyerAdapterFactoryAddress,
  } = useCreateBuyerAdapter();

  // Form state for vault creation
  const [useConnectedAsOwner, setUseConnectedAsOwner] = useState(true);
  const [customOwner, setCustomOwner] = useState("");

  // Form state for adapter creation
  const [adapterMarketId, setAdapterMarketId] = useState("");

  const handleCreateVault = async () => {
    if (!connectedAddress) return;

    const ownerAddress = (useConnectedAsOwner ? connectedAddress : customOwner) as `0x${string}`;

    const config: VaultConfig = {
      vaultOwner: ownerAddress,
      vaultCurator: connectedAddress as `0x${string}`,
      vaultAllocator: connectedAddress as `0x${string}`,
    };

    await createVault(config);
  };

  const handleCreateAdapter = async () => {
    const vaultAddr = result?.vaultAddress || operationsVaultAddress;
    if (!vaultAddr || !isValidAddress(vaultAddr) || !isValidBytes32(adapterMarketId)) return;

    const adapterCreationResult = await createBuyerAdapter(
      vaultAddr as `0x${string}`,
      adapterMarketId as `0x${string}`,
    );

    if (adapterCreationResult) {
      // Auto-populate the buyer adapter address in the operations section
      setOperationsBuyerAdapterAddress(adapterCreationResult.adapterAddress);
    }
  };

  // Operations section state (separate from vault creation)
  const [operationsVaultAddress, setOperationsVaultAddress] = useState(() => {
    if (typeof window !== "undefined") {
      return localStorage.getItem("buyerVault_vaultAddress") || "";
    }
    return "";
  });
  const [operationsBuyerAdapterAddress, setOperationsBuyerAdapterAddress] = useState(() => {
    if (typeof window !== "undefined") {
      return localStorage.getItem("buyerVault_buyerAdapterAddress") || "";
    }
    return "";
  });

  // Sync vault creation result to operations section
  useEffect(() => {
    if (result?.vaultAddress) {
      setOperationsVaultAddress(result.vaultAddress);
    }
  }, [result?.vaultAddress]);

  const isValidAddress = (addr: string) => /^0x[a-fA-F0-9]{40}$/.test(addr);
  const isValidBytes32 = (hex: string) => /^0x[a-fA-F0-9]{64}$/.test(hex);

  const canSubmit = isConnected && isSupported && !isCreating && (useConnectedAsOwner || isValidAddress(customOwner));

  return (
    <div className="container mx-auto px-4 py-8 max-w-5xl">
      <h1 className="text-4xl font-bold mb-2">Buyer Vault</h1>
      <p className="text-base-content/70 mb-8">Create a vault, assign a buyer adapter for a market, then buy swaps.</p>

      {/* Network Info */}
      <div className="card bg-base-200 mb-6">
        <div className="card-body py-4">
          <div className="flex flex-wrap gap-6">
            <div>
              <span className="text-base-content/60 text-sm">Network</span>
              <p className="font-semibold">{targetNetwork.name}</p>
            </div>
            <div>
              <span className="text-base-content/60 text-sm">Buyer Adapter Factory</span>
              <p className="font-mono text-sm">
                {buyerAdapterFactoryAddress ? (
                  <Address address={buyerAdapterFactoryAddress} />
                ) : (
                  <span className="text-error">Not deployed</span>
                )}
              </p>
            </div>
            <div>
              <span className="text-base-content/60 text-sm">Asset (USDC)</span>
              <p className="font-mono text-sm">
                {defaultAsset ? <Address address={defaultAsset} /> : <span className="text-error">Not configured</span>}
              </p>
            </div>
          </div>
        </div>
      </div>

      {/* Not Connected Warning */}
      {!isConnected && (
        <div className="alert alert-warning mb-6">
          <span>Please connect your wallet to create a vault.</span>
        </div>
      )}

      {/* Not Supported Warning */}
      {isConnected && !isSupported && (
        <div className="alert alert-error mb-6">
          <span>Vault creation is not supported on this network.</span>
        </div>
      )}

      {/* Vault Creation Success */}
      {result && (
        <div className="alert alert-success mb-6">
          <div>
            <h3 className="font-bold">Vault Created Successfully!</h3>
            <div className="text-sm mt-2">
              <p>
                <span className="font-medium">Vault:</span> <Address address={result.vaultAddress} />
              </p>
            </div>
            <p className="text-sm mt-2">Now create a buyer adapter for a market below.</p>
          </div>
        </div>
      )}

      {/* Vault Creation Error */}
      {error && (
        <div className="alert alert-error mb-6">
          <div>
            <h3 className="font-bold">Error</h3>
            <p className="text-sm">{error}</p>
          </div>
          <button className="btn btn-sm" onClick={reset}>
            Try Again
          </button>
        </div>
      )}

      {/* Vault Creation Progress */}
      {isCreating && (
        <div className="card bg-base-200 mb-6">
          <div className="card-body">
            <h3 className="card-title">
              <span className="loading loading-spinner loading-md"></span>
              Creating Vault...
            </h3>
            <div className="mt-4">
              <p className="font-medium">{STEP_LABELS[currentStep]}</p>
              <progress className="progress progress-primary w-full mt-2"></progress>
            </div>
          </div>
        </div>
      )}

      {/* Quick Create Vault */}
      {!result && (
        <div className="card bg-base-100 shadow-xl mb-6">
          <div className="card-body">
            <h2 className="card-title mb-4">Step 1: Create Vault</h2>

            {/* Owner */}
            <div className="form-control mb-4">
              <label className="label">
                <span className="label-text font-medium">Vault Owner</span>
              </label>
              <label className="label cursor-pointer justify-start gap-3">
                <input
                  type="checkbox"
                  className="checkbox checkbox-primary"
                  checked={useConnectedAsOwner}
                  onChange={e => setUseConnectedAsOwner(e.target.checked)}
                  disabled={isCreating}
                />
                <span className="label-text">Use connected wallet (you will be owner, curator, and allocator)</span>
              </label>
              {!useConnectedAsOwner && (
                <input
                  type="text"
                  placeholder="0x..."
                  className={`input input-bordered w-full ${customOwner && !isValidAddress(customOwner) ? "input-error" : ""}`}
                  value={customOwner}
                  onChange={e => setCustomOwner(e.target.value)}
                  disabled={isCreating}
                />
              )}
            </div>

            <div className="divider"></div>

            {/* Info Box */}
            <div className="bg-base-200 rounded-lg p-4 mb-6">
              <h3 className="font-medium mb-2">What this does:</h3>
              <ol className="list-decimal list-inside text-sm space-y-1 text-base-content/80">
                <li>Creates a Morpho Vault V2</li>
                <li>You become owner, curator, and allocator</li>
                <li>Next step: create a buyer adapter for a specific market</li>
              </ol>
            </div>

            {/* Submit Button */}
            <div className="card-actions justify-end">
              <button className="btn btn-primary btn-lg" onClick={handleCreateVault} disabled={!canSubmit}>
                {isCreating ? (
                  <>
                    <span className="loading loading-spinner"></span>
                    Creating...
                  </>
                ) : (
                  "Create Vault"
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Create Adapter for Market */}
      {(result || isValidAddress(operationsVaultAddress)) && (
        <div className="card bg-base-100 shadow-xl mb-6">
          <div className="card-body">
            <h2 className="card-title mb-4">Step 2: Create Buyer Adapter for Market</h2>

            <div className="form-control mb-4">
              <label className="label">
                <span className="label-text font-medium">Vault Address</span>
              </label>
              <input
                type="text"
                className="input input-bordered w-full"
                value={result?.vaultAddress || operationsVaultAddress}
                readOnly={!!result?.vaultAddress}
                onChange={e => setOperationsVaultAddress(e.target.value)}
              />
            </div>

            <div className="form-control mb-4">
              <label className="label">
                <span className="label-text font-medium">Market ID (bytes32)</span>
              </label>
              <input
                type="text"
                placeholder="0x..."
                className={`input input-bordered w-full ${adapterMarketId && !isValidBytes32(adapterMarketId) ? "input-error" : ""}`}
                value={adapterMarketId}
                onChange={e => setAdapterMarketId(e.target.value)}
                disabled={isCreatingAdapter}
              />
            </div>

            {/* Adapter Creation Progress */}
            {isCreatingAdapter && (
              <div className="bg-base-200 rounded-lg p-4 mb-4">
                <div className="flex items-center gap-2">
                  <span className="loading loading-spinner loading-sm"></span>
                  <span className="font-medium">{ADAPTER_STEP_LABELS[adapterStep]}</span>
                </div>
                <progress className="progress progress-primary w-full mt-2"></progress>
              </div>
            )}

            {/* Adapter Creation Success */}
            {adapterResult && (
              <div className="alert alert-success mb-4">
                <div>
                  <h3 className="font-bold">Adapter Created!</h3>
                  <p className="text-sm">
                    <span className="font-medium">Adapter:</span> <Address address={adapterResult.adapterAddress} />
                  </p>
                </div>
                <button className="btn btn-sm" onClick={resetAdapter}>
                  Create Another
                </button>
              </div>
            )}

            {/* Adapter Creation Error */}
            {adapterError && (
              <div className="alert alert-error mb-4">
                <div>
                  <p className="text-sm">{adapterError}</p>
                </div>
                <button className="btn btn-sm" onClick={resetAdapter}>
                  Try Again
                </button>
              </div>
            )}

            <div className="card-actions justify-end">
              <button
                className="btn btn-primary"
                onClick={handleCreateAdapter}
                disabled={isCreatingAdapter || !isValidBytes32(adapterMarketId)}
              >
                {isCreatingAdapter ? (
                  <>
                    <span className="loading loading-spinner"></span>
                    Creating...
                  </>
                ) : (
                  "Create Adapter"
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Reset Button */}
      {result && (
        <div className="flex justify-center mb-6">
          <button className="btn btn-outline" onClick={reset}>
            Create Another Vault
          </button>
        </div>
      )}

      {/* Created Buyer Adapters */}
      <div className="divider my-12">CREATED BUYER ADAPTERS</div>
      <CreatedBuyerAdaptersList />

      {/* Divider */}
      <div className="divider my-12">BUY SWAP & SETTLE</div>

      {/* Buyer Operations */}
      <BuyerOperations
        chainId={targetNetwork.id}
        connectedAddress={connectedAddress as `0x${string}` | undefined}
        initialVaultAddress={operationsVaultAddress || result?.vaultAddress}
        initialBuyerAdapterAddress={operationsBuyerAdapterAddress || adapterResult?.adapterAddress}
      />
    </div>
  );
};

/**
 * Created Buyer Adapters List Component
 */
const CreatedBuyerAdaptersList = () => {
  const { adapters, isLoading, error, refetch, isSupported } = useCreatedAdapters("KairosBuyerAdapterFactory");

  if (!isSupported) {
    return (
      <div className="alert alert-warning">
        <span>Buyer adapter factory not available on this network.</span>
      </div>
    );
  }

  return (
    <div className="card bg-base-100 shadow-xl">
      <div className="card-body">
        <div className="flex justify-between items-center mb-4">
          <h2 className="card-title">Buyer Adapters</h2>
          <button className="btn btn-sm btn-ghost" onClick={refetch} disabled={isLoading}>
            {isLoading ? <span className="loading loading-spinner loading-xs"></span> : "Refresh"}
          </button>
        </div>

        {error && (
          <div className="alert alert-error mb-4">
            <span>{error}</span>
          </div>
        )}

        {isLoading && adapters.length === 0 && (
          <div className="flex justify-center py-8">
            <span className="loading loading-spinner loading-md"></span>
          </div>
        )}

        {!isLoading && adapters.length === 0 && (
          <div className="text-center py-8 text-base-content/60">
            <p>No buyer adapters have been created yet.</p>
          </div>
        )}

        {adapters.length > 0 && (
          <div className="overflow-x-auto">
            <table className="table">
              <thead>
                <tr>
                  <th>Vault</th>
                  <th>Adapter</th>
                  <th>Owner</th>
                  <th className="text-right">Vault Balance (USDC)</th>
                  <th className="text-right">Adapter Assets (USDC)</th>
                </tr>
              </thead>
              <tbody>
                {adapters.map(adapter => (
                  <tr key={adapter.adapterAddress} className="hover">
                    <td>
                      <Address address={adapter.vaultAddress} />
                    </td>
                    <td>
                      <Address address={adapter.adapterAddress} />
                    </td>
                    <td>
                      <Address address={adapter.owner} />
                    </td>
                    <td className="text-right font-semibold">{formatUnits(adapter.vaultBalance, 6)}</td>
                    <td className="text-right font-semibold">{formatUnits(adapter.adapterAssets, 6)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};

/**
 * Buyer Operations Component - focused on buy swap and settle workflow
 */
const BuyerOperations = ({
  chainId,
  connectedAddress,
  initialVaultAddress,
  initialBuyerAdapterAddress,
}: {
  chainId: number;
  connectedAddress: `0x${string}` | undefined;
  initialVaultAddress?: string;
  initialBuyerAdapterAddress?: string;
}) => {
  const {
    getVaultInfo,
    getBuyerAdapterInfo,
    buySwap,
    makePayment,
    exitSwapEarly,
    depositToVault,
    withdrawFromVault,
    getUserBalance,
    isLoading,
  } = useVaultAllocation(chainId);

  // Form state with localStorage persistence
  const [vaultAddress, setVaultAddress] = useState(() => {
    if (typeof window !== "undefined") {
      return localStorage.getItem("buyerVault_vaultAddress") || initialVaultAddress || "";
    }
    return initialVaultAddress || "";
  });
  const [buyerAdapterAddress, setBuyerAdapterAddress] = useState(() => {
    if (typeof window !== "undefined") {
      return localStorage.getItem("buyerVault_buyerAdapterAddress") || initialBuyerAdapterAddress || "";
    }
    return initialBuyerAdapterAddress || "";
  });
  const [notionalAmount, setNotionalAmount] = useState("");
  const [depositAmount, setDepositAmount] = useState("");
  const [withdrawAmount, setWithdrawAmount] = useState("");
  const [settleSwapId, setSettleSwapId] = useState("");

  // Vault/adapter info state
  const [vaultInfo, setVaultInfo] = useState<VaultInfo | null>(null);
  const [buyerAdapterInfo, setBuyerAdapterInfo] = useState<any | null>(null);
  const [isLoadingInfo, setIsLoadingInfo] = useState(false);
  const [userBalance, setUserBalance] = useState<bigint>(0n);

  const isValidAddress = (addr: string) => /^0x[a-fA-F0-9]{40}$/.test(addr);
  const isValidBytes32 = (hex: string) => /^0x[a-fA-F0-9]{64}$/.test(hex);

  const getAdapterMarketId = async (): Promise<`0x${string}` | null> => {
    if (!publicClient || !isValidAddress(buyerAdapterAddress)) return null;
    try {
      const mid = await publicClient.readContract({
        address: buyerAdapterAddress as `0x${string}`,
        abi: [
          {
            name: "marketId",
            type: "function",
            stateMutability: "view",
            inputs: [],
            outputs: [{ name: "", type: "bytes32" }],
          },
        ] as const,
        functionName: "marketId",
      });
      return mid as `0x${string}`;
    } catch {
      return null;
    }
  };

  const loadVaultInfo = useCallback(async () => {
    if (!isValidAddress(vaultAddress) || !isValidAddress(buyerAdapterAddress)) return;

    setIsLoadingInfo(true);
    try {
      const vault = await getVaultInfo(
        vaultAddress as `0x${string}`,
        buyerAdapterAddress as `0x${string}`,
        connectedAddress,
      );
      setVaultInfo(vault);

      const buyerInfo = await getBuyerAdapterInfo(buyerAdapterAddress as `0x${string}`);
      setBuyerAdapterInfo(buyerInfo);

      if (vault && connectedAddress) {
        const balance = await getUserBalance(vault.asset, connectedAddress);
        setUserBalance(balance);
      }
    } finally {
      setIsLoadingInfo(false);
    }
  }, [vaultAddress, buyerAdapterAddress, connectedAddress, getVaultInfo, getBuyerAdapterInfo, getUserBalance]);

  const handleBuySwap = async () => {
    if (!isValidAddress(vaultAddress) || !isValidAddress(buyerAdapterAddress) || !notionalAmount) return;

    if (vaultInfo && !vaultInfo.isUserAllocator) {
      notification.error("You must be an allocator to buy swaps");
      return;
    }

    const mid = await getAdapterMarketId();
    if (!mid) {
      notification.error("Could not read marketId from adapter");
      return;
    }

    const result = await buySwap(
      vaultAddress as `0x${string}`,
      buyerAdapterAddress as `0x${string}`,
      mid,
      notionalAmount,
    );

    if (result.success) {
      setNotionalAmount("");
      setTimeout(async () => {
        await refetchSwaps();
        loadVaultInfo();
      }, 2000);
      loadVaultInfo();
    }
  };

  const handleMakePayment = async () => {
    if (!isValidAddress(vaultAddress) || !isValidAddress(buyerAdapterAddress) || !isValidBytes32(settleSwapId)) return;

    const success = await makePayment(
      vaultAddress as `0x${string}`,
      buyerAdapterAddress as `0x${string}`,
      settleSwapId as `0x${string}`,
    );
    if (success) {
      setSettleSwapId("");
      loadVaultInfo();
    }
  };

  const handleDeposit = async () => {
    if (!isValidAddress(vaultAddress) || !vaultInfo || !depositAmount) return;

    const success = await depositToVault(vaultAddress as `0x${string}`, vaultInfo.asset, depositAmount);
    if (success) {
      setDepositAmount("");
      loadVaultInfo();
    }
  };

  const handleWithdraw = async () => {
    if (!isValidAddress(vaultAddress) || !withdrawAmount) return;

    const success = await withdrawFromVault(vaultAddress as `0x${string}`, withdrawAmount);
    if (success) {
      setWithdrawAmount("");
      loadVaultInfo();
    }
  };

  // Save addresses to localStorage whenever they change
  useEffect(() => {
    if (vaultAddress) {
      localStorage.setItem("buyerVault_vaultAddress", vaultAddress);
    }
  }, [vaultAddress]);

  useEffect(() => {
    if (buyerAdapterAddress) {
      localStorage.setItem("buyerVault_buyerAdapterAddress", buyerAdapterAddress);
    }
  }, [buyerAdapterAddress]);

  // Update addresses when initial props change (e.g., after vault creation)
  useEffect(() => {
    if (initialVaultAddress && !vaultAddress) {
      setVaultAddress(initialVaultAddress);
    }
    if (initialBuyerAdapterAddress && !buyerAdapterAddress) {
      setBuyerAdapterAddress(initialBuyerAdapterAddress);
    }
  }, [initialVaultAddress, initialBuyerAdapterAddress, vaultAddress, buyerAdapterAddress]);

  useEffect(() => {
    if (isValidAddress(vaultAddress) && isValidAddress(buyerAdapterAddress)) {
      loadVaultInfo();
    }
  }, [vaultAddress, buyerAdapterAddress, loadVaultInfo]);

  // State for positions table
  const publicClient = usePublicClient();
  const { targetNetwork } = useTargetNetwork();

  // Get swap positions from indexer using buyer adapter address
  const indexerChain = indexerChainName(targetNetwork);
  const indexerBuyer = isValidAddress(buyerAdapterAddress) ? buyerAdapterAddress : undefined;

  const {
    data: swapsData,
    isLoading: isLoadingSwaps,
    refetch: refetchSwaps,
  } = useSwaps({
    chain: indexerChain,
    buyer: indexerBuyer,
  });

  // Convert indexer data to SwapItem format
  const swapItems = useMemo(() => {
    if (!swapsData?.items) return [];

    return swapsData.items.map((swap: any) => ({
      swapId: swap.swapId as string,
      marketId: swap.marketId as string,
    }));
  }, [swapsData]);

  // Get unique market IDs and fetch their data
  const [markets, setMarkets] = useState<Market[]>([]);

  useEffect(() => {
    const fetchMarketData = async () => {
      if (!publicClient || !targetNetwork?.id || swapItems.length === 0) {
        setMarkets([]);
        return;
      }

      try {
        const chainId = String(targetNetwork.id);
        const swapCoreAddress = (deployedContracts as any)[chainId]?.SwapCore?.address;
        const swapCoreAbi = (deployedContracts as any)[chainId]?.SwapCore?.abi;

        if (!swapCoreAddress || !swapCoreAbi) return;

        const uniqueMarketIds = [...new Set(swapItems.map(item => item.marketId))];
        const allMarkets: Market[] = [];

        for (const mktId of uniqueMarketIds) {
          try {
            const rawMarketData = await publicClient.readContract({
              address: swapCoreAddress as `0x${string}`,
              abi: swapCoreAbi,
              functionName: "markets",
              args: [mktId],
            });

            const marketData = processMarketData(rawMarketData);
            if (marketData) {
              allMarkets.push({ marketId: mktId, marketData });
            }
          } catch (err) {
            console.error(`Failed to fetch market data for ${mktId}:`, err);
          }
        }

        setMarkets(allMarkets);
      } catch (err) {
        console.error("Failed to fetch market data:", err);
      }
    };

    fetchMarketData();
  }, [swapItems, publicClient, targetNetwork?.id]);

  // Convert unified swap entities to the format expected by PositionsTableWidget
  const userSwapPositions = useMemo(() => {
    if (!swapsData?.items) return [];

    return swapsData.items.map(swapEntity => {
      const isSettled = swapEntity.status !== "open";

      const swap = {
        swapId: swapEntity.swapId,
        marketId: swapEntity.marketId,
        userAddress: swapEntity.buyer,
        notionalAmount: BigInt(swapEntity.notionalAmount || 0),
        poolCollateralBacking: BigInt(swapEntity.poolCollateralBacking || 0),
        swapRate: BigInt(swapEntity.swapRate || 0),
        baseRate: BigInt(swapEntity.baseRate || 0),
        entryTimestamp: BigInt(swapEntity.entryTimestamp || swapEntity.createdTimestamp || 0),

        // Buyer's collateral backing the swap — always the entry deposit. For closed
        // swaps, `buyerCollateralReleased` (below) carries the amount returned at close.
        collateralBalance: BigInt(swapEntity.buyerCollateral || 0),

        settled: isSettled,
        isEarlyExit: swapEntity.status === "earlyExit",
        liquidated: swapEntity.status === "liquidated",
        entryFloatingIndex: BigInt(swapEntity.entryFloatingIndex || 0),
        utilFee: BigInt(swapEntity.utilFee || 0),
        riskPremium: BigInt(swapEntity.riskPremium || 0),
        protocolFee: BigInt(swapEntity.protocolFee || 0),
        liquidationBounty: BigInt(swapEntity.liquidationBounty || 0),

        // From SwapClosed event (undefined while open)
        // Preserve null (don't coerce to 0n). Mirrors portfolio/page.tsx.
        totalPaymentsMade: isSettled && swapEntity.totalPaymentsMade ? BigInt(swapEntity.totalPaymentsMade) : undefined,
        netRecipient: swapEntity.netRecipient ?? undefined,
        closureType: swapEntity.closureType ?? undefined,
        // Preserve null (don't coerce to 0n) so P&L code can distinguish
        // "indexer hasn't backfilled yet" from a genuine zero-return close.
        // Mirrors portfolio/page.tsx.
        buyerCollateralReleased:
          isSettled && swapEntity.buyerCollateralReleased ? BigInt(swapEntity.buyerCollateralReleased) : undefined,
        lpCollateralReleased:
          isSettled && swapEntity.lpCollateralReleased ? BigInt(swapEntity.lpCollateralReleased) : undefined,
        amountSettled: isSettled && swapEntity.amountSettled ? BigInt(swapEntity.amountSettled) : undefined,
        floatingPayment: isSettled && swapEntity.floatingPayment ? BigInt(swapEntity.floatingPayment) : undefined,
        fixedPayment: isSettled && swapEntity.fixedPayment ? BigInt(swapEntity.fixedPayment) : undefined,
        earlyExitFee: isSettled && swapEntity.earlyExitFee ? BigInt(swapEntity.earlyExitFee) : undefined,
        floatingRate: isSettled && swapEntity.floatingRate ? BigInt(swapEntity.floatingRate) : undefined,
        // != null (not truthy): netSettlement can be a legitimate signed 0 (an even settlement) —
        // keep it as 0n rather than dropping the row as "not backfilled".
        netSettlement: isSettled && swapEntity.netSettlement != null ? BigInt(swapEntity.netSettlement) : undefined,
        closedTimestamp: swapEntity.closedTimestamp ?? undefined,
      };

      return {
        marketId: swapEntity.marketId,
        swapId: swapEntity.swapId,
        swap,
      };
    });
  }, [swapsData]);

  // Use the positions data hook only for net amounts and reference rate
  const positionsData = usePositionsData(swapItems, markets, buyerAdapterAddress);

  return (
    <div className="card bg-base-100 shadow-xl">
      <div className="card-body">
        <h2 className="card-title mb-4">Buy Swap & Settle Payments</h2>

        {/* Vault & Adapter Addresses */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-6">
          <div className="form-control">
            <label className="label">
              <span className="label-text font-medium">Vault Address</span>
              {vaultAddress && (
                <button
                  className="btn btn-ghost btn-xs"
                  onClick={() => {
                    setVaultAddress("");
                    localStorage.removeItem("buyerVault_vaultAddress");
                  }}
                >
                  Clear
                </button>
              )}
            </label>
            <input
              type="text"
              placeholder="0x..."
              className={`input input-bordered w-full ${vaultAddress && !isValidAddress(vaultAddress) ? "input-error" : ""}`}
              value={vaultAddress}
              onChange={e => setVaultAddress(e.target.value)}
            />
          </div>
          <div className="form-control">
            <label className="label">
              <span className="label-text font-medium">Buyer Adapter Address</span>
              {buyerAdapterAddress && (
                <button
                  className="btn btn-ghost btn-xs"
                  onClick={() => {
                    setBuyerAdapterAddress("");
                    localStorage.removeItem("buyerVault_buyerAdapterAddress");
                  }}
                >
                  Clear
                </button>
              )}
            </label>
            <input
              type="text"
              placeholder="0x..."
              className={`input input-bordered w-full ${buyerAdapterAddress && !isValidAddress(buyerAdapterAddress) ? "input-error" : ""}`}
              value={buyerAdapterAddress}
              onChange={e => setBuyerAdapterAddress(e.target.value)}
            />
          </div>
        </div>

        {/* Vault Info Display */}
        {isLoadingInfo && (
          <div className="flex justify-center py-4">
            <span className="loading loading-spinner loading-md"></span>
          </div>
        )}

        {vaultInfo && !isLoadingInfo && (
          <div className="bg-base-200 rounded-lg p-4 mb-6">
            <h3 className="font-medium mb-3">Vault Status</h3>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-4 text-sm">
              <div>
                <span className="text-base-content/60">Total Assets</span>
                <p className="font-semibold">{formatUnits(vaultInfo.totalAssets, 6)} USDC</p>
              </div>
              <div>
                <span className="text-base-content/60">Buyer Collateral</span>
                <p className="font-semibold">
                  {buyerAdapterInfo ? formatUnits(buyerAdapterInfo.realAssets, 6) : "0"} USDC
                </p>
              </div>
              <div>
                <span className="text-base-content/60">Your Balance</span>
                <p className="font-semibold">{formatUnits(userBalance, 6)} USDC</p>
              </div>
            </div>
            <div className="mt-3 flex flex-wrap gap-2">
              {vaultInfo.isUserAllocator && <span className="badge badge-success">You are Allocator</span>}
            </div>
          </div>
        )}

        {/* Deposit / Withdraw */}
        {vaultInfo && connectedAddress && (
          <div className="bg-base-200 rounded-lg p-4 mb-6">
            <h3 className="font-medium mb-3">Deposit / Withdraw USDC</h3>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="flex gap-2 items-end">
                <div className="form-control flex-1">
                  <label className="label">
                    <span className="label-text text-sm">Deposit Amount</span>
                  </label>
                  <input
                    type="text"
                    placeholder="1000"
                    className="input input-bordered input-sm"
                    value={depositAmount}
                    onChange={e => setDepositAmount(e.target.value)}
                  />
                </div>
                <button
                  className="btn btn-primary btn-sm"
                  onClick={handleDeposit}
                  disabled={isLoading || !depositAmount || parseFloat(depositAmount) <= 0}
                >
                  {isLoading ? <span className="loading loading-spinner loading-xs"></span> : "Deposit"}
                </button>
              </div>
              <div className="flex gap-2 items-end">
                <div className="form-control flex-1">
                  <label className="label">
                    <span className="label-text text-sm">Withdraw Amount</span>
                  </label>
                  <input
                    type="text"
                    placeholder="1000"
                    className="input input-bordered input-sm"
                    value={withdrawAmount}
                    onChange={e => setWithdrawAmount(e.target.value)}
                  />
                </div>
                <button
                  className="btn btn-secondary btn-sm"
                  onClick={handleWithdraw}
                  disabled={isLoading || !withdrawAmount || parseFloat(withdrawAmount) <= 0}
                >
                  {isLoading ? <span className="loading loading-spinner loading-xs"></span> : "Withdraw"}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Buy Swap & Settle */}
        {vaultInfo && vaultInfo.isUserAllocator && (
          <div className="bg-base-200 rounded-lg p-4">
            <h3 className="font-medium mb-3">Buy Swap & Settle</h3>

            <div className="form-control mb-4 max-w-xs">
              <label className="label">
                <span className="label-text text-sm">Notional Amount (USDC)</span>
              </label>
              <input
                type="text"
                placeholder="1000"
                className="input input-bordered input-sm w-full"
                value={notionalAmount}
                onChange={e => setNotionalAmount(e.target.value)}
              />
              <label className="label">
                <span className="label-text-alt text-base-content/60">
                  Market ID is read from the adapter automatically
                </span>
              </label>
            </div>

            <div className="mb-4">
              <button
                className="btn btn-primary"
                onClick={handleBuySwap}
                disabled={isLoading || !isValidAddress(buyerAdapterAddress) || !notionalAmount}
              >
                {isLoading ? <span className="loading loading-spinner loading-xs"></span> : "Buy Swap"}
              </button>
            </div>

            <div className="divider text-sm">Settle / Make Payment</div>

            <div className="form-control mb-4 max-w-md">
              <label className="label">
                <span className="label-text text-sm">Select Swap</span>
              </label>
              {swapsData?.items && swapsData.items.filter((s: any) => s.status === "open").length > 0 ? (
                <select
                  className="select select-bordered select-sm w-full font-mono"
                  value={settleSwapId}
                  onChange={e => setSettleSwapId(e.target.value)}
                >
                  <option value="">Choose a swap...</option>
                  {swapsData.items
                    .filter((s: any) => s.status === "open")
                    .map((s: any) => (
                      <option key={s.swapId} value={s.swapId}>
                        {s.swapId.slice(0, 14)}... — {formatUnits(BigInt(s.notionalAmount || 0), 6)} USDC notional
                      </option>
                    ))}
                </select>
              ) : (
                <input
                  type="text"
                  placeholder="0x... (no open swaps found)"
                  className={`input input-bordered input-sm w-full ${settleSwapId && !isValidBytes32(settleSwapId) ? "input-error" : ""}`}
                  value={settleSwapId}
                  onChange={e => setSettleSwapId(e.target.value)}
                />
              )}
            </div>

            <div className="flex gap-2">
              <button
                className="btn btn-accent"
                onClick={handleMakePayment}
                disabled={isLoading || !isValidAddress(buyerAdapterAddress) || !isValidBytes32(settleSwapId)}
              >
                {isLoading ? <span className="loading loading-spinner loading-xs"></span> : "Settle / Make Payment"}
              </button>
            </div>

            <p className="text-xs text-base-content/60 mt-3">
              Buy Swap: Opens a swap position with collateral from the vault. Settle: Settles a specific swap by ID and
              releases collateral back to vault.
            </p>
          </div>
        )}

        {/* Not Connected */}
        {!connectedAddress && (
          <div className="alert alert-warning">
            <span>Please connect your wallet to manage buyer vaults.</span>
          </div>
        )}

        {/* Not Authorized */}
        {connectedAddress && vaultInfo && !vaultInfo.isUserAllocator && (
          <div className="alert alert-info">
            <span>You are not an allocator for this vault.</span>
          </div>
        )}
      </div>

      {/* Positions Table */}
      {isValidAddress(buyerAdapterAddress) && (
        <div className="mt-6">
          {swapItems.length > 0 ? (
            <>
              <div className="flex justify-end mb-2">
                <button
                  className="btn btn-sm btn-ghost gap-2"
                  onClick={async () => {
                    await Promise.all([refetchSwaps(), positionsData.refetch()]);
                    loadVaultInfo();
                  }}
                  disabled={isLoadingSwaps || positionsData.isLoading}
                  title="Refresh positions and block timestamp"
                >
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    fill="none"
                    viewBox="0 0 24 24"
                    strokeWidth={2}
                    stroke="currentColor"
                    className={`w-4 h-4 ${isLoadingSwaps || positionsData.isLoading ? "animate-spin" : ""}`}
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      d="M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0l3.181 3.183a8.25 8.25 0 0013.803-3.7M4.031 9.865a8.25 8.25 0 0113.803-3.7l3.181 3.182m0-4.991v4.99"
                    />
                  </svg>
                  Refresh
                </button>
              </div>
              <PositionsTableWidget
                markets={markets}
                title="Buyer Positions"
                positions={userSwapPositions}
                netAmounts={positionsData.netAmounts}
                referenceRate={null}
                referenceRateRaw={null}
                currentBlockTimestamp={positionsData.currentBlockTimestamp}
                isLoadingPositions={isLoadingSwaps}
                isLoadingNetAmounts={positionsData.isLoadingNetAmounts}
                isLoadingReferenceRate={false}
                onTransactionSuccess={async () => {
                  await Promise.all([refetchSwaps(), positionsData.refetch()]);
                  loadVaultInfo();
                }}
                onEarlyExit={swapId =>
                  exitSwapEarly(
                    vaultAddress as `0x${string}`,
                    buyerAdapterAddress as `0x${string}`,
                    swapId as `0x${string}`,
                  )
                }
              />
            </>
          ) : (
            <div className="card bg-base-200">
              <div className="card-body text-center py-8">
                <h3 className="text-lg font-semibold mb-2">No Positions Yet</h3>
                <p className="text-base-content/70">
                  Swaps purchased through this buyer adapter will appear here.
                  <br />
                  Use the &quot;Buy Swap&quot; button above to create your first position.
                </p>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default BuyerVaultPage;
