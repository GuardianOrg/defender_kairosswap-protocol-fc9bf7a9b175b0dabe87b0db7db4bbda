"use client";

import { useCallback, useEffect, useRef } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useAccount, useSwitchChain } from "wagmi";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { useGlobalState } from "~~/services/store/store";
import { CHAIN_QUERY_KEY, chainQueryValue, marketHref, resolveChainQueryValue } from "~~/utils/scaffold-eth";

// Unique sentinel for lastRawRef's "never ran" state — the param itself can
// legitimately be null (absent), so null can't double as the initial marker.
const UNSEEN = Symbol("chain-param-unseen");

/**
 * Two-way binding between a page's ?chain= query param and the app's active
 * network, so the page's URLs work as cold deep links.
 *
 * URL → network: the param as it read when the page navigated here is the
 * "deep link intent" — captured on mount and re-captured whenever the param
 * changes for any reason other than this hook's own rewrite (App Router keeps
 * the page component mounted across /market/A → /market/B and back/forward
 * navigations, so a mount-only capture would ignore those). While disconnected
 * it switches the browse network directly; once a wallet is connected on a
 * different chain it requests a wallet switch instead (same policy as
 * MarketNetworkFilter), at most once per capture — a rejected prompt means the
 * wallet's chain wins from then on. An absent or unrecognized value is never
 * applied.
 *
 * network → URL: outside of a pending deep-link application, any change of the
 * active network (wallet switch, browse switch, enabled-default correction) is
 * rewritten into the param via router.replace, other params preserved, so the
 * address bar always holds a complete shareable link.
 *
 * `defaultChain` (a ?chain= token, e.g. "ethereum") is applied as the deep link
 * when the param is absent — for pages that only make sense on one chain. An
 * explicit ?chain= always wins.
 */
export function useChainUrlSync({ defaultChain }: { defaultChain?: string } = {}) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { targetNetwork } = useTargetNetwork();
  const setTargetNetwork = useGlobalState(s => s.setTargetNetwork);
  const { isConnected } = useAccount();
  const { switchChain } = useSwitchChain();

  const deepLinkRef = useRef<ReturnType<typeof resolveChainQueryValue>>(undefined);
  // Deep link resolved (reached and released, superseded by the user, or unusable).
  const satisfiedRef = useRef(false);
  const browseAppliedRef = useRef(false);
  const walletPromptedRef = useRef(false);
  // Distinguish this hook's own URL rewrites (echoed back through searchParams)
  // from external navigations: values we wrote and haven't seen echo yet. The
  // echoed default chain must not re-arm as a user-supplied deep link — it
  // would fight a wallet that autoconnects on another chain.
  const pendingWritesRef = useRef<string[]>([]);
  // Sentinel object marks "never ran" so the first run arms even when raw is null.
  const lastRawRef = useRef<string | null | typeof UNSEEN>(UNSEEN);

  useEffect(() => {
    const raw = searchParams.get(CHAIN_QUERY_KEY);

    // Consume the echo of our own replace (consecutive replaces can coalesce,
    // so drop any older pending values along with the matched one).
    const echoIdx = raw === null ? -1 : pendingWritesRef.current.indexOf(raw);
    if (echoIdx !== -1) pendingWritesRef.current.splice(0, echoIdx + 1);

    // Mount, or the param changed underneath us via a real navigation
    // (back/forward, a link to another market on a different chain, a pasted
    // URL) — capture it as a fresh deep-link intent.
    if (lastRawRef.current === UNSEEN || (raw !== lastRawRef.current && echoIdx === -1)) {
      deepLinkRef.current = resolveChainQueryValue(raw ?? defaultChain);
      satisfiedRef.current = false;
      browseAppliedRef.current = false;
      walletPromptedRef.current = false;
    }
    lastRawRef.current = raw;
    const deepLink = deepLinkRef.current;

    if (deepLink && !satisfiedRef.current) {
      if (!isConnected) {
        if (!browseAppliedRef.current) {
          browseAppliedRef.current = true;
          if (deepLink.id !== targetNetwork.id) {
            setTargetNetwork(deepLink);
            return;
          }
        } else if (deepLink.id !== targetNetwork.id) {
          // The browse network moved off the deep link after we applied it —
          // that's a manual pick (network dropdown), and the user's pick wins.
          satisfiedRef.current = true;
        }
        // While applied and still matching, stay armed so a wallet that
        // autoconnects on another chain still gets the switch prompt below.
      } else if (deepLink.id === targetNetwork.id) {
        satisfiedRef.current = true;
      } else if (!walletPromptedRef.current && switchChain) {
        walletPromptedRef.current = true;
        switchChain({ chainId: deepLink.id });
        // Keep the URL on the deep link while the wallet prompt is pending.
        return;
      } else {
        // Prompted once and the wallet stayed elsewhere — the user's pick wins.
        satisfiedRef.current = true;
      }
    }

    const value = chainQueryValue(targetNetwork);
    if (raw !== value) {
      const params = new URLSearchParams(searchParams.toString());
      params.set(CHAIN_QUERY_KEY, value);
      pendingWritesRef.current.push(value);
      router.replace(`?${params.toString()}`, { scroll: false });
    }
  }, [searchParams, targetNetwork, isConnected, switchChain, setTargetNetwork, router, defaultChain]);
}

/**
 * Builder for chain-qualified market links bound to the active network:
 * marketUrl(marketId) / marketUrl(marketId, "earn"). Row components use this
 * instead of a bare `/market/${id}` template so shared links survive a cold
 * load on deployments whose default chain differs.
 */
export function useMarketHref() {
  const { targetNetwork } = useTargetNetwork();
  return useCallback((marketId: string, view?: "earn") => marketHref(marketId, targetNetwork, view), [targetNetwork]);
}
