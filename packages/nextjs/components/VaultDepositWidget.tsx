"use client";

import React, { useState } from "react";
import { formatUnits } from "viem";
import { useAccount } from "wagmi";
import { useVaultUserPosition } from "~~/hooks/useVaultUserPosition";

interface VaultDepositWidgetProps {
  vaultAddress: `0x${string}`;
  assetAddress: `0x${string}`;
  assetSymbol?: string;
  assetDecimals?: number;
  onSuccess?: () => void;
}

const VaultDepositWidget: React.FC<VaultDepositWidgetProps> = ({
  vaultAddress,
  assetAddress,
  assetSymbol = "USDC",
  assetDecimals = 6,
  onSuccess,
}) => {
  const { isConnected } = useAccount();
  const { position, isLoading, isDepositing, isWithdrawing, deposit, withdraw } = useVaultUserPosition(
    vaultAddress,
    assetAddress,
    assetDecimals,
  );

  const [depositAmount, setDepositAmount] = useState("");
  const [withdrawAmount, setWithdrawAmount] = useState("");
  const [activeTab, setActiveTab] = useState<"deposit" | "withdraw">("deposit");

  // Format values for display
  // Note: shares use the same decimals as the underlying asset in MockVaultV2
  const formattedShares = Number(formatUnits(position.shares, assetDecimals)).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 6,
  });
  const formattedShareValue = Number(formatUnits(position.assetsValue, assetDecimals)).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  const formattedWalletBalance = Number(formatUnits(position.walletBalance, assetDecimals)).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });

  const handleDeposit = async () => {
    const success = await deposit(depositAmount);
    if (success) {
      setDepositAmount("");
      onSuccess?.();
    }
  };

  const handleWithdraw = async () => {
    const success = await withdraw(withdrawAmount);
    if (success) {
      setWithdrawAmount("");
      onSuccess?.();
    }
  };

  const handleMaxDeposit = () => {
    setDepositAmount(formatUnits(position.walletBalance, assetDecimals));
  };

  const handleMaxWithdraw = () => {
    const maxAmount = position.maxWithdrawable > 0n ? position.maxWithdrawable : position.assetsValue;
    setWithdrawAmount(formatUnits(maxAmount, assetDecimals));
  };

  if (!isConnected) {
    return (
      <div className="card">
        <div className="card-body">
          <h2 className="card-title">Your Position</h2>
          <div className="alert alert-info">
            <span>Connect your wallet to deposit or withdraw.</span>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="card">
      <div className="card-body">
        <h2 className="card-title mb-4">Your Position</h2>

        {/* User Balance Display */}
        <div className="bg-base-200 rounded-lg p-4 mb-4">
          <div className="grid grid-cols-2 gap-4">
            <div>
              <span className="text-base-content/60 text-sm block">Current Value</span>
              {isLoading ? (
                <span className="loading loading-spinner loading-xs"></span>
              ) : (
                <>
                  <span className="font-semibold text-lg">
                    {formattedShareValue} {assetSymbol}
                  </span>
                  <span className="text-base-content/60 text-xs block">{formattedShares} shares</span>
                </>
              )}
            </div>
            <div>
              <span className="text-base-content/60 text-sm block">Wallet Balance</span>
              {isLoading ? (
                <span className="loading loading-spinner loading-xs"></span>
              ) : (
                <span className="font-semibold text-lg">
                  {formattedWalletBalance} {assetSymbol}
                </span>
              )}
            </div>
          </div>
        </div>

        {/* Tabs */}
        <div className="tabs tabs-boxed mb-4" role="tablist" aria-label="Vault action">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "deposit"}
            className={`tab flex-1 max-lg:min-h-11 ${activeTab === "deposit" ? "tab-active" : ""}`}
            onClick={() => setActiveTab("deposit")}
          >
            Deposit
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "withdraw"}
            className={`tab flex-1 max-lg:min-h-11 ${activeTab === "withdraw" ? "tab-active" : ""}`}
            onClick={() => setActiveTab("withdraw")}
          >
            Withdraw
          </button>
        </div>

        {/* Deposit Form */}
        {activeTab === "deposit" && (
          <div>
            <div className="form-control">
              <label className="label flex-wrap whitespace-normal gap-y-0.5">
                <span className="label-text">Amount to Deposit</span>
                <span className="label-text-alt min-w-0 [overflow-wrap:anywhere]">
                  Balance: {formattedWalletBalance} {assetSymbol}
                </span>
              </label>
              <div className="join w-full">
                <input
                  type="text"
                  enterKeyHint="done"
                  autoComplete="off"
                  placeholder="0.00"
                  className="input input-bordered join-item flex-1 min-w-0 max-lg:h-12"
                  aria-label="Amount to deposit"
                  value={depositAmount}
                  onChange={e => setDepositAmount(e.target.value)}
                  disabled={isDepositing}
                />
                <button
                  type="button"
                  className="btn btn-outline join-item max-lg:h-12 max-lg:min-h-12"
                  onClick={handleMaxDeposit}
                  disabled={isDepositing}
                >
                  MAX
                </button>
              </div>
            </div>

            <button
              className="btn btn-primary w-full mt-4 max-lg:min-h-13!"
              onClick={handleDeposit}
              disabled={isDepositing || !depositAmount || parseFloat(depositAmount) <= 0}
            >
              {isDepositing ? (
                <>
                  <span className="loading loading-spinner loading-sm"></span>
                  Depositing...
                </>
              ) : (
                `Deposit ${assetSymbol}`
              )}
            </button>
          </div>
        )}

        {/* Withdraw Form */}
        {activeTab === "withdraw" && (
          <div>
            <div className="form-control">
              <label className="label flex-wrap whitespace-normal gap-y-0.5">
                <span className="label-text">Amount to Withdraw</span>
                <span className="label-text-alt min-w-0 [overflow-wrap:anywhere]">
                  Available: {formattedShareValue} {assetSymbol}
                </span>
              </label>
              <div className="join w-full">
                <input
                  type="text"
                  enterKeyHint="done"
                  autoComplete="off"
                  placeholder="0.00"
                  className="input input-bordered join-item flex-1 min-w-0 max-lg:h-12"
                  aria-label="Amount to withdraw"
                  value={withdrawAmount}
                  onChange={e => setWithdrawAmount(e.target.value)}
                  disabled={isWithdrawing}
                />
                <button
                  type="button"
                  className="btn btn-outline join-item max-lg:h-12 max-lg:min-h-12"
                  onClick={handleMaxWithdraw}
                  disabled={isWithdrawing}
                >
                  MAX
                </button>
              </div>
            </div>

            <button
              className="btn btn-secondary w-full mt-4 max-lg:min-h-13!"
              onClick={handleWithdraw}
              disabled={
                isWithdrawing || !withdrawAmount || parseFloat(withdrawAmount) <= 0 || position.assetsValue === 0n
              }
            >
              {isWithdrawing ? (
                <>
                  <span className="loading loading-spinner loading-sm"></span>
                  Withdrawing...
                </>
              ) : (
                `Withdraw ${assetSymbol}`
              )}
            </button>

            {position.assetsValue === 0n && (
              <p className="text-sm text-base-content/60 mt-2 text-center">No funds deposited to withdraw.</p>
            )}
          </div>
        )}
      </div>
    </div>
  );
};

export default VaultDepositWidget;
