"use client";

import type { ReactNode } from "react";
import { useAccount, useSwitchChain } from "wagmi";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { useGlobalState } from "~~/services/store/store";
import { getTargetNetworks } from "~~/utils/scaffold-eth";

/**
 * Renders a quest sheet's trade only once the app is on the trade's chain. The trade flows read the app's target
 * network for their markets and quotes (the wallet itself is asked onto the chain at send time), so a sheet opened
 * from Base for an Ethereum trade would quote the wrong chain. Same switch as /carry: the wallet when connected,
 * else the browse network.
 */
export const QuestChainGate = ({
  chainId,
  compact = false,
  children,
}: {
  chainId: number;
  /** A one-line card in place of a dashboard section's card, instead of the sheet's centred prompt. */
  compact?: boolean;
  children: ReactNode;
}) => {
  const { targetNetwork } = useTargetNetwork();
  const { isConnected } = useAccount();
  const { switchChain, isPending } = useSwitchChain();
  const setTargetNetwork = useGlobalState(s => s.setTargetNetwork);
  const network = getTargetNetworks().find(n => n.id === chainId);

  if (targetNetwork.id === chainId) return <>{children}</>;

  const switchTo = () => {
    if (!network) return;
    if (isConnected && switchChain) switchChain({ chainId });
    else setTargetNetwork(network);
  };

  if (compact)
    return (
      <div className="card flex-row items-center justify-between gap-3 p-4">
        <p className="m-0 text-[15px] text-base-content/70">
          {network ? `This trade is on ${network.name}` : "This network isn't enabled on this site."}
        </p>
        {network && (
          <button
            type="button"
            className="btn btn-sm btn-primary rounded-full! max-lg:min-h-11!"
            onClick={switchTo}
            disabled={isPending}
          >
            Switch to {network.name}
          </button>
        )}
      </div>
    );

  return (
    <div className="flex flex-col items-center gap-4 py-10 text-center">
      <p className="m-0 text-base-content/70">
        {network ? `This trade is on ${network.name}.` : "This trade's network isn't enabled on this site."}
      </p>
      {network && (
        <button
          type="button"
          className="btn btn-primary h-[50px] min-h-[50px] w-full max-w-xs rounded-full! text-[17px]"
          onClick={switchTo}
          disabled={isPending}
        >
          {isPending ? <span className="loading loading-spinner loading-sm" aria-hidden="true" /> : null}
          Switch to {network.name}
        </button>
      )}
    </div>
  );
};
