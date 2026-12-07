"use client";

import React, { useCallback, useEffect, useState } from "react";
import type { NextPage } from "next";
import { formatUnits } from "viem";
import { useAccount, usePublicClient } from "wagmi";
import { Address, FaucetButton } from "~~/components/scaffold-eth";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { LpAdapterStep, useCreateLpAdapter } from "~~/hooks/useCreateLpAdapter";
import { VaultConfig, VaultCreationStep, useCreateVault } from "~~/hooks/useCreateVault";
import { useCreatedAdapters } from "~~/hooks/useCreatedAdapters";
import { AdapterInfo, MarketAllocation, VaultInfo, useVaultAllocation } from "~~/hooks/useVaultAllocation";
import { notification } from "~~/utils/scaffold-eth";

const ADAPTER_STEP_LABELS: Record<LpAdapterStep, string> = {
  idle: "Ready",
  creating_adapter: "Creating LP adapter...",
  adding_adapter: "Adding adapter to vault...",
  setting_caps: "Setting allocation caps...",
  complete: "Complete!",
  error: "Error",
};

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

const VaultCreationPage: NextPage = () => {
  const { address: connectedAddress, isConnected } = useAccount();
  const { targetNetwork } = useTargetNetwork();

  const {
    createVault,
    reset,
    isCreating,
    currentStep,
    error,
    result,
    isSupported,
    morphoFactoryAddress,
    defaultAsset,
  } = useCreateVault();

  const {
    createLpAdapter,
    reset: resetAdapter,
    isCreating: isCreatingAdapter,
    step: adapterStep,
    error: adapterError,
    result: adapterResult,
    factoryAddress: lpFactoryAddress,
  } = useCreateLpAdapter();

  // Create Adapter form state
  const [adapterVaultAddress, setAdapterVaultAddress] = useState("");
  const [adapterMarketId, setAdapterMarketId] = useState("");

  // Form state
  const [useConnectedAsOwner, setUseConnectedAsOwner] = useState(true);
  const [useConnectedAsCurator, setUseConnectedAsCurator] = useState(true);
  const [useConnectedAsAllocator, setUseConnectedAsAllocator] = useState(true);
  const [customOwner, setCustomOwner] = useState("");
  const [customCurator, setCustomCurator] = useState("");
  const [customAllocator, setCustomAllocator] = useState("");
  const [sentinel, setSentinel] = useState("");

  const handleCreateVault = async () => {
    if (!connectedAddress) return;

    const config: VaultConfig = {
      vaultOwner: (useConnectedAsOwner ? connectedAddress : customOwner) as `0x${string}`,
      vaultCurator: (useConnectedAsCurator ? connectedAddress : customCurator) as `0x${string}`,
      vaultAllocator: (useConnectedAsAllocator ? connectedAddress : customAllocator) as `0x${string}`,
      vaultSentinel: sentinel ? (sentinel as `0x${string}`) : undefined,
    };

    await createVault(config);
  };

  const isValidAddress = (addr: string) => {
    return /^0x[a-fA-F0-9]{40}$/.test(addr);
  };

  const isValidBytes32 = (hex: string) => /^0x[a-fA-F0-9]{64}$/.test(hex);

  const handleCreateAdapter = async () => {
    if (!isValidAddress(adapterVaultAddress) || !isValidBytes32(adapterMarketId)) return;
    await createLpAdapter(adapterVaultAddress as `0x${string}`, adapterMarketId as `0x${string}`);
  };

  const canSubmitAdapter =
    isConnected &&
    !isCreatingAdapter &&
    isValidAddress(adapterVaultAddress) &&
    isValidBytes32(adapterMarketId) &&
    !!lpFactoryAddress;

  const canSubmit =
    isConnected &&
    isSupported &&
    !isCreating &&
    (useConnectedAsOwner || isValidAddress(customOwner)) &&
    (useConnectedAsCurator || isValidAddress(customCurator)) &&
    (useConnectedAsAllocator || isValidAddress(customAllocator)) &&
    (!sentinel || isValidAddress(sentinel));

  return (
    <div className="container mx-auto px-4 py-8 max-w-4xl">
      <div className="flex items-center gap-3 mb-2">
        <h1 className="text-4xl font-bold">Create Kairos Vault</h1>
        <FaucetButton />
      </div>
      <p className="text-base-content/70 mb-8">
        Create a Morpho Vault V2 with a Kairos adapter to allocate funds to IRS markets.
      </p>

      {/* Network Info */}
      <div className="card bg-base-200 mb-6">
        <div className="card-body py-4">
          <div className="flex flex-wrap gap-6">
            <div>
              <span className="text-base-content/60 text-sm">Network</span>
              <p className="font-semibold">{targetNetwork.name}</p>
            </div>
            <div>
              <span className="text-base-content/60 text-sm">Morpho Factory</span>
              <p className="font-mono text-sm">
                {morphoFactoryAddress ? (
                  <Address address={morphoFactoryAddress} />
                ) : (
                  <span className="text-error">Not available</span>
                )}
              </p>
            </div>
            <div>
              <span className="text-base-content/60 text-sm">LP Adapter Factory</span>
              <p className="font-mono text-sm">
                {lpFactoryAddress ? (
                  <Address address={lpFactoryAddress} />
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
          <svg
            xmlns="http://www.w3.org/2000/svg"
            className="stroke-current shrink-0 h-6 w-6"
            fill="none"
            viewBox="0 0 24 24"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth="2"
              d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z"
            />
          </svg>
          <span>Please connect your wallet to create a vault.</span>
        </div>
      )}

      {/* Not Supported Warning */}
      {isConnected && !isSupported && (
        <div className="alert alert-error mb-6">
          <svg
            xmlns="http://www.w3.org/2000/svg"
            className="stroke-current shrink-0 h-6 w-6"
            fill="none"
            viewBox="0 0 24 24"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth="2"
              d="M10 14l2-2m0 0l2-2m-2 2l-2-2m2 2l2 2m7-2a9 9 0 11-18 0 9 9 0 0118 0z"
            />
          </svg>
          <span>Vault creation is not supported on this network. Please switch to Base or Ethereum Mainnet.</span>
        </div>
      )}

      {/* Success Result */}
      {result && (
        <div className="alert alert-success mb-6">
          <svg
            xmlns="http://www.w3.org/2000/svg"
            className="stroke-current shrink-0 h-6 w-6"
            fill="none"
            viewBox="0 0 24 24"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth="2"
              d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z"
            />
          </svg>
          <div>
            <h3 className="font-bold">Vault Created Successfully!</h3>
            <div className="text-sm mt-2 space-y-1">
              <p>
                <span className="font-medium">Vault:</span> <Address address={result.vaultAddress} />
              </p>
            </div>
            <p className="text-sm mt-2">
              You can now create adapters for specific markets from the vault management section.
            </p>
          </div>
        </div>
      )}

      {/* Error */}
      {error && (
        <div className="alert alert-error mb-6">
          <svg
            xmlns="http://www.w3.org/2000/svg"
            className="stroke-current shrink-0 h-6 w-6"
            fill="none"
            viewBox="0 0 24 24"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth="2"
              d="M10 14l2-2m0 0l2-2m-2 2l-2-2m2 2l2 2m7-2a9 9 0 11-18 0 9 9 0 0118 0z"
            />
          </svg>
          <div>
            <h3 className="font-bold">Error</h3>
            <p className="text-sm">{error}</p>
          </div>
          <button className="btn btn-sm" onClick={reset}>
            Try Again
          </button>
        </div>
      )}

      {/* Progress */}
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

      {/* Configuration Form */}
      {!result && (
        <div className="card bg-base-100 shadow-xl">
          <div className="card-body">
            <h2 className="card-title mb-4">Vault Configuration</h2>

            {/* Owner */}
            <div className="form-control mb-4">
              <label className="label">
                <span className="label-text font-medium">Owner</span>
                <span className="label-text-alt text-base-content/60">Can set curator and sentinels</span>
              </label>
              <label className="label cursor-pointer justify-start gap-3">
                <input
                  type="checkbox"
                  className="checkbox checkbox-primary"
                  checked={useConnectedAsOwner}
                  onChange={e => setUseConnectedAsOwner(e.target.checked)}
                  disabled={isCreating}
                />
                <span className="label-text">Use connected wallet</span>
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

            {/* Curator */}
            <div className="form-control mb-4">
              <label className="label">
                <span className="label-text font-medium">Curator</span>
                <span className="label-text-alt text-base-content/60">Manages vault parameters and adapters</span>
              </label>
              <label className="label cursor-pointer justify-start gap-3">
                <input
                  type="checkbox"
                  className="checkbox checkbox-primary"
                  checked={useConnectedAsCurator}
                  onChange={e => setUseConnectedAsCurator(e.target.checked)}
                  disabled={isCreating}
                />
                <span className="label-text">Use connected wallet</span>
              </label>
              {!useConnectedAsCurator && (
                <input
                  type="text"
                  placeholder="0x..."
                  className={`input input-bordered w-full ${customCurator && !isValidAddress(customCurator) ? "input-error" : ""}`}
                  value={customCurator}
                  onChange={e => setCustomCurator(e.target.value)}
                  disabled={isCreating}
                />
              )}
            </div>

            {/* Allocator */}
            <div className="form-control mb-4">
              <label className="label">
                <span className="label-text font-medium">Allocator</span>
                <span className="label-text-alt text-base-content/60">Can allocate funds to Kairos markets</span>
              </label>
              <label className="label cursor-pointer justify-start gap-3">
                <input
                  type="checkbox"
                  className="checkbox checkbox-primary"
                  checked={useConnectedAsAllocator}
                  onChange={e => setUseConnectedAsAllocator(e.target.checked)}
                  disabled={isCreating}
                />
                <span className="label-text">Use connected wallet</span>
              </label>
              {!useConnectedAsAllocator && (
                <input
                  type="text"
                  placeholder="0x..."
                  className={`input input-bordered w-full ${customAllocator && !isValidAddress(customAllocator) ? "input-error" : ""}`}
                  value={customAllocator}
                  onChange={e => setCustomAllocator(e.target.value)}
                  disabled={isCreating}
                />
              )}
            </div>

            {/* Sentinel (Optional) */}
            <div className="form-control mb-6">
              <label className="label">
                <span className="label-text font-medium">Sentinel (Optional)</span>
                <span className="label-text-alt text-base-content/60">Can revoke pending proposals</span>
              </label>
              <input
                type="text"
                placeholder="0x... (leave empty to skip)"
                className={`input input-bordered w-full ${sentinel && !isValidAddress(sentinel) ? "input-error" : ""}`}
                value={sentinel}
                onChange={e => setSentinel(e.target.value)}
                disabled={isCreating}
              />
            </div>

            <div className="divider"></div>

            {/* Info Box */}
            <div className="bg-base-200 rounded-lg p-4 mb-6">
              <h3 className="font-medium mb-2">What happens when you create a vault:</h3>
              <ol className="list-decimal list-inside text-sm space-y-1 text-base-content/80">
                <li>A new Morpho Vault V2 is created via their factory</li>
                <li>A Kairos adapter is created and linked to the vault</li>
                <li>Roles (owner, curator, allocator) are configured</li>
                <li>Allocation caps are set to maximum</li>
                <li>
                  <span className="text-warning font-medium">Admin action required:</span> The adapter must be
                  whitelisted as LP in Kairos
                </li>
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

      {/* Reset Button (after completion) */}
      {result && (
        <div className="flex justify-center mt-6">
          <button className="btn btn-outline" onClick={reset}>
            Create Another Vault
          </button>
        </div>
      )}

      {/* Create Adapter Section */}
      <div className="divider my-12">CREATE ADAPTER</div>
      <div className="card bg-base-100 shadow-xl mb-8">
        <div className="card-body">
          <h2 className="card-title">Create LP Adapter</h2>
          <p className="text-base-content/70 text-sm mb-4">
            Create an LP adapter for an existing vault. This will deploy the adapter, add it to the vault, and set
            allocation caps.
          </p>

          {!lpFactoryAddress && (
            <div className="alert alert-warning mb-4">
              <span>LP Adapter Factory not deployed on this network.</span>
            </div>
          )}

          <div className="form-control mb-3">
            <label className="label">
              <span className="label-text">Vault Address</span>
            </label>
            <input
              type="text"
              placeholder="0x..."
              className={`input input-bordered w-full ${adapterVaultAddress && !isValidAddress(adapterVaultAddress) ? "input-error" : ""}`}
              value={adapterVaultAddress}
              onChange={e => setAdapterVaultAddress(e.target.value)}
            />
          </div>

          <div className="form-control mb-4">
            <label className="label">
              <span className="label-text">Market ID</span>
            </label>
            <input
              type="text"
              placeholder="0x... (bytes32)"
              className={`input input-bordered w-full ${adapterMarketId && !isValidBytes32(adapterMarketId) ? "input-error" : ""}`}
              value={adapterMarketId}
              onChange={e => setAdapterMarketId(e.target.value)}
            />
          </div>

          {/* Adapter Creation Progress */}
          {isCreatingAdapter && (
            <div className="flex items-center gap-3 mb-4">
              <span className="loading loading-spinner loading-sm"></span>
              <span>{ADAPTER_STEP_LABELS[adapterStep]}</span>
            </div>
          )}

          {/* Adapter Error */}
          {adapterError && (
            <div className="alert alert-error mb-4">
              <span>{adapterError}</span>
            </div>
          )}

          {/* Adapter Success */}
          {adapterResult && (
            <div className="alert alert-success mb-4">
              <div>
                <p className="font-bold">Adapter Created!</p>
                <p className="text-sm">
                  Adapter: <Address address={adapterResult.adapterAddress} />
                </p>
              </div>
            </div>
          )}

          <div className="flex gap-2">
            <button className="btn btn-primary" onClick={handleCreateAdapter} disabled={!canSubmitAdapter}>
              {isCreatingAdapter ? <span className="loading loading-spinner loading-xs"></span> : "Create Adapter"}
            </button>
            {adapterResult && (
              <button className="btn btn-outline btn-sm" onClick={resetAdapter}>
                Reset
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Created Vaults Section */}
      <div className="divider my-12">CREATED VAULTS</div>
      <CreatedVaultsList />

      {/* Divider */}
      <div className="divider my-12">MANAGE EXISTING VAULT</div>

      {/* Vault Management Section */}
      <VaultManagement chainId={targetNetwork.id} connectedAddress={connectedAddress as `0x${string}` | undefined} />
    </div>
  );
};

/**
 * Created Vaults List Component
 */
const CreatedVaultsList = () => {
  const { adapters: vaults, isLoading, error, refetch, isSupported } = useCreatedAdapters();

  if (!isSupported) {
    return (
      <div className="alert alert-warning">
        <span>Vault factory not available on this network.</span>
      </div>
    );
  }

  return (
    <div className="card bg-base-100 shadow-xl">
      <div className="card-body">
        <div className="flex justify-between items-center mb-4">
          <h2 className="card-title">Kairos Adapters</h2>
          <button className="btn btn-sm btn-ghost" onClick={refetch} disabled={isLoading}>
            {isLoading ? <span className="loading loading-spinner loading-xs"></span> : "Refresh"}
          </button>
        </div>

        {error && (
          <div className="alert alert-error mb-4">
            <span>{error}</span>
          </div>
        )}

        {isLoading && vaults.length === 0 && (
          <div className="flex justify-center py-8">
            <span className="loading loading-spinner loading-md"></span>
          </div>
        )}

        {!isLoading && vaults.length === 0 && (
          <div className="text-center py-8 text-base-content/60">
            <p>No vaults have been created yet.</p>
          </div>
        )}

        {vaults.length > 0 && (
          <div className="overflow-x-auto">
            <table className="table">
              <thead>
                <tr>
                  <th>Vault</th>
                  <th>Adapter</th>
                  <th>Owner</th>
                  <th className="text-right">Vault Balance (USDC)</th>
                  <th className="text-right">Allocated (USDC)</th>
                </tr>
              </thead>
              <tbody>
                {vaults.map(vault => (
                  <tr key={vault.vaultAddress} className="hover">
                    <td>
                      <Address address={vault.vaultAddress} />
                    </td>
                    <td>
                      <Address address={vault.adapterAddress} />
                    </td>
                    <td>
                      <Address address={vault.owner} />
                    </td>
                    <td className="text-right font-semibold">{formatUnits(vault.vaultBalance, 6)}</td>
                    <td className="text-right font-semibold">{formatUnits(vault.adapterAssets, 6)}</td>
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
 * Vault Management Component
 */
const VaultManagement = ({
  chainId,
  connectedAddress,
}: {
  chainId: number;
  connectedAddress: `0x${string}` | undefined;
}) => {
  const {
    getVaultInfo,
    getLpAdapterInfo,
    getBuyerAdapterInfo,
    allocate,
    deallocate,
    supplyBuyerCollateral,
    buySwap,
    makePayment,
    withdrawBuyerCollateral,
    addAdapter,
    setAllocator,
    depositToVault,
    withdrawFromVault,
    getUserBalance,
    isLoading,
  } = useVaultAllocation(chainId);

  const publicClient = usePublicClient({ chainId });

  // Form state
  const [vaultAddress, setVaultAddress] = useState("");
  const [adapterAddress, setAdapterAddress] = useState(""); // LP adapter
  const [buyerAdapterAddress, setBuyerAdapterAddress] = useState(""); // Buyer adapter
  const [amount, setAmount] = useState("");
  const [allocatorAddress, setAllocatorAddress] = useState("");
  const [depositAmount, setDepositAmount] = useState("");
  const [notionalAmount, setNotionalAmount] = useState("");
  const [buyMarketId, setBuyMarketId] = useState("");
  const [collateralAmount, setCollateralAmount] = useState("");
  const [withdrawAmount, setWithdrawAmount] = useState("");
  const [vaultWithdrawAmount, setVaultWithdrawAmount] = useState("");

  // Vault/adapter info state
  const [vaultInfo, setVaultInfo] = useState<VaultInfo | null>(null);
  const [lpAdapterInfo, setLpAdapterInfo] = useState<AdapterInfo | null>(null);
  const [buyerAdapterInfo, setBuyerAdapterInfo] = useState<AdapterInfo | null>(null);
  const [isLoadingInfo, setIsLoadingInfo] = useState(false);
  const [userBalance, setUserBalance] = useState<bigint>(0n);

  const isValidAddress = (addr: string) => /^0x[a-fA-F0-9]{40}$/.test(addr);
  const isValidBytes32 = (hex: string) => /^0x[a-fA-F0-9]{64}$/.test(hex);

  const loadVaultInfo = useCallback(async () => {
    if (!isValidAddress(vaultAddress)) return;

    setIsLoadingInfo(true);
    try {
      // Get vault info using LP adapter for isAdapter check (or buyer adapter if only that is provided)
      const adapterForVaultInfo = isValidAddress(adapterAddress) ? adapterAddress : buyerAdapterAddress;
      const vault = await getVaultInfo(
        vaultAddress as `0x${string}`,
        adapterForVaultInfo as `0x${string}`,
        connectedAddress,
      );
      setVaultInfo(vault);

      // Fetch LP adapter info if provided
      if (isValidAddress(adapterAddress)) {
        const lpInfo = await getLpAdapterInfo(adapterAddress as `0x${string}`);
        setLpAdapterInfo(lpInfo);
      } else {
        setLpAdapterInfo(null);
      }

      // Fetch buyer adapter info if provided
      if (isValidAddress(buyerAdapterAddress)) {
        const buyerInfo = await getBuyerAdapterInfo(buyerAdapterAddress as `0x${string}`);
        setBuyerAdapterInfo(buyerInfo);
      } else {
        setBuyerAdapterInfo(null);
      }

      // Fetch user's token balance if vault info is available
      if (vault && connectedAddress) {
        const balance = await getUserBalance(vault.asset, connectedAddress);
        setUserBalance(balance);
      }
    } finally {
      setIsLoadingInfo(false);
    }
  }, [
    vaultAddress,
    adapterAddress,
    buyerAdapterAddress,
    connectedAddress,
    getVaultInfo,
    getLpAdapterInfo,
    getBuyerAdapterInfo,
    getUserBalance,
  ]);

  const getAdapterMarketId = async (adapter: string): Promise<`0x${string}` | null> => {
    if (!publicClient || !isValidAddress(adapter)) return null;
    try {
      const mid = await publicClient.readContract({
        address: adapter as `0x${string}`,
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

  const handleAllocate = async () => {
    if (!isValidAddress(vaultAddress) || !isValidAddress(adapterAddress) || !amount) return;

    const mid = await getAdapterMarketId(adapterAddress);
    if (!mid) {
      notification.error("Could not read marketId from adapter");
      return;
    }

    const success = await allocate(vaultAddress as `0x${string}`, adapterAddress as `0x${string}`, mid, amount);
    if (success) {
      setAmount("");
      loadVaultInfo();
    }
  };

  const handleDeallocate = async () => {
    if (!isValidAddress(vaultAddress) || !isValidAddress(adapterAddress) || !amount) return;

    const mid = await getAdapterMarketId(adapterAddress);
    if (!mid) {
      notification.error("Could not read marketId from adapter");
      return;
    }

    const success = await deallocate(vaultAddress as `0x${string}`, adapterAddress as `0x${string}`, mid, amount);
    if (success) {
      setAmount("");
      loadVaultInfo();
    }
  };

  const handleAddAdapter = async () => {
    if (!isValidAddress(vaultAddress) || !isValidAddress(adapterAddress)) return;

    const success = await addAdapter(vaultAddress as `0x${string}`, adapterAddress as `0x${string}`);
    if (success) {
      loadVaultInfo();
    }
  };

  const handleSetAllocator = async (isAllocator: boolean) => {
    if (!isValidAddress(vaultAddress) || !isValidAddress(allocatorAddress)) return;

    const success = await setAllocator(vaultAddress as `0x${string}`, allocatorAddress as `0x${string}`, isAllocator);
    if (success) {
      setAllocatorAddress("");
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

  const handleVaultWithdraw = async () => {
    if (!isValidAddress(vaultAddress) || !vaultWithdrawAmount) return;

    const success = await withdrawFromVault(vaultAddress as `0x${string}`, vaultWithdrawAmount);
    if (success) {
      setVaultWithdrawAmount("");
      loadVaultInfo();
    }
  };

  const handleSupplyBuyerCollateral = async () => {
    if (
      !isValidAddress(vaultAddress) ||
      !isValidAddress(buyerAdapterAddress) ||
      !isValidBytes32(buyMarketId) ||
      !collateralAmount
    )
      return;

    const success = await supplyBuyerCollateral(
      vaultAddress as `0x${string}`,
      buyerAdapterAddress as `0x${string}`,
      buyMarketId as `0x${string}`,
      collateralAmount,
    );
    if (success) {
      setCollateralAmount("");
      loadVaultInfo();
    }
  };

  const handleBuySwap = async () => {
    if (
      !isValidAddress(vaultAddress) ||
      !isValidAddress(buyerAdapterAddress) ||
      !isValidBytes32(buyMarketId) ||
      !notionalAmount
    )
      return;

    const success = await buySwap(
      vaultAddress as `0x${string}`,
      buyerAdapterAddress as `0x${string}`,
      buyMarketId as `0x${string}`,
      notionalAmount,
    );
    if (success) {
      setNotionalAmount("");
      loadVaultInfo();
    }
  };

  const handleMakePayment = async () => {
    if (!isValidAddress(vaultAddress) || !isValidAddress(buyerAdapterAddress) || !isValidBytes32(buyMarketId)) return;

    const success = await makePayment(
      vaultAddress as `0x${string}`,
      buyerAdapterAddress as `0x${string}`,
      buyMarketId as `0x${string}`,
    );
    if (success) {
      loadVaultInfo();
    }
  };

  const handleWithdrawBuyerCollateral = async () => {
    if (
      !isValidAddress(vaultAddress) ||
      !isValidAddress(buyerAdapterAddress) ||
      !isValidBytes32(buyMarketId) ||
      !withdrawAmount
    )
      return;

    const success = await withdrawBuyerCollateral(
      vaultAddress as `0x${string}`,
      buyerAdapterAddress as `0x${string}`,
      buyMarketId as `0x${string}`,
      withdrawAmount,
    );
    if (success) {
      setWithdrawAmount("");
      loadVaultInfo();
    }
  };

  useEffect(() => {
    if (isValidAddress(vaultAddress) && (isValidAddress(adapterAddress) || isValidAddress(buyerAdapterAddress))) {
      loadVaultInfo();
    }
  }, [vaultAddress, adapterAddress, buyerAdapterAddress, loadVaultInfo]);

  return (
    <div className="card bg-base-100 shadow-xl">
      <div className="card-body">
        <h2 className="card-title mb-4">Manage Existing Vault</h2>

        {/* Vault & Adapter Addresses */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-6">
          <div className="form-control">
            <label className="label">
              <span className="label-text font-medium">Vault Address</span>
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
              <span className="label-text font-medium">LP Adapter Address</span>
            </label>
            <input
              type="text"
              placeholder="0x... (optional)"
              className={`input input-bordered w-full ${adapterAddress && !isValidAddress(adapterAddress) ? "input-error" : ""}`}
              value={adapterAddress}
              onChange={e => setAdapterAddress(e.target.value)}
            />
          </div>
          <div className="form-control">
            <label className="label">
              <span className="label-text font-medium">Buyer Adapter Address</span>
            </label>
            <input
              type="text"
              placeholder="0x... (optional)"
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
                <span className="text-base-content/60">Owner</span>
                <p className="font-mono text-xs">
                  <Address address={vaultInfo.owner} />
                </p>
              </div>
              <div>
                <span className="text-base-content/60">Curator</span>
                <p className="font-mono text-xs">
                  <Address address={vaultInfo.curator} />
                </p>
              </div>
              <div>
                <span className="text-base-content/60">Total Assets</span>
                <p className="font-semibold">{formatUnits(vaultInfo.totalAssets, 6)} USDC</p>
              </div>
              <div>
                <span className="text-base-content/60">LP Adapter Assets</span>
                <p className="font-semibold">{lpAdapterInfo ? formatUnits(lpAdapterInfo.realAssets, 6) : "0"} USDC</p>
              </div>
              {buyerAdapterInfo && (
                <div>
                  <span className="text-base-content/60">Buyer Adapter Assets</span>
                  <p className="font-semibold">{formatUnits(buyerAdapterInfo.realAssets, 6)} USDC</p>
                </div>
              )}
            </div>
            <div className="mt-3 flex flex-wrap gap-2">
              {vaultInfo.isUserAllocator && <span className="badge badge-success">You are Allocator</span>}
              {vaultInfo.isUserCurator && <span className="badge badge-info">You are Curator</span>}
              {vaultInfo.isAdapterAdded ? (
                <span className="badge badge-success">Adapter Added</span>
              ) : (
                <span className="badge badge-warning">Adapter Not Added</span>
              )}
              {lpAdapterInfo && <span className="badge badge-neutral">LP: {lpAdapterInfo.marketCount} Markets</span>}
              {buyerAdapterInfo && (
                <span className="badge badge-accent">Buyer: {buyerAdapterInfo.marketCount} Markets</span>
              )}
            </div>

            {/* LP Market Allocations */}
            {lpAdapterInfo && lpAdapterInfo.marketAllocations.length > 0 && (
              <div className="mt-4">
                <h4 className="font-medium text-sm mb-2">LP Market Allocations</h4>
                <div className="overflow-x-auto">
                  <table className="table table-sm">
                    <thead>
                      <tr>
                        <th>Market ID</th>
                        <th className="text-right">Shares</th>
                        <th className="text-right">Value (USDC)</th>
                      </tr>
                    </thead>
                    <tbody>
                      {lpAdapterInfo.marketAllocations.map((allocation: MarketAllocation) => (
                        <tr key={allocation.marketId}>
                          <td className="font-mono text-xs">
                            {allocation.marketId.slice(0, 10)}...{allocation.marketId.slice(-8)}
                          </td>
                          <td className="text-right font-mono text-xs">{formatUnits(allocation.shares, 18)}</td>
                          <td className="text-right font-semibold">{formatUnits(allocation.value, 6)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {/* Buyer Market Allocations */}
            {buyerAdapterInfo && buyerAdapterInfo.marketAllocations.length > 0 && (
              <div className="mt-4">
                <h4 className="font-medium text-sm mb-2">Buyer Positions (Collateral)</h4>
                <div className="overflow-x-auto">
                  <table className="table table-sm">
                    <thead>
                      <tr>
                        <th>Market ID</th>
                        <th className="text-right">Collateral (USDC)</th>
                      </tr>
                    </thead>
                    <tbody>
                      {buyerAdapterInfo.marketAllocations.map((allocation: MarketAllocation) => (
                        <tr key={allocation.marketId}>
                          <td className="font-mono text-xs">
                            {allocation.marketId.slice(0, 10)}...{allocation.marketId.slice(-8)}
                          </td>
                          <td className="text-right font-semibold">{formatUnits(allocation.value, 6)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        )}

        {/* Deposit / Withdraw from Vault */}
        {vaultInfo && connectedAddress && (
          <div className="bg-base-200 rounded-lg p-4 mb-6">
            <h3 className="font-medium mb-3">Deposit / Withdraw</h3>
            <p className="text-sm text-base-content/60 mb-3">
              Your Wallet Balance: {formatUnits(userBalance, 6)} USDC | Vault Total Assets:{" "}
              {formatUnits(vaultInfo.totalAssets, 6)} USDC
            </p>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {/* Deposit */}
              <div className="flex flex-wrap gap-2 items-end">
                <div className="form-control">
                  <label className="label">
                    <span className="label-text text-sm">Deposit Amount (USDC)</span>
                  </label>
                  <input
                    type="text"
                    placeholder="1000"
                    className="input input-bordered input-sm w-48"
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
              {/* Withdraw */}
              <div className="flex flex-wrap gap-2 items-end">
                <div className="form-control">
                  <label className="label">
                    <span className="label-text text-sm">Withdraw Amount (USDC)</span>
                  </label>
                  <input
                    type="text"
                    placeholder="1000"
                    className="input input-bordered input-sm w-48"
                    value={vaultWithdrawAmount}
                    onChange={e => setVaultWithdrawAmount(e.target.value)}
                  />
                </div>
                <button
                  className="btn btn-secondary btn-sm"
                  onClick={handleVaultWithdraw}
                  disabled={isLoading || !vaultWithdrawAmount || parseFloat(vaultWithdrawAmount) <= 0}
                >
                  {isLoading ? <span className="loading loading-spinner loading-xs"></span> : "Withdraw"}
                </button>
              </div>
            </div>
            <p className="text-xs text-base-content/60 mt-2">
              Deposit transfers USDC to the vault and mints vault shares. Withdraw burns shares and returns USDC.
            </p>
          </div>
        )}

        {/* Setup Actions (Curator) */}
        {vaultInfo && vaultInfo.isUserCurator && (
          <div className="bg-base-200 rounded-lg p-4 mb-6">
            <h3 className="font-medium mb-3">Curator Actions</h3>

            {/* Add Adapter */}
            {!vaultInfo.isAdapterAdded && (
              <div className="mb-4">
                <button className="btn btn-primary btn-sm" onClick={handleAddAdapter} disabled={isLoading}>
                  {isLoading ? <span className="loading loading-spinner loading-xs"></span> : "Add Adapter to Vault"}
                </button>
              </div>
            )}

            {/* Manage Allocators */}
            <div className="flex flex-wrap gap-2 items-end">
              <div className="form-control">
                <label className="label">
                  <span className="label-text text-sm">Allocator Address</span>
                </label>
                <input
                  type="text"
                  placeholder="0x..."
                  className="input input-bordered input-sm w-64"
                  value={allocatorAddress}
                  onChange={e => setAllocatorAddress(e.target.value)}
                />
              </div>
              <button
                className="btn btn-success btn-sm"
                onClick={() => handleSetAllocator(true)}
                disabled={isLoading || !isValidAddress(allocatorAddress)}
              >
                Add Allocator
              </button>
              <button
                className="btn btn-error btn-sm"
                onClick={() => handleSetAllocator(false)}
                disabled={isLoading || !isValidAddress(allocatorAddress)}
              >
                Remove Allocator
              </button>
            </div>
          </div>
        )}

        {/* Allocation Actions */}
        {vaultInfo && vaultInfo.isUserAllocator && vaultInfo.isAdapterAdded && (
          <div className="bg-base-200 rounded-lg p-4">
            <h3 className="font-medium mb-3">Allocate / Deallocate</h3>

            <div className="form-control mb-4 max-w-xs">
              <label className="label">
                <span className="label-text text-sm">Amount (USDC)</span>
              </label>
              <input
                type="text"
                placeholder="1000"
                className="input input-bordered input-sm w-full"
                value={amount}
                onChange={e => setAmount(e.target.value)}
              />
              <label className="label">
                <span className="label-text-alt text-base-content/60">
                  Market ID is read from the adapter automatically
                </span>
              </label>
            </div>

            <div className="flex gap-2">
              <button
                className="btn btn-primary"
                onClick={handleAllocate}
                disabled={isLoading || !isValidAddress(adapterAddress) || !amount}
              >
                {isLoading ? <span className="loading loading-spinner loading-xs"></span> : "Allocate (Supply)"}
              </button>
              <button
                className="btn btn-secondary"
                onClick={handleDeallocate}
                disabled={isLoading || !isValidAddress(adapterAddress) || !amount}
              >
                {isLoading ? <span className="loading loading-spinner loading-xs"></span> : "Deallocate (Withdraw)"}
              </button>
            </div>

            {!isValidAddress(adapterAddress) && (
              <p className="text-xs text-warning mt-2">Enter a valid LP Adapter Address above to enable allocation.</p>
            )}

            <p className="text-xs text-base-content/60 mt-3">
              Note: Deallocation will fail if collateral is locked in active swaps.
            </p>
          </div>
        )}

        {/* Buyer Actions: Supply Collateral / Buy Swap / Make Payment */}
        {vaultInfo && vaultInfo.isUserAllocator && vaultInfo.isAdapterAdded && (
          <div className="bg-base-200 rounded-lg p-4 mt-4">
            <h3 className="font-medium mb-3">Buyer Actions</h3>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-4">
              <div className="form-control">
                <label className="label">
                  <span className="label-text text-sm">Market ID (bytes32)</span>
                </label>
                <input
                  type="text"
                  placeholder="0x..."
                  className={`input input-bordered input-sm w-full ${buyMarketId && !isValidBytes32(buyMarketId) ? "input-error" : ""}`}
                  value={buyMarketId}
                  onChange={e => setBuyMarketId(e.target.value)}
                />
              </div>
              <div className="form-control">
                <label className="label">
                  <span className="label-text text-sm">Collateral Amount (USDC)</span>
                </label>
                <input
                  type="text"
                  placeholder="1000"
                  className="input input-bordered input-sm w-full"
                  value={collateralAmount}
                  onChange={e => setCollateralAmount(e.target.value)}
                />
              </div>
              <div className="form-control">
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
              </div>
            </div>

            <div className="flex gap-2 flex-wrap">
              <button
                className="btn btn-primary"
                onClick={handleSupplyBuyerCollateral}
                disabled={
                  isLoading || !isValidAddress(buyerAdapterAddress) || !isValidBytes32(buyMarketId) || !collateralAmount
                }
              >
                {isLoading ? <span className="loading loading-spinner loading-xs"></span> : "1. Supply Collateral"}
              </button>
              <button
                className="btn btn-accent"
                onClick={handleBuySwap}
                disabled={
                  isLoading || !isValidAddress(buyerAdapterAddress) || !isValidBytes32(buyMarketId) || !notionalAmount
                }
              >
                {isLoading ? <span className="loading loading-spinner loading-xs"></span> : "2. Buy Swap"}
              </button>
              <button
                className="btn btn-warning"
                onClick={handleMakePayment}
                disabled={isLoading || !isValidAddress(buyerAdapterAddress) || !isValidBytes32(buyMarketId)}
              >
                {isLoading ? <span className="loading loading-spinner loading-xs"></span> : "Make Payment"}
              </button>
            </div>

            {!isValidAddress(buyerAdapterAddress) && (
              <p className="text-xs text-warning mt-2">
                Enter a valid Buyer Adapter Address above to enable buyer actions.
              </p>
            )}

            {/* Withdraw Collateral */}
            <div className="mt-4 pt-4 border-t border-base-300">
              <h4 className="text-sm font-medium mb-2">Withdraw Buyer Collateral</h4>
              <div className="flex gap-2 items-end">
                <div className="form-control">
                  <label className="label">
                    <span className="label-text text-sm">Withdraw Amount (USDC)</span>
                  </label>
                  <input
                    type="text"
                    placeholder="1000"
                    className="input input-bordered input-sm w-40"
                    value={withdrawAmount}
                    onChange={e => setWithdrawAmount(e.target.value)}
                  />
                </div>
                <button
                  className="btn btn-secondary btn-sm"
                  onClick={handleWithdrawBuyerCollateral}
                  disabled={
                    isLoading || !isValidAddress(buyerAdapterAddress) || !isValidBytes32(buyMarketId) || !withdrawAmount
                  }
                >
                  {isLoading ? <span className="loading loading-spinner loading-xs"></span> : "Withdraw Collateral"}
                </button>
              </div>
            </div>

            <p className="text-xs text-base-content/60 mt-3">
              1. Supply Collateral: Deposits to buyer&apos;s global balance. 2. Buy Swap: Uses global balance to open a
              swap position. Make Payment: Settles obligations. Withdraw Collateral: Returns unused collateral from
              global balance to vault.
            </p>
          </div>
        )}

        {/* Not Connected / Not Authorized Messages */}
        {!connectedAddress && (
          <div className="alert alert-warning">
            <span>Please connect your wallet to manage vaults.</span>
          </div>
        )}

        {connectedAddress && vaultInfo && !vaultInfo.isUserAllocator && !vaultInfo.isUserCurator && (
          <div className="alert alert-info">
            <span>You are not an allocator or curator for this vault.</span>
          </div>
        )}
      </div>
    </div>
  );
};

export default VaultCreationPage;
