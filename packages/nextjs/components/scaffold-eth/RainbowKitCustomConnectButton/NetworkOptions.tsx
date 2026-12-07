import { ActionSheetRow } from "./WalletActionSheet";
import { useTheme } from "next-themes";
import { useAccount, useSwitchChain } from "wagmi";
import { ArrowsRightLeftIcon } from "@heroicons/react/24/solid";
import { getNetworkColor } from "~~/hooks/scaffold-eth";
import { getTargetNetworks } from "~~/utils/scaffold-eth";

const allowedNetworks = getTargetNetworks();

type NetworkOptionsProps = {
  hidden?: boolean;
  /** "menu" (default): dropdown menu items. "sheet": action-sheet rows for the phone wallet sheet. */
  variant?: "menu" | "sheet";
  /** Called after a switch is requested (the sheet closes itself). */
  onSwitch?: () => void;
};

export const NetworkOptions = ({ hidden = false, variant = "menu", onSwitch }: NetworkOptionsProps) => {
  const { switchChain } = useSwitchChain();
  const { chain } = useAccount();
  const { resolvedTheme } = useTheme();
  const isDarkMode = resolvedTheme === "dark";

  return (
    <>
      {allowedNetworks
        .filter(allowedNetwork => allowedNetwork.id !== chain?.id)
        .map(allowedNetwork => {
          const switchTo = () => {
            switchChain?.({ chainId: allowedNetwork.id });
            onSwitch?.();
          };
          const label = (
            <span>
              Switch to{" "}
              <span
                style={{
                  color: getNetworkColor(allowedNetwork, isDarkMode),
                }}
              >
                {allowedNetwork.name}
              </span>
            </span>
          );

          if (variant === "sheet") {
            return (
              <ActionSheetRow key={allowedNetwork.id} icon={ArrowsRightLeftIcon} onClick={switchTo}>
                {label}
              </ActionSheetRow>
            );
          }

          return (
            <li key={allowedNetwork.id} className={hidden ? "hidden" : ""}>
              <button
                className="menu-item btn-sm rounded-xl! flex gap-3 py-3 whitespace-nowrap"
                type="button"
                onClick={switchTo}
              >
                <ArrowsRightLeftIcon className="h-6 w-4 ml-2 sm:ml-0" />
                {label}
              </button>
            </li>
          );
        })}
    </>
  );
};
