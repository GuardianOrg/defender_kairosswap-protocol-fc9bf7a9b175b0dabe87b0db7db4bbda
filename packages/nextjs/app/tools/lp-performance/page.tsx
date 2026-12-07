"use client";

import React, { useState } from "react";
import { VaultView } from "./_components/VaultView";
import { WalletView } from "./_components/WalletView";
import type { NextPage } from "next";

const LPPerformance: NextPage = () => {
  const [activeTab, setActiveTab] = useState<"vault" | "wallet">("vault");

  return (
    <div className="container mx-auto px-4 py-8 max-w-6xl">
      <h1 className="text-4xl font-bold mb-2">LP Performance</h1>
      <p className="text-base-content/70 mb-6">Track vault LP positions, returns, and utilization across markets.</p>

      <div className="tabs tabs-boxed mb-8 w-fit">
        <a className={`tab ${activeTab === "vault" ? "tab-active" : ""}`} onClick={() => setActiveTab("vault")}>
          Vault View
        </a>
        <a className={`tab ${activeTab === "wallet" ? "tab-active" : ""}`} onClick={() => setActiveTab("wallet")}>
          Wallet View
        </a>
      </div>

      {activeTab === "vault" ? <VaultView /> : <WalletView />}
    </div>
  );
};

export default LPPerformance;
