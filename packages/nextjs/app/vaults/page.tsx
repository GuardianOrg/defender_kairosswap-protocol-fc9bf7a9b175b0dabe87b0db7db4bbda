"use client";

import React from "react";
import type { NextPage } from "next";
import VaultsTable from "~~/components/VaultsTable";
import { LoadingState } from "~~/components/ui/LoadingState";
import { SectionHeader } from "~~/components/ui/SectionHeader";
import { useCreatedAdapters } from "~~/hooks/useCreatedAdapters";

const EarnPage: NextPage = () => {
  const { adapters: vaults, isLoading, error, isSupported } = useCreatedAdapters();

  // Loading state - fullscreen spinner
  if (isLoading && vaults.length === 0) {
    return <LoadingState text="Loading vaults..." />;
  }

  // Not supported network
  if (!isSupported) {
    return (
      <div className="container mx-auto px-4 py-8">
        <h1 className="text-4xl font-bold text-center mb-4">Earn</h1>
        <div className="alert alert-warning max-w-2xl mx-auto">
          <span>Vault functionality is coming soon.</span>
        </div>
      </div>
    );
  }

  // Error state
  if (error) {
    return (
      <div className="container mx-auto px-4 py-8">
        <h1 className="text-4xl font-bold text-center mb-4">Earn</h1>
        <div className="alert alert-error max-w-2xl mx-auto">
          <span>{error}</span>
        </div>
      </div>
    );
  }

  return (
    <div className="container mx-auto px-4 py-8">
      <SectionHeader
        title="Earn"
        subtitle="Deposit into vaults managed by curators to earn yield from Kairos markets."
      />

      <VaultsTable vaults={vaults} isLoading={isLoading} />
    </div>
  );
};

export default EarnPage;
