"use client";

import { ComponentProps, ReactNode } from "react";
import { ConnectButton } from "@rainbow-me/rainbowkit";
import { useConnectGate } from "~~/hooks/useConnectGate";
import { track } from "~~/utils/analytics";
import { toCompactBlockedLabel } from "~~/utils/geoRestrictions";

type CustomRenderProps = Parameters<NonNullable<ComponentProps<typeof ConnectButton.Custom>["children"]>>[0];

/** The render-prop args, narrowed to a connected wallet (account/chain are guaranteed present). */
type ConnectedArgs = {
  account: NonNullable<CustomRenderProps["account"]>;
  chain: NonNullable<CustomRenderProps["chain"]>;
};

// The compact capsule (see `compact`). Its min-width is the width of "Connect", so the loading
// placeholder and the spinner occupy the button's final footprint; the ::after extends the hit area
// to 44px without making the capsule taller.
const compactClass =
  "relative inline-flex h-9 min-w-[5.75rem] shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-full px-4 font-sans text-[15px] font-semibold tracking-[-0.01em] after:absolute after:inset-x-0 after:-inset-y-1 after:content-[''] lg:hidden";

type ConnectGateProps = {
  /** Extra classes applied to the connect / blocked buttons (e.g. "w-full"). */
  className?: string;
  /** Label for the connect button. */
  connectLabel?: string;
  /**
   * When true (default), a blocked region also replaces the CONNECTED `children` with the disabled
   * blocked button — correct when `children` is a trading action that must be geofenced even mid-
   * session (and during the geo-loading window, where `blockedLabel` is set but the state-level
   * enforcement hasn't resolved yet). Set false when `children` is non-actionable account UI (e.g.
   * the header's address dropdown), so it isn't hidden behind a "Checking location…" flash on load.
   */
  gateConnectedState?: boolean;
  /**
   * Header variant: below lg the connect / blocked / loading states render as one compact 36px
   * capsule ("Connect", or the short blocked label such as "🇺🇸 Unavailable") whose width is reserved
   * from first paint, so the nav bar doesn't shift as the gates resolve. `className` then styles the
   * lg+ button only. Blocked buttons keep the full text in their aria-label and title.
   */
  compact?: boolean;
  /** The connected-state UI (action buttons, address dropdown, …). Rendered ONLY once connected. */
  children: (args: ConnectedArgs) => ReactNode;
};

/**
 * The single funnel for connecting a wallet. It enforces, in order:
 *   1. the fail-closed geofence (`blockedLabel`) — a disabled button while blocked, and
 *   2. the post-connect clearance gate (`screeningStatus`) — once connected, gated `children`
 *      stay disabled until the address clears compliance screening AND completes its signed
 *      Terms attestation (both can only run post-connect).
 *
 * The wallet's network is not gated here: each write asks the wallet onto its chain when it is sent
 * (useScaffoldWriteContract, useBookWrite, useAllowanceGate), so `children` shows the real action.
 *
 * The Terms modal is asked AFTER the wallet connects, per address (hooks/useTermsGateEnforcement):
 * only then can a returning user be recognised and let straight in.
 *
 * `children` (the connected-state UI) is rendered ONLY once the gates pass and a wallet is
 * connected, so no connect path can skip the checks. The matching STATE-level enforcement
 * (auto-disconnect on a blocked region, an un-accepted ToS, or a non-compliant address) lives in the
 * global hooks mounted in ScaffoldEthAppWithProviders.
 */
export const ConnectGate = ({
  className = "",
  connectLabel = "Connect Wallet",
  gateConnectedState = true,
  compact = false,
  children,
}: ConnectGateProps) => {
  const { blockedLabel, status, screeningStatus } = useConnectGate();

  return (
    <ConnectButton.Custom>
      {({ account, chain, openConnectModal, mounted }) => {
        // Compact: hold the capsule's footprint until RainbowKit mounts, so the header doesn't shift.
        if (!mounted) return compact ? <span aria-hidden="true" className={compactClass} /> : null;

        const connected = !!account && !!chain;

        // Fail closed: block while geolocation is unresolved/unknown, not just confirmed US. For a
        // connected wallet this only applies when `children` is a gated action (gateConnectedState).
        if (blockedLabel && (!connected || gateConnectedState)) {
          // Spinner while the geo lookup is in flight; the real label once it resolves to blocked.
          const loading = status === "loading";
          const spinner = <span className="loading loading-spinner loading-sm" />;
          if (!compact) {
            return (
              <button className={`btn btn-disabled ${className}`} disabled type="button">
                {loading ? spinner : blockedLabel}
              </button>
            );
          }
          const label = loading ? undefined : blockedLabel;
          return (
            <>
              <button
                className={`${compactClass} bg-base-content/[0.07] text-base-content/50`}
                disabled
                type="button"
                aria-label={label ?? "Checking location"}
                title={label}
              >
                {loading ? spinner : toCompactBlockedLabel(blockedLabel)}
              </button>
              <button
                className={`btn btn-disabled max-lg:hidden ${className}`}
                disabled
                type="button"
                aria-label={label}
                title={label}
              >
                {loading ? spinner : blockedLabel}
              </button>
            </>
          );
        }

        if (!account || !chain) {
          const onConnect = () => {
            // The wallet funnel's first step (components/analytics/useWalletFunnel.ts sends the rest).
            track("Wallet Connect Clicked", { entry: compact ? "header" : "inline" });
            openConnectModal?.();
          };
          const button = (
            <button
              className={`btn btn-primary ${compact ? "max-lg:hidden" : ""} ${className}`}
              type="button"
              onClick={onConnect}
            >
              {connectLabel}
            </button>
          );
          if (!compact) return button;
          return (
            <>
              <button
                className={`${compactClass} bg-primary text-primary-content transition-opacity duration-150 hover:brightness-105 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary active:opacity-70 motion-reduce:transition-none`}
                type="button"
                aria-label={connectLabel}
                onClick={onConnect}
              >
                Connect
              </button>
              {button}
            </>
          );
        }

        // Connected and geo-allowed: hold gated actions until the address clears screening and
        // completes its signed attestation. The global effects disconnect a non-compliant wallet /
        // a signature rejection; this closes the post-connect window before those land — and keeps
        // controls locked if the signature prompt is simply ignored. Only gates actionable
        // children (gateConnectedState).
        if (gateConnectedState && screeningStatus !== "clear") {
          return (
            <button className={`btn btn-disabled ${className}`} disabled type="button">
              <span className="loading loading-spinner loading-sm" />
            </button>
          );
        }

        return <>{children({ account, chain })}</>;
      }}
    </ConnectButton.Custom>
  );
};

export default ConnectGate;
