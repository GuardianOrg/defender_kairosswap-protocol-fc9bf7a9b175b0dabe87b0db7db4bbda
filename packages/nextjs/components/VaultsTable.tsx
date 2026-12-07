"use client";

import React, { useState } from "react";
import { useRouter } from "next/navigation";
import { formatUnits } from "viem";
import { Address } from "~~/components/scaffold-eth";
import { KairosAdapter } from "~~/hooks/useCreatedAdapters";
import { useTokenSymbol } from "~~/utils/swapMarkets";

interface VaultsTableProps {
  vaults: KairosAdapter[];
  isLoading?: boolean;
}

/**
 * Row component for vault table (desktop)
 */
const VaultRow: React.FC<{ vault: KairosAdapter }> = ({ vault }) => {
  const router = useRouter();
  const { symbol: tokenSymbol, isLoading: symbolLoading } = useTokenSymbol(vault.asset);

  const handleRowClick = () => {
    router.push(`/vaults/${vault.vaultAddress}`);
  };

  // Format TVL - assume 6 decimals for stablecoins, adjust if needed
  const formattedTVL = formatUnits(vault.vaultBalance, 6);
  const displayTVL = Number(formattedTVL).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });

  return (
    <tr className="row-link cursor-pointer" onClick={handleRowClick}>
      <td>
        <Address address={vault.owner} format="short" />
      </td>
      <td>
        {symbolLoading ? (
          <span className="loading loading-spinner loading-xs"></span>
        ) : tokenSymbol ? (
          <span className="font-semibold">{tokenSymbol}</span>
        ) : (
          <span className="font-mono text-sm">{vault.asset.slice(0, 8)}...</span>
        )}
      </td>
      <td className="cell-num">
        {symbolLoading ? (
          <span className="loading loading-spinner loading-xs"></span>
        ) : (
          <span>
            {displayTVL} {tokenSymbol || ""}
          </span>
        )}
      </td>
    </tr>
  );
};

/**
 * Card component for vault (mobile)
 */
const VaultCard: React.FC<{ vault: KairosAdapter }> = ({ vault }) => {
  const router = useRouter();
  const { symbol: tokenSymbol, isLoading: symbolLoading } = useTokenSymbol(vault.asset);

  const handleCardClick = () => {
    router.push(`/vaults/${vault.vaultAddress}`);
  };

  // Format TVL
  const formattedTVL = formatUnits(vault.vaultBalance, 6);
  const displayTVL = Number(formattedTVL).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });

  return (
    <div className="card cursor-pointer" onClick={handleCardClick}>
      <div className="card-body p-4">
        {/* Curator */}
        <div className="mb-2">
          <span className="text-base-content/60 text-sm">Curator</span>
          <div className="font-semibold">
            <Address address={vault.owner} format="short" />
          </div>
        </div>

        {/* Asset and TVL */}
        <div className="flex justify-between items-center">
          <div>
            <span className="text-base-content/60 text-sm">Asset</span>
            <div className="font-semibold">
              {symbolLoading ? (
                <span className="loading loading-spinner loading-xs"></span>
              ) : tokenSymbol ? (
                tokenSymbol
              ) : (
                <span className="font-mono text-sm">{vault.asset.slice(0, 8)}...</span>
              )}
            </div>
          </div>
          <div className="text-right">
            <span className="text-base-content/60 text-sm">TVL</span>
            <div className="font-semibold font-mono">
              {symbolLoading ? (
                <span className="loading loading-spinner loading-xs"></span>
              ) : (
                <>
                  {displayTVL} {tokenSymbol || ""}
                </>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

/**
 * VaultsTable component - displays vaults in a table (desktop) or cards (mobile)
 */
const VaultsTable: React.FC<VaultsTableProps> = ({ vaults, isLoading }) => {
  const [currentPage, setCurrentPage] = useState(1);
  const vaultsPerPage = 10;

  // Calculate pagination
  const totalPages = Math.ceil(vaults.length / vaultsPerPage);
  const startIndex = (currentPage - 1) * vaultsPerPage;
  const endIndex = startIndex + vaultsPerPage;
  const currentVaults = vaults.slice(startIndex, endIndex);

  const handlePageChange = (page: number) => {
    setCurrentPage(page);
  };

  if (isLoading) {
    return (
      <div className="flex justify-center items-center py-12">
        <span className="loading loading-spinner loading-lg"></span>
      </div>
    );
  }

  if (vaults.length === 0) {
    return (
      <div className="text-center py-12">
        <div className="text-xl font-semibold mb-2">No Vaults Found</div>
        <p className="text-base-content/60">No vaults have been created yet on this network.</p>
      </div>
    );
  }

  return (
    <>
      {/* Desktop Table View */}
      <div className="hidden lg:block overflow-x-auto">
        <table className="table w-full">
          <thead>
            <tr>
              <th>Curator</th>
              <th>Asset</th>
              <th className="cell-num">TVL</th>
            </tr>
          </thead>
          <tbody>
            {currentVaults.map(vault => (
              <VaultRow key={vault.vaultAddress} vault={vault} />
            ))}
          </tbody>
        </table>

        {/* Pagination Controls - Desktop */}
        {totalPages > 1 && (
          <div className="flex justify-center items-center gap-2 mt-4">
            <button
              className="btn btn-sm btn-outline"
              onClick={() => handlePageChange(currentPage - 1)}
              disabled={currentPage === 1}
            >
              Previous
            </button>
            <span className="px-4">
              Page {currentPage} of {totalPages}
            </span>
            <button
              className="btn btn-sm btn-outline"
              onClick={() => handlePageChange(currentPage + 1)}
              disabled={currentPage === totalPages}
            >
              Next
            </button>
          </div>
        )}
      </div>

      {/* Mobile Card View */}
      <div className="lg:hidden space-y-4">
        {currentVaults.map(vault => (
          <VaultCard key={vault.vaultAddress} vault={vault} />
        ))}

        {/* Pagination Controls - Mobile */}
        {totalPages > 1 && (
          <div className="flex justify-center items-center gap-2 mt-6">
            <button
              className="btn btn-sm btn-outline"
              onClick={() => handlePageChange(currentPage - 1)}
              disabled={currentPage === 1}
            >
              Previous
            </button>
            <span className="px-4">
              Page {currentPage} of {totalPages}
            </span>
            <button
              className="btn btn-sm btn-outline"
              onClick={() => handlePageChange(currentPage + 1)}
              disabled={currentPage === totalPages}
            >
              Next
            </button>
          </div>
        )}
      </div>
    </>
  );
};

export default VaultsTable;
