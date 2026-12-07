"use client";

// @refresh reset
// import { Balance } from "../Balance";
import { usePathname } from "next/navigation";
import { AddressInfoDropdown } from "./AddressInfoDropdown";
import { AddressQRCodeModal } from "./AddressQRCodeModal";
import { WrongNetworkDropdown } from "./WrongNetworkDropdown";
import { Address } from "viem";
import { ConnectGate } from "~~/components/ConnectGate";
// import { useNetworkColor } from "~~/hooks/scaffold-eth";
import { useTargetNetwork } from "~~/hooks/scaffold-eth/useTargetNetwork";
import { isOrderBookPath } from "~~/utils/orderBookFlag";
import { orderBookChainIds } from "~~/utils/orderBooks";
import { getBlockExplorerAddressLink } from "~~/utils/scaffold-eth";
import { getAllNetworks } from "~~/utils/scaffold-eth/networks";

/**
 * Custom Wagmi Connect Button (watch balance + custom design).
 *
 * The geofence + Terms-of-Service gates live in <ConnectGate>, which gates the *connect* action.
 * `gateConnectedState={false}` because the connected-state UI here is just the address dropdown —
 * non-actionable account UI that shouldn't be hidden behind the geo gate (or flash "Checking
 * location…" on every load). Geo enforcement on an already-connected wallet is handled globally by
 * useGeoGateEnforcement, and trading actions are gated in their own widgets.
 */
export const RainbowKitCustomConnectButton = () => {
  // const networkColor = useNetworkColor();
  const { targetNetwork } = useTargetNetwork();
  // The order book lives on its own chain (Base) whatever the app's network: a wallet there is right.
  const onOrderBook = isOrderBookPath(usePathname());

  return (
    // Below lg `compact` swaps in a 36px "Connect" capsule sized for the nav bar; className styles
    // the lg+ button.
    <ConnectGate className="[--btn-min-height:2.5rem] h-10 min-h-10 px-4" gateConnectedState={false} compact>
      {({ account, chain }) => {
        const bookChain =
          onOrderBook && orderBookChainIds().includes(chain.id)
            ? getAllNetworks().find(n => n.id === chain.id)
            : undefined;
        if (!bookChain && (chain.unsupported || chain.id !== targetNetwork.id)) {
          return <WrongNetworkDropdown />;
        }

        const blockExplorerAddressLink = getBlockExplorerAddressLink(bookChain ?? targetNetwork, account.address);

        return (
          <>
            {/* <div className="flex flex-col items-center mr-1">
              <Balance address={account.address as Address} className="min-h-0 h-auto" />
              <span className="text-xs" style={{ color: networkColor }}>
                {chain.name}
              </span>
            </div> */}
            <AddressInfoDropdown
              address={account.address as Address}
              displayName={account.displayName}
              ensAvatar={account.ensAvatar}
              blockExplorerAddressLink={blockExplorerAddressLink}
            />
            <AddressQRCodeModal address={account.address as Address} modalId="qrcode-modal" />
          </>
        );
      }}
    </ConnectGate>
  );
};
