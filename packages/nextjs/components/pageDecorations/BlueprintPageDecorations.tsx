"use client";

import { base } from "viem/chains";
import deployedContracts from "~~/contracts/deployedContracts";
import { useDeployedContractInfo, useTargetNetwork } from "~~/hooks/scaffold-eth";

/**
 * Blueprint Page Decorations
 * Renders fixed-position corner markers and a dynamic title block overlay.
 * Corner markers are purely decorative. The title block shows live network
 * and contract info, with the contract row linking to the block explorer.
 */

// Fallback to Base mainnet SwapCore address when hook hasn't resolved yet
const BASE_SWAP_CORE = (deployedContracts as any)?.["8453"]?.SwapCore?.address as string | undefined;

export const BlueprintPageDecorations = () => {
  const { targetNetwork } = useTargetNetwork();
  const { data: swapCoreContract } = useDeployedContractInfo({ contractName: "SwapCore" });

  const network = targetNetwork ?? base;
  const networkName = network.name;
  const isL2 = network.sourceId !== undefined;
  const networkLabel = isL2 ? `${networkName} (L2)` : networkName;

  const contractAddress = swapCoreContract?.address ?? BASE_SWAP_CORE;
  const truncatedAddress = contractAddress ? `${contractAddress.slice(0, 6)}...${contractAddress.slice(-4)}` : "---";

  const explorerUrl = network.blockExplorers?.default?.url;
  const contractExplorerUrl = explorerUrl && contractAddress ? `${explorerUrl}/address/${contractAddress}` : undefined;

  return (
    <>
      {/* Corner markers */}
      <div className="bp-corners" aria-hidden="true">
        <span className="bp-corner bp-corner--tl">┌</span>
        <span className="bp-corner bp-corner--tr">┐</span>
        <span className="bp-corner bp-corner--bl">└</span>
        <span className="bp-corner bp-corner--br">┘</span>
      </div>

      {/* Title block — entire block links to contract on block explorer */}
      {contractExplorerUrl ? (
        <a
          href={contractExplorerUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="bp-titleblock bp-titleblock--link"
        >
          <div className="bp-titleblock__row">
            <span className="bp-titleblock__label">Protocol</span>
            <span className="bp-titleblock__val">Kairos</span>
          </div>
          <div className="bp-titleblock__row">
            <span className="bp-titleblock__label">Network</span>
            <span className="bp-titleblock__val">{networkLabel}</span>
          </div>
          <div className="bp-titleblock__row">
            <span className="bp-titleblock__label">Rev</span>
            <span className="bp-titleblock__val">1.0</span>
          </div>
          <div className="bp-titleblock__row">
            <span className="bp-titleblock__label">Contract</span>
            <span className="bp-titleblock__val">{truncatedAddress}</span>
          </div>
        </a>
      ) : (
        <div className="bp-titleblock">
          <div className="bp-titleblock__row">
            <span className="bp-titleblock__label">Protocol</span>
            <span className="bp-titleblock__val">Kairos</span>
          </div>
          <div className="bp-titleblock__row">
            <span className="bp-titleblock__label">Network</span>
            <span className="bp-titleblock__val">{networkLabel}</span>
          </div>
          <div className="bp-titleblock__row">
            <span className="bp-titleblock__label">Rev</span>
            <span className="bp-titleblock__val">1.0</span>
          </div>
          <div className="bp-titleblock__row">
            <span className="bp-titleblock__label">Contract</span>
            <span className="bp-titleblock__val">{truncatedAddress}</span>
          </div>
        </div>
      )}
    </>
  );
};
