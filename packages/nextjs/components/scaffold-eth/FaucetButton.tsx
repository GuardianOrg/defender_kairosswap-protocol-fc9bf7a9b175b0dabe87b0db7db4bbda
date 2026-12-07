"use client";

import { useState } from "react";
import { hardhat } from "viem/chains";
import { useAccount } from "wagmi";
import { BanknotesIcon } from "@heroicons/react/24/outline";
import { useWatchBalance } from "~~/hooks/scaffold-eth/useWatchBalance";
import { notification } from "~~/utils/scaffold-eth";

// Sets balance to 100 ETH
const TARGET_BALANCE_HEX = "0x56BC75E2D63100000";

/**
 * FaucetButton button which lets you grab eth.
 * Uses hardhat_setBalance to avoid EVM execution issues on forked networks.
 */
export const FaucetButton = () => {
  const { address, chain: ConnectedChain } = useAccount();

  const { data: balance } = useWatchBalance({ address });

  const [loading, setLoading] = useState(false);

  const sendETH = async () => {
    if (!address) return;
    try {
      setLoading(true);
      const res = await fetch("http://127.0.0.1:8545", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "hardhat_setBalance",
          params: [address, TARGET_BALANCE_HEX],
          id: 1,
        }),
      });
      const json = await res.json();
      if (json.error) throw new Error(json.error.message);
      notification.success("Balance set to 100 ETH");
    } catch (error) {
      console.error("FaucetButton error:", error);
      notification.error("Failed to set balance");
    } finally {
      setLoading(false);
    }
  };

  // Render only on local chain
  if (ConnectedChain?.id !== hardhat.id) {
    return null;
  }

  const isBalanceZero = balance && balance.value === 0n;

  return (
    <div
      className={
        !isBalanceZero
          ? "ml-1"
          : "ml-1 tooltip tooltip-bottom tooltip-primary tooltip-open font-bold before:left-auto before:transform-none before:content-[attr(data-tip)] before:-translate-x-2/5"
      }
      data-tip="Grab funds from faucet"
    >
      <button className="btn btn-secondary btn-sm px-2 rounded-full" onClick={sendETH} disabled={loading}>
        {!loading ? (
          <BanknotesIcon className="h-4 w-4" />
        ) : (
          <span className="loading loading-spinner loading-xs"></span>
        )}
      </button>
    </div>
  );
};
