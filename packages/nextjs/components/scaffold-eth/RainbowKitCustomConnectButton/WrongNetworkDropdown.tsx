import { useState } from "react";
import { NetworkOptions } from "./NetworkOptions";
import { ActionSheetGroup, ActionSheetRow } from "./WalletActionSheet";
import { useDisconnect } from "wagmi";
import { ArrowLeftOnRectangleIcon, ChevronDownIcon, ExclamationTriangleIcon } from "@heroicons/react/24/outline";
import { BottomSheet } from "~~/components/ui/BottomSheet";

export const WrongNetworkDropdown = () => {
  const { disconnect } = useDisconnect();
  // Below lg a compact capsule opens the options as an action sheet; the focus-driven dropdown is
  // desktop only.
  const [sheetOpen, setSheetOpen] = useState(false);

  return (
    <>
      <button
        type="button"
        className="relative inline-flex h-9 shrink-0 items-center gap-1 whitespace-nowrap rounded-full bg-error/15 pl-2.5 pr-2 font-sans text-[15px] font-semibold text-error transition-opacity duration-150 after:absolute after:inset-x-0 after:-inset-y-1 after:content-[''] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-error active:opacity-70 motion-reduce:transition-none lg:hidden"
        aria-haspopup="dialog"
        aria-expanded={sheetOpen}
        onClick={() => setSheetOpen(true)}
      >
        <ExclamationTriangleIcon className="h-[18px] w-[18px]" aria-hidden="true" />
        <span>Wrong network</span>
        <ChevronDownIcon className="h-4 w-4" aria-hidden="true" />
      </button>
      <div className="dropdown dropdown-end mr-2 max-lg:hidden">
        <label tabIndex={0} className="btn btn-error btn-sm dropdown-toggle gap-1">
          <span>Wrong network</span>
          <ChevronDownIcon className="h-6 w-4 ml-2 sm:ml-0" />
        </label>
        <ul
          tabIndex={0}
          className="dropdown-content menu p-2 mt-1 shadow-center shadow-accent bg-base-200 rounded-box gap-1"
        >
          <NetworkOptions />
          <li>
            <button
              className="menu-item text-error btn-sm rounded-xl! flex gap-3 py-3"
              type="button"
              onClick={() => disconnect()}
            >
              <ArrowLeftOnRectangleIcon className="h-6 w-4 ml-2 sm:ml-0" />
              <span>Disconnect</span>
            </button>
          </li>
        </ul>
      </div>

      <BottomSheet open={sheetOpen} onClose={() => setSheetOpen(false)} title="Wrong Network">
        <p className="pb-4 text-[15px] text-base-content/70">Switch your wallet to a supported network to continue.</p>
        <ActionSheetGroup>
          <NetworkOptions variant="sheet" onSwitch={() => setSheetOpen(false)} />
        </ActionSheetGroup>
        <ActionSheetGroup className="mt-4">
          <ActionSheetRow
            icon={ArrowLeftOnRectangleIcon}
            tone="destructive"
            onClick={() => {
              setSheetOpen(false);
              disconnect();
            }}
          >
            Disconnect
          </ActionSheetRow>
        </ActionSheetGroup>
      </BottomSheet>
    </>
  );
};
