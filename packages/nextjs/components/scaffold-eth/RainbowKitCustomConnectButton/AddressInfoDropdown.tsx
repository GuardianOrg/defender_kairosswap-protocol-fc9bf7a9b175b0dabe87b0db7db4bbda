import { useRef, useState } from "react";
import Link from "next/link";
import { AddressQRCode } from "./AddressQRCodeModal";
import { NetworkOptions } from "./NetworkOptions";
import { ActionSheetGroup, ActionSheetRow } from "./WalletActionSheet";
import { getAddress } from "viem";
import { Address } from "viem";
import { useDisconnect } from "wagmi";
import {
  ArrowLeftOnRectangleIcon,
  ArrowTopRightOnSquareIcon,
  ArrowsRightLeftIcon,
  CheckCircleIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  Cog6ToothIcon,
  DocumentDuplicateIcon,
  QrCodeIcon,
} from "@heroicons/react/24/outline";
import { BlockieAvatar, isENS } from "~~/components/scaffold-eth";
import { BottomSheet } from "~~/components/ui/BottomSheet";
import { useCopyToClipboard, useOutsideClick } from "~~/hooks/scaffold-eth";
import { getTargetNetworks } from "~~/utils/scaffold-eth";

const allowedNetworks = getTargetNetworks();

type AddressInfoDropdownProps = {
  address: Address;
  blockExplorerAddressLink: string | undefined;
  displayName: string;
  ensAvatar?: string;
};

export const AddressInfoDropdown = ({
  address,
  ensAvatar,
  displayName,
  blockExplorerAddressLink,
}: AddressInfoDropdownProps) => {
  const { disconnect } = useDisconnect();
  const checkSumAddress = getAddress(address);

  const { copyToClipboard: copyAddressToClipboard, isCopiedToClipboard: isAddressCopiedToClipboard } =
    useCopyToClipboard();
  const [selectingNetwork, setSelectingNetwork] = useState(false);
  // Below lg the menu is an action sheet (and the QR code its own sheet) instead of the dropdown.
  const [sheet, setSheet] = useState<"actions" | "qr" | null>(null);
  const dropdownRef = useRef<HTMLDetailsElement>(null);
  const shortAddress = checkSumAddress?.slice(0, 6) + "..." + checkSumAddress?.slice(-4);
  // The nav-bar chip (below lg) has room for a shorter form.
  const chipLabel = isENS(displayName) ? displayName : `${checkSumAddress.slice(0, 4)}…${checkSumAddress.slice(-4)}`;
  const closeSheet = () => setSheet(null);

  const closeDropdown = () => {
    setSelectingNetwork(false);
    dropdownRef.current?.removeAttribute("open");
  };

  useOutsideClick(dropdownRef, closeDropdown);

  return (
    <>
      {/* Below lg: a compact avatar + address chip that opens the wallet action sheet. */}
      <button
        type="button"
        className="relative flex h-9 min-w-0 max-w-[11rem] shrink-0 items-center gap-2 rounded-full bg-base-content/[0.07] pl-1 pr-3 font-mono text-[14px] font-medium text-base-content transition-colors duration-150 after:absolute after:inset-x-0 after:-inset-y-1 after:content-[''] hover:bg-base-content/10 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary active:bg-base-content/[0.14] motion-reduce:transition-none lg:hidden"
        aria-haspopup="dialog"
        aria-expanded={sheet !== null}
        aria-label={`Wallet ${isENS(displayName) ? displayName : checkSumAddress}`}
        onClick={() => setSheet("actions")}
      >
        <span className="flex shrink-0">
          <BlockieAvatar address={checkSumAddress} size={28} ensImage={ensAvatar} />
        </span>
        <span className="truncate">{chipLabel}</span>
      </button>
      <details ref={dropdownRef} className="dropdown dropdown-end leading-3 max-lg:hidden">
        <summary className="btn btn-secondary btn-sm pl-0 pr-2 shadow-md dropdown-toggle gap-0 [--btn-min-height:2.5rem] h-10 min-h-10">
          <BlockieAvatar address={checkSumAddress} size={30} ensImage={ensAvatar} />
          <span className="ml-2 mr-1">{isENS(displayName) ? displayName : shortAddress}</span>
          <ChevronDownIcon className="h-6 w-4 ml-2 sm:ml-0" />
        </summary>
        <ul className="dropdown-content menu z-2 p-2 mt-2 shadow-center shadow-accent bg-base-200 rounded-box gap-1">
          <NetworkOptions hidden={!selectingNetwork} />
          <li className={selectingNetwork ? "hidden" : ""}>
            <div
              className="h-8 btn-sm rounded-xl! flex gap-3 py-3 cursor-pointer"
              onClick={() => copyAddressToClipboard(checkSumAddress)}
            >
              {isAddressCopiedToClipboard ? (
                <>
                  <CheckCircleIcon className="text-xl font-normal h-6 w-4 ml-2 sm:ml-0" aria-hidden="true" />
                  <span className="whitespace-nowrap">Copied!</span>
                </>
              ) : (
                <>
                  <DocumentDuplicateIcon className="text-xl font-normal h-6 w-4 ml-2 sm:ml-0" aria-hidden="true" />
                  <span className="whitespace-nowrap">Copy address</span>
                </>
              )}
            </div>
          </li>
          <li className={selectingNetwork ? "hidden" : ""}>
            <label htmlFor="qrcode-modal" className="h-8 btn-sm rounded-xl! flex gap-3 py-3">
              <QrCodeIcon className="h-6 w-4 ml-2 sm:ml-0" />
              <span className="whitespace-nowrap">View QR Code</span>
            </label>
          </li>
          <li className={selectingNetwork ? "hidden" : ""}>
            <button className="h-8 btn-sm rounded-xl! flex gap-3 py-3" type="button">
              <ArrowTopRightOnSquareIcon className="h-6 w-4 ml-2 sm:ml-0" />
              <a
                target="_blank"
                href={blockExplorerAddressLink}
                rel="noopener noreferrer"
                className="whitespace-nowrap"
              >
                View on Block Explorer
              </a>
            </button>
          </li>
          {allowedNetworks.length > 1 ? (
            <li className={selectingNetwork ? "hidden" : ""}>
              <button
                className="h-8 btn-sm rounded-xl! flex gap-3 py-3"
                type="button"
                onClick={() => {
                  setSelectingNetwork(true);
                }}
              >
                <ArrowsRightLeftIcon className="h-6 w-4 ml-2 sm:ml-0" /> <span>Switch Network</span>
              </button>
            </li>
          ) : null}
          <li className={selectingNetwork ? "hidden" : ""}>
            <div className="h-8 btn-sm rounded-xl! flex gap-3 py-3 cursor-pointer">
              <Cog6ToothIcon className="h-6 w-4 ml-2 sm:ml-0" />
              <Link href="/settings" className="whitespace-nowrap font-normal normal-case">
                Settings
              </Link>
            </div>
          </li>
          <li className={selectingNetwork ? "hidden" : ""}>
            <button
              className="menu-item text-error h-8 btn-sm rounded-xl! flex gap-3 py-3"
              type="button"
              onClick={() => disconnect()}
            >
              <ArrowLeftOnRectangleIcon className="h-6 w-4 ml-2 sm:ml-0" /> <span>Disconnect</span>
            </button>
          </li>
        </ul>
      </details>

      <BottomSheet open={sheet === "actions"} onClose={closeSheet} ariaLabel="Wallet">
        <div className="flex flex-col items-center gap-2 pb-5 pt-1 text-center">
          <BlockieAvatar address={checkSumAddress} size={56} ensImage={ensAvatar} />
          {isENS(displayName) && <p className="text-[17px] font-semibold">{displayName}</p>}
          {/* The full address, wrapped rather than truncated, so it can be checked character by character. */}
          <p className="max-w-full font-mono text-[15px] text-base-content/70 [overflow-wrap:anywhere]">
            {checkSumAddress}
          </p>
        </div>
        <ActionSheetGroup>
          <ActionSheetRow
            icon={isAddressCopiedToClipboard ? CheckCircleIcon : DocumentDuplicateIcon}
            onClick={() => copyAddressToClipboard(checkSumAddress)}
          >
            <span aria-live="polite">{isAddressCopiedToClipboard ? "Copied" : "Copy Address"}</span>
          </ActionSheetRow>
          <ActionSheetRow
            icon={QrCodeIcon}
            onClick={() => setSheet("qr")}
            trailing={<ChevronRightIcon className="h-4 w-4 text-base-content/30" aria-hidden="true" />}
          >
            View QR Code
          </ActionSheetRow>
          {blockExplorerAddressLink && (
            <ActionSheetRow
              icon={ArrowTopRightOnSquareIcon}
              href={blockExplorerAddressLink}
              external
              onClick={closeSheet}
              trailing={
                <>
                  <ArrowTopRightOnSquareIcon className="h-4 w-4 text-base-content/40" aria-hidden="true" />
                  <span className="sr-only">(opens in a new tab)</span>
                </>
              }
            >
              View on Block Explorer
            </ActionSheetRow>
          )}
          <ActionSheetRow
            icon={Cog6ToothIcon}
            href="/settings"
            onClick={closeSheet}
            trailing={<ChevronRightIcon className="h-4 w-4 text-base-content/30" aria-hidden="true" />}
          >
            Settings
          </ActionSheetRow>
        </ActionSheetGroup>
        {allowedNetworks.length > 1 && (
          <ActionSheetGroup className="mt-4">
            <NetworkOptions variant="sheet" onSwitch={closeSheet} />
          </ActionSheetGroup>
        )}
        <ActionSheetGroup className="mt-4">
          <ActionSheetRow
            icon={ArrowLeftOnRectangleIcon}
            tone="destructive"
            onClick={() => {
              closeSheet();
              disconnect();
            }}
          >
            Disconnect
          </ActionSheetRow>
        </ActionSheetGroup>
      </BottomSheet>

      <BottomSheet open={sheet === "qr"} onClose={closeSheet} title="Wallet Address" contentClassName="pt-2">
        <AddressQRCode address={checkSumAddress} />
      </BottomSheet>
    </>
  );
};
