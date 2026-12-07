"use client";

import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import { RainbowKitProvider, darkTheme, lightTheme } from "@rainbow-me/rainbowkit";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AppProgressBar as ProgressBar } from "next-nprogress-bar";
import { useTheme } from "next-themes";
import { Toaster } from "react-hot-toast";
import { WagmiProvider, useAccount, useChainId, useSwitchChain } from "wagmi";
import { Footer } from "~~/components/Footer";
import { Header } from "~~/components/Header";
import { MobileTabBar } from "~~/components/MobileTabBar";
import PageDecorations from "~~/components/PageDecorations";
import QuestAnnouncement, { PlaybookAnnouncement } from "~~/components/QuestAnnouncement";
import ShareWithFriendsBanner from "~~/components/ShareWithFriendsBanner";
import TermsAcceptanceModal from "~~/components/TermsAcceptanceModal";
import { Analytics } from "~~/components/analytics/Analytics";
import { FxLayer } from "~~/components/fx/FxLayer";
import { BlockieAvatar } from "~~/components/scaffold-eth";
import { GetStartedPrompt } from "~~/components/trade/GetStartedPrompt";
import { useGeolocation } from "~~/contexts/GeolocationContext";
import { useInitializeNativeCurrencyPrice } from "~~/hooks/scaffold-eth";
import { useGeoGateEnforcement } from "~~/hooks/useGeoGateEnforcement";
import { useReferralAttach } from "~~/hooks/useReferralAttach";
import { useSafeAutoConnect } from "~~/hooks/useSafeAutoConnect";
import { useTermsAcceptanceSync } from "~~/hooks/useTermsAcceptanceSync";
import { useTermsGateEnforcement } from "~~/hooks/useTermsGateEnforcement";
import { useWalletScreening } from "~~/hooks/useWalletScreening";
import { useGlobalState } from "~~/services/store/store";
import { wagmiConfig } from "~~/services/web3/wagmiConfig";
import { currentThemeName, palettes } from "~~/styles/theme";
import { isOrderBookPath } from "~~/utils/orderBookFlag";
import { orderBookChainIds } from "~~/utils/orderBooks";
import { isSafeConnector } from "~~/utils/safeWallet";
import { getTargetNetworks, hasExplicitChainAllowlist, isDevFlagSet } from "~~/utils/scaffold-eth";

// US-flag colors, intentional (not theme drift): the geofence banner reads as
// an official notice regardless of the active theme.
const USA_BANNER_BG = "#fafafa";
const USA_BANNER_INK = "#0A3161"; // Old Glory Blue

const USABanner = () => {
  const { location, bypassGeoGate } = useGeolocation();

  return !bypassGeoGate && location === "US" ? (
    // Below lg the banner scrolls away with the page: pinned, it covered the sticky filter bar and
    // cost a permanent row of a phone screen. lg+ keeps it pinned under the header.
    <div className="lg:sticky lg:top-0 z-[15]" style={{ backgroundColor: USA_BANNER_BG }}>
      <div className="container mx-auto px-4 py-2">
        <div className="text-sm flex items-center justify-center gap-2" style={{ color: USA_BANNER_INK }}>
          🇺🇸 Swap Markets Currently Unavailable in the USA 🇺🇸
        </div>
      </div>
    </div>
  ) : null;
};

const ScaffoldEthApp = ({ children }: { children: React.ReactNode }) => {
  useInitializeNativeCurrencyPrice();
  useSafeAutoConnect();
  useWalletScreening();
  useGeoGateEnforcement();
  useTermsGateEnforcement();
  useTermsAcceptanceSync();
  useReferralAttach();

  return (
    <>
      {/* First: its effects (Page Viewed, the page context) then run before the page's own in each commit,
          and the consent banner comes first in tab order. It stays under modals and toasts by z-index. */}
      <Analytics />
      <div className={`flex flex-col min-h-screen `}>
        <Header />
        <PageDecorations />
        <USABanner />
        <ShareWithFriendsBanner />
        <QuestAnnouncement />
        <PlaybookAnnouncement />
        <main className="relative flex flex-col flex-1">{children}</main>
        <Footer />
        <MobileTabBar />
      </div>
      {/* Offsets keep toasts clear of the status bar / notch and of the mobile tab bar. */}
      <Toaster
        containerStyle={{
          top: "max(16px, env(safe-area-inset-top))",
          bottom: "calc(16px + var(--app-bottom-inset))",
        }}
      />
      <FxLayer />
      <TermsAcceptanceModal />
      <GetStartedPrompt />
    </>
  );
};

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      refetchOnWindowFocus: false,
      // react-query's default (3 retries, 1s/2s/4s, no jitter) stacks on top of viem's
      // proxy→fallback hop, so one failing read cost up to 8 network requests, and every
      // tab that hit the same incident retried in lockstep. Two retries with jitter
      // spreads the recovery load; hooks with tighter needs (swapMarkets, fixRate)
      // still override per query.
      retry: 2,
      retryDelay: attempt => Math.min(1_000 * 2 ** attempt, 30_000) * (0.5 + Math.random()),
    },
  },
});

export const ScaffoldEthAppWithProviders = ({ children }: { children: React.ReactNode }) => {
  const { resolvedTheme } = useTheme();
  const isDarkMode = resolvedTheme === "dark";
  const [mounted, setMounted] = useState(false);
  // Chain RainbowKit proposes when a wallet connects: the network the visitor is browsing
  // (seeded from the first ENABLED network — mainnet on prod — and moved by the wallet while
  // it sits on an enabled chain (useTargetNetwork), the network dropdown, or a ?chain= deep
  // link, all restricted to enabled networks). Read from the store because wagmi hooks are
  // unavailable at this level of the tree.
  const targetNetwork = useGlobalState(s => s.targetNetwork);

  useEffect(() => {
    setMounted(true);
  }, []);

  // Keeps wagmi's chain on one this environment exposes.
  //
  // No wallet: wagmi's default chain — what a bare usePublicClient() / useChainId() /
  // useReadContract without `chainId` resolves to — starts at chains[0] (the first enabled
  // network, see services/web3/wagmiConfig.tsx) but is then overwritten by whatever chainId
  // localStorage (`wagmi.store`) persisted from an earlier session, e.g. Base for a visitor
  // who last connected there. Pin it to the browse network instead; without a connection
  // switchChain only updates wagmi's store (no wallet prompt). Re-runs on every wagmi
  // chainId change, so it also wins over the persisted value, which rehydrates after this
  // effect's first pass.
  //
  // Wallet connected: uses the same enabled-network list that gates the network switcher
  // and the browse default (utils/scaffold-eth/networks.ts:getTargetNetworks — env
  // allowlist, mainnet-only fallback on prod), so there is exactly one parser of
  // NEXT_PUBLIC_ENABLED_CHAINS. If the user is on a chain outside that list, hop them to
  // the first enabled one. Only when NO allowlist is configured does localhost /
  // `localStorage.isDev === "true"` bypass the hop, so dev work on an unconfigured
  // environment isn't disrupted even for a wallet on a chain scaffold.config doesn't
  // declare at all. Once NEXT_PUBLIC_ENABLED_CHAINS names the chains, it is authoritative
  // everywhere — a local build set to one chain behaves exactly like that deployment.
  const AutoSwitchToAllowedChain = () => {
    const chainId = useChainId();
    // The order book lives on its own chain (Base) whatever the allowlist says: a wallet switched there
    // for it stays there while on the page, and is moved back once it leaves.
    const pathname = usePathname();
    const onOrderBook = isOrderBookPath(pathname);
    const { status, connector } = useAccount();
    const { switchChain } = useSwitchChain();
    const browseNetwork = useGlobalState(s => s.targetNetwork);
    const targetNetworkId = browseNetwork.id;
    const setTargetNetwork = useGlobalState(s => s.setTargetNetwork);
    const orderBookReturn = useGlobalState(s => s.orderBookReturnNetwork);
    const setOrderBookReturn = useGlobalState(s => s.setOrderBookReturnNetwork);
    const orderBookDetour = useGlobalState(s => s.orderBookDetourChainId);
    const setOrderBookDetour = useGlobalState(s => s.setOrderBookDetourChainId);
    // A Krystals claim runs on Base, which a mainnet-only deployment doesn't enable: leave the wallet
    // there until the claim settles, then this effect re-runs and brings it back.
    const crossChainClaimChainId = useGlobalState(s => s.crossChainClaimChainId);
    // A Safe exists on one chain and its connector cannot switch, so there is nothing to
    // prompt: a Safe on a chain this deployment does not enable simply sees the header's
    // "Wrong network" state (useTargetNetwork never follows a disallowed chain).
    const isSafe = isSafeConnector(connector);
    // A wallet's network is shared by every tab of the site, so a background tab hopping it back to an enabled
    // chain would undo the switch a write in the focused tab just made (an order book trade on Base), and that
    // write would go out on the wrong chain. Only the focused tab moves the wallet; the others catch up on focus.
    const [focused, setFocused] = useState(() => typeof document === "undefined" || document.hasFocus());
    useEffect(() => {
      const onFocus = () => setFocused(true);
      const onBlur = () => setFocused(false);
      window.addEventListener("focus", onFocus);
      window.addEventListener("blur", onBlur);
      setFocused(document.hasFocus());
      return () => {
        window.removeEventListener("focus", onFocus);
        window.removeEventListener("blur", onBlur);
      };
    }, []);

    useEffect(() => {
      if (!chainId || !switchChain) return;

      // Each page shows its own network whatever the wallet is on, and the wallet switches only when the visitor
      // acts (every write switches it first). The order book trades on Base: remember the network browsed before
      // opening an order book page, and on leaving with the wallet still on the order book's chain, show that
      // network again without asking the wallet to switch. useTargetNetwork doesn't follow the wallet while it
      // stays there (orderBookDetourChainId). A visitor who was on Base already stays there.
      if (onOrderBook) {
        if (orderBookReturn === null) setOrderBookReturn(browseNetwork);
        if (orderBookDetour !== null) setOrderBookDetour(null);
      } else if (orderBookReturn !== null) {
        setOrderBookReturn(null);
        if (chainId !== orderBookReturn.id && orderBookChainIds().includes(chainId)) {
          setOrderBookDetour(chainId);
          setTargetNetwork(orderBookReturn);
          return;
        }
      }
      // Nor does a mainnet-only build hop the wallet off it at once: it switches when the visitor acts.
      if (orderBookDetour !== null && chainId === orderBookDetour) return;

      // Act only on settled states. While wagmi is `reconnecting` a persisted connection,
      // `isConnected` already reads true but its connector is not live yet, so a switchChain
      // against it throws (swallowed) — and once it settles neither chainId nor isConnected
      // changes. Keying on `status` re-runs the effect for the reconnecting → connected
      // transition, so a wallet that auto-reconnects on a disallowed chain still gets the prompt.
      if (status === "disconnected") {
        if (chainId !== targetNetworkId) switchChain({ chainId: targetNetworkId });
        return;
      }
      if (status !== "connected" || isSafe) return;

      if (!hasExplicitChainAllowlist()) {
        const isLocalhost = window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1";
        if (isLocalhost || isDevFlagSet()) return;
      }

      if (crossChainClaimChainId !== null && chainId === crossChainClaimChainId) return;
      const allowedIds = getTargetNetworks().map(n => n.id);
      if (allowedIds.length === 0) return;
      if (allowedIds.some(id => id === chainId)) return;
      if (onOrderBook && orderBookChainIds().includes(chainId)) return;
      if (!focused) return;

      try {
        switchChain({ chainId: allowedIds[0] });
      } catch {
        // ignore — user can switch manually
      }
    }, [
      status,
      isSafe,
      chainId,
      switchChain,
      targetNetworkId,
      crossChainClaimChainId,
      onOrderBook,
      orderBookReturn,
      browseNetwork,
      setOrderBookReturn,
      setTargetNetwork,
      orderBookDetour,
      setOrderBookDetour,
      focused,
    ]);

    return null;
  };

  return (
    <WagmiProvider config={wagmiConfig}>
      <QueryClientProvider client={queryClient}>
        <ProgressBar height="3px" color={palettes[currentThemeName].primaryDark} />
        <RainbowKitProvider
          initialChain={targetNetwork.id}
          avatar={BlockieAvatar}
          theme={mounted ? (isDarkMode ? darkTheme() : lightTheme()) : lightTheme()}
        >
          <AutoSwitchToAllowedChain />
          <ScaffoldEthApp>{children}</ScaffoldEthApp>
        </RainbowKitProvider>
      </QueryClientProvider>
    </WagmiProvider>
  );
};
