"use client";

import React, { useEffect, useState } from "react";
import { isAddress } from "viem";
import LpPositionsTable from "~~/components/LpPositionsTable";
import { useLpPositions } from "~~/hooks/useLpPositions";

export const WalletView = () => {
  const [walletAddress, setWalletAddress] = useState("");
  const [queryAddress, setQueryAddress] = useState<string>("");
  const [isValidAddr, setIsValidAddr] = useState(false);

  useEffect(() => {
    setIsValidAddr(walletAddress.trim() !== "" && isAddress(walletAddress));
  }, [walletAddress]);

  const { positions: lpPositions, isLoading, error } = useLpPositions(queryAddress || undefined);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (isValidAddr) setQueryAddress(walletAddress);
  };

  return (
    <>
      {/* Search Form */}
      <div className="card bg-base-100 shadow-xl mb-8">
        <div className="card-body">
          <form onSubmit={handleSubmit} className="space-y-4">
            <div className="form-control">
              <label className="label">
                <span className="label-text">Wallet Address</span>
                {walletAddress && !isValidAddr && <span className="label-text-alt text-error">Invalid address</span>}
              </label>
              <div className="flex gap-2">
                <input
                  type="text"
                  placeholder="0x..."
                  value={walletAddress}
                  onChange={e => setWalletAddress(e.target.value)}
                  className={`input input-bordered flex-1 font-mono ${walletAddress && !isValidAddr ? "input-error" : ""}`}
                />
                {queryAddress && (
                  <button
                    type="button"
                    className="btn btn-outline"
                    onClick={() => {
                      setWalletAddress("");
                      setQueryAddress("");
                    }}
                  >
                    Clear
                  </button>
                )}
                <button type="submit" className="btn btn-primary" disabled={!isValidAddr || isLoading}>
                  {isLoading ? (
                    <>
                      <span className="loading loading-spinner loading-sm"></span> Loading...
                    </>
                  ) : (
                    "Search"
                  )}
                </button>
              </div>
            </div>
          </form>
        </div>
      </div>

      {/* Read failure — do NOT fall through to "0 positions": a Views deployment
          that predates the viewLPDashboard lens reverts this read, and rendering
          it as an empty wallet hides the outage. */}
      {queryAddress && !isLoading && error && (
        <div className="alert alert-error mb-8">
          <div>
            <p className="font-semibold">Failed to load LP positions from the Views lens.</p>
            <p className="text-sm mt-1">
              If this network&apos;s Views deployment predates the LP dashboard lens, this read reverts until Views is
              redeployed — positions may exist even though none are shown.
            </p>
            <p className="text-xs font-mono mt-2 break-all opacity-70">{error.message?.slice(0, 300)}</p>
          </div>
        </div>
      )}

      {/* Results */}
      {queryAddress && !isLoading && !error && (
        <>
          {/* Summary */}
          <div className="stats stats-vertical lg:stats-horizontal shadow bg-base-200 w-full mb-8">
            <div className="stat">
              <div className="stat-title">Wallet</div>
              <div className="stat-value text-sm font-mono break-all">
                {queryAddress.slice(0, 10)}...{queryAddress.slice(-8)}
              </div>
            </div>
            <div className="stat">
              <div className="stat-title">Positions</div>
              <div className="stat-value text-primary">{lpPositions.length}</div>
            </div>
          </div>

          {/* Positions Table */}
          <LpPositionsTable positions={lpPositions} isLoading={false} account={queryAddress} />
        </>
      )}

      {/* Empty State */}
      {!queryAddress && (
        <div className="card bg-base-100 shadow-xl">
          <div className="card-body text-center py-12 text-base-content/60">
            <p className="text-xl mb-2">Enter a wallet address to get started</p>
            <p className="text-sm">View LP positions and performance metrics for any address</p>
          </div>
        </div>
      )}
    </>
  );
};
