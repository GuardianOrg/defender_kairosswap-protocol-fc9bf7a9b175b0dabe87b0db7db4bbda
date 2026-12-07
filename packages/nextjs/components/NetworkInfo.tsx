"use client";

import deployedContracts from "~~/contracts/deployedContracts";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";

interface NetworkInfoProps {
  className?: string;
  /** Extra rows to render below network/contract info */
  children?: React.ReactNode;
}

/**
 * Displays current network + SwapCore contract address with a link to the block explorer.
 * The default (list-page footer) style is desktop-only: on phones it is developer detail the app
 * chrome shouldn't carry. Callers passing their own className (the market page's meta strip) keep it.
 */
export const NetworkInfo: React.FC<NetworkInfoProps> = ({ className, children }) => {
  const { targetNetwork } = useTargetNetwork();
  const chainId = targetNetwork.id;
  const swapCoreAddress = (deployedContracts as any)[chainId]?.SwapCore?.address as string | undefined;
  const explorerUrl = targetNetwork.blockExplorers?.default?.url;

  const contractUrl = swapCoreAddress && explorerUrl ? `${explorerUrl}/address/${swapCoreAddress}` : undefined;

  return (
    // overflow-wrap:anywhere: full 0x addresses / market ids are one unbreakable word each and would
    // otherwise push the page wider than a phone's screen.
    <div
      className={`[overflow-wrap:anywhere] ${className || "mt-8 p-4 bg-base-200 text-xs text-base-content/40 max-lg:hidden"}`}
    >
      {swapCoreAddress && (
        <div>
          SwapCore:{" "}
          {contractUrl ? (
            <a href={contractUrl} target="_blank" rel="noopener noreferrer" className="hover:text-primary underline">
              {swapCoreAddress}
            </a>
          ) : (
            swapCoreAddress
          )}
        </div>
      )}
      <div>
        Network: {targetNetwork.name} (ID: {targetNetwork.id})
      </div>
      {children}
    </div>
  );
};
