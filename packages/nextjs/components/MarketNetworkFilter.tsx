"use client";

import { useTheme } from "next-themes";
import { useAccount, useSwitchChain } from "wagmi";
import { CheckIcon, ChevronDownIcon } from "@heroicons/react/24/solid";
import { getNetworkColor, useTargetNetwork } from "~~/hooks/scaffold-eth";
import { useGlobalState } from "~~/services/store/store";
import { track } from "~~/utils/analytics";
import { getTargetNetworks, indexerChainName } from "~~/utils/scaffold-eth";

/**
 * Network switcher for the markets list.
 *
 * Single-select by design, not a multi-select checklist: the markets list is single-chain — every
 * read (the Views call and each row's follow-ups) keys off one active `targetNetwork` — so picking a
 * network switches the whole view and the markets refetch for that chain. A "show all chains" option
 * would need cross-chain aggregation (one Views read per chain, merged), which multiplies RPC load;
 * that's a separate feature, not something a checkbox should imply the page can already do.
 *
 * When a wallet is connected we switch the wallet's chain so the row reads and the trade flow stay on
 * one network; when disconnected we just set the browse network in the store. Rendered only when more
 * than one network is enabled (see NEXT_PUBLIC_ENABLED_CHAINS).
 *
 * A pick sends `Filter Used`; the page it was made on comes from the analytics context (product_line).
 */
export const MarketNetworkFilter = () => {
  const networks = getTargetNetworks();
  const { targetNetwork } = useTargetNetwork();
  const setTargetNetwork = useGlobalState(state => state.setTargetNetwork);
  const { isConnected } = useAccount();
  const { switchChain } = useSwitchChain();
  const { resolvedTheme } = useTheme();
  const isDark = resolvedTheme === "dark";

  if (networks.length <= 1) return null;

  const select = (network: (typeof networks)[number]) => {
    if (network.id !== targetNetwork.id) {
      // Sent once the switch has happened, so a switch rejected in the wallet isn't counted.
      const trackPick = () => track("Filter Used", { filter: "network", value: indexerChainName(network) });
      if (isConnected && switchChain) {
        switchChain({ chainId: network.id }, { onSuccess: trackPick });
      } else {
        setTargetNetwork(network);
        trackPick();
      }
    }
    // DaisyUI dropdowns close on blur — drop focus after a pick.
    (document.activeElement as HTMLElement | null)?.blur();
  };

  const Dot = ({ network }: { network: (typeof networks)[number] }) => (
    <span
      className="inline-block h-2 w-2 shrink-0"
      style={{ backgroundColor: getNetworkColor(network, isDark) }}
      aria-hidden
    />
  );

  return (
    <label className="flex items-center gap-2">
      <span className="filter-bar__label hidden md:inline text-sm font-medium text-base-content/70">Network</span>
      <div className="dropdown">
        <button
          tabIndex={0}
          type="button"
          className="btn btn-sm btn-outline border-base-300 gap-2 font-normal normal-case"
          aria-label="Filter markets by network"
        >
          <Dot network={targetNetwork} />
          <span className="max-w-[9rem] truncate">{targetNetwork.name}</span>
          <ChevronDownIcon className="h-4 w-4 opacity-60" />
        </button>
        <ul
          tabIndex={0}
          className="dropdown-content menu z-30 mt-1 w-56 border border-base-300 bg-base-200 p-1 shadow-lg"
        >
          {networks.map(network => {
            const active = network.id === targetNetwork.id;
            return (
              <li key={network.id}>
                <button
                  type="button"
                  onClick={() => select(network)}
                  className={`flex items-center gap-2 ${active ? "active text-primary font-medium" : ""}`}
                  aria-current={active}
                >
                  <Dot network={network} />
                  <span className="flex-1 truncate">{network.name}</span>
                  {active && <CheckIcon className="h-4 w-4 shrink-0" />}
                </button>
              </li>
            );
          })}
        </ul>
      </div>
    </label>
  );
};

export default MarketNetworkFilter;
