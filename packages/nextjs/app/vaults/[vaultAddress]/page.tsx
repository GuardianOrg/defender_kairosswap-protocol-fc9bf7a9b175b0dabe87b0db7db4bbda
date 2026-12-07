"use client";

import React, { useEffect, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import type { NextPage } from "next";
import { formatUnits } from "viem";
import VaultDepositWidget from "~~/components/VaultDepositWidget";
import VaultMarketAllocations from "~~/components/VaultMarketAllocations";
import { Address } from "~~/components/scaffold-eth";
import { PanelSkeleton } from "~~/components/ui/Skeletons";
import { KairosAdapter, useCreatedAdapters } from "~~/hooks/useCreatedAdapters";
import { useVaultDetail } from "~~/hooks/useVaultDetail";
import { useTokenSymbol } from "~~/utils/swapMarkets";

const VaultDetailPage: NextPage = () => {
  const params = useParams();
  const router = useRouter();
  const vaultAddress = params.vaultAddress as string;

  // Get vault list to find the adapter address
  const { adapters: vaults, isLoading: vaultsLoading, isSupported } = useCreatedAdapters();
  const [vault, setVault] = useState<KairosAdapter | null>(null);

  // Find the vault in the list
  useEffect(() => {
    if (vaults.length > 0 && vaultAddress) {
      const foundVault = vaults.find(v => v.vaultAddress.toLowerCase() === vaultAddress.toLowerCase());
      setVault(foundVault || null);
    }
  }, [vaults, vaultAddress]);

  // Get vault details once we have the adapter address
  const {
    vaultInfo,
    adapterInfo,
    marketAllocations,
    isLoading: detailLoading,
    error,
  } = useVaultDetail(
    vault?.vaultAddress as `0x${string}` | undefined,
    vault?.adapterAddress as `0x${string}` | undefined,
  );

  // Get token symbol for display
  const { symbol: tokenSymbol, isLoading: symbolLoading } = useTokenSymbol(vault?.asset);

  const isLoading = vaultsLoading || detailLoading;

  // Loading state
  if (isLoading && !vault) {
    return (
      <div className="container mx-auto px-4 py-8 space-y-6">
        <PanelSkeleton height="h-40" />
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          <div className="lg:col-span-2">
            <PanelSkeleton height="h-72" />
          </div>
          <PanelSkeleton height="h-72" />
        </div>
      </div>
    );
  }

  // Not supported network
  if (!isSupported) {
    return (
      <div className="container mx-auto px-4 py-8">
        <button className="btn btn-ghost gap-2 mb-4 max-lg:-ml-4" onClick={() => router.push("/earn")}>
          ← Back to Vaults
        </button>
        <div className="alert alert-warning">
          <span>Vault functionality is not available on this network.</span>
        </div>
      </div>
    );
  }

  // Vault not found
  if (!vaultsLoading && !vault) {
    return (
      <div className="container mx-auto px-4 py-8">
        <button className="btn btn-ghost gap-2 mb-4 max-lg:-ml-4" onClick={() => router.push("/earn")}>
          ← Back to Vaults
        </button>
        <div className="alert alert-error">
          <span className="min-w-0 break-all">Vault not found: {vaultAddress}</span>
        </div>
      </div>
    );
  }

  // Error state
  if (error) {
    return (
      <div className="container mx-auto px-4 py-8">
        <button className="btn btn-ghost gap-2 mb-4 max-lg:-ml-4" onClick={() => router.push("/earn")}>
          ← Back to Vaults
        </button>
        <div className="alert alert-error">
          <span>{error}</span>
        </div>
      </div>
    );
  }

  // Format TVL
  const formattedTVL = vault ? formatUnits(vault.vaultBalance, 6) : "0";
  const displayTVL = Number(formattedTVL).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });

  // Get curator address (prefer from vaultInfo if available, fallback to owner)
  const curatorAddress = vaultInfo?.curator || vault?.owner;

  return (
    <div className="container mx-auto px-4 py-8">
      {/* Back Button */}
      <button className="btn btn-ghost gap-2 mb-4 lg:mb-6 max-lg:-ml-4" onClick={() => router.push("/earn")}>
        ← Back to Vaults
      </button>

      {/* Vault Header Card */}
      <div className="card mb-6">
        <div className="card-body">
          <h2 className="card-title mb-4">Vault Details</h2>

          <div className="grid grid-cols-2 md:grid-cols-3 gap-4 md:gap-6">
            {/* Curator */}
            <div>
              <span className="text-base-content/60 text-sm block mb-1">Curator</span>
              {curatorAddress ? (
                <Address address={curatorAddress} format="short" />
              ) : (
                <span className="loading loading-spinner loading-xs"></span>
              )}
            </div>

            {/* Asset */}
            <div>
              <span className="text-base-content/60 text-sm block mb-1">Asset</span>
              {symbolLoading ? (
                <span className="loading loading-spinner loading-xs"></span>
              ) : tokenSymbol ? (
                <span className="font-semibold">{tokenSymbol}</span>
              ) : vault?.asset ? (
                <span className="font-mono text-sm">{vault.asset.slice(0, 10)}...</span>
              ) : (
                "--"
              )}
            </div>

            {/* TVL */}
            <div className="max-md:col-span-2">
              <span className="text-base-content/60 text-sm block mb-1">Total Value Locked</span>
              <span className="font-semibold font-mono">
                {displayTVL} {tokenSymbol || ""}
              </span>
            </div>
          </div>

          {/* Vault Address */}
          <div className="mt-4 pt-4 border-t border-base-300">
            <span className="text-base-content/60 text-sm block mb-1">Vault Address</span>
            {vault?.vaultAddress ? (
              <Address address={vault.vaultAddress} />
            ) : (
              <span className="font-mono text-sm break-all">{vaultAddress}</span>
            )}
          </div>
        </div>
      </div>

      {/* Deposit Widget and Market Allocations */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Deposit/Withdraw Widget */}
        <div className="lg:col-span-1">
          {vault?.vaultAddress && vault?.asset && (
            <VaultDepositWidget
              vaultAddress={vault.vaultAddress}
              assetAddress={vault.asset}
              assetSymbol={tokenSymbol || "USDC"}
              assetDecimals={6}
            />
          )}
        </div>

        {/* Market Allocations */}
        <div className="lg:col-span-2">
          <VaultMarketAllocations
            allocations={marketAllocations}
            totalAssets={adapterInfo?.realAssets || 0n}
            assetSymbol={tokenSymbol || undefined}
            isLoading={detailLoading}
          />
        </div>
      </div>
    </div>
  );
};

export default VaultDetailPage;
