"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import Image from "next/image";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useAccountModal, useChainModal, useConnectModal } from "@rainbow-me/rainbowkit";
import { useIsMutating, useQueryClient } from "@tanstack/react-query";
import { type UseAccountEffectParameters, useAccount, useAccountEffect, useConnections } from "wagmi";
import { useOpenModalCount } from "~~/components/Modal";
import { useOverlayHeld, useOverlayHold } from "~~/components/overlayHold";
import { BottomSheet, useOpenSheetCount } from "~~/components/ui/BottomSheet";
import { useConnectGate } from "~~/hooks/useConnectGate";
import { useSwapHistoryCount } from "~~/hooks/useIndexer";
import { useOpenBetCount } from "~~/hooks/useOpenBetCount";
import { useTermsGateStore } from "~~/services/store/termsGateStore";
import { track, walletName } from "~~/utils/analytics";
import { hasSeenOnboarding } from "~~/utils/onboarding/storage";
import { isSafeConnector } from "~~/utils/safeWallet";
import {
  type PromptInput,
  RECHECK_MS,
  SETTLE_MS,
  markPrompted,
  promptVerdict,
  promptedFor,
  shownThisSession,
} from "~~/utils/trade/getStartedPrompt";
import { GET_STARTED_INTRO, isGetStartedPath, readDraft, sessionDraftStorage } from "~~/utils/trade/urlState";

type OnConnect = NonNullable<UseAccountEffectParameters["onConnect"]>;

/** One fresh, user-started connection, waiting for its first Wallet Ready (`readyAt`). */
type Latch = { address: string; readyAt?: number };

/** Overlays no store reports: the OnboardingTour and DaisyUI modals (LockRateModal, AddressQRCodeModal). */
const domBusy = () => !!document.querySelector('[aria-modal="true"], .modal.modal-open, .modal-toggle:checked');

/** This wallet or this tab was already prompted, the intro was seen, or a guided trade is under way in this tab. */
const seenFor = (address: string) =>
  promptedFor(address) ||
  shownThisSession() ||
  hasSeenOnboarding(GET_STARTED_INTRO) ||
  readDraft(sessionDraftStorage()) !== undefined;

/**
 * The post-connect prompt (tasks/plan-get-started.md §9.6): after the first Wallet Ready of a fresh, user-started
 * connection it offers the guided first trade once, in the house BottomSheet. Mounted once, globally, beside the
 * Terms gate. The rules are in utils/trade/getStartedPrompt (`promptVerdict`); this wires them to
 * wagmi, the indexer and every overlay it must not stack on.
 *
 * It never imports the flow (the intro, the glass, TradeFlow): it ships in the global bundle.
 */
export const GetStartedPrompt = () => {
  const queryClient = useQueryClient();
  const pathname = usePathname();
  const { address, connector } = useAccount();
  const connections = useConnections();
  const { screeningStatus } = useConnectGate();
  const { connectModalOpen } = useConnectModal();
  const { accountModalOpen } = useAccountModal();
  const { chainModalOpen } = useChainModal();
  const modalCount = useOpenModalCount();
  const sheetCount = useOpenSheetCount();
  const held = useOverlayHeld();
  const termsOpen = useTermsGateStore(s => s.isOpen);
  // A wallet signature, transaction or chain switch in flight. Not ["connect"]: an abandoned WalletConnect QR can
  // leave its connect pending until the pairing expires, and the fresh connect has settled by Ready.
  const mutating = useIsMutating({ predicate: m => m.options.mutationKey?.[0] !== "connect" });
  const openBets = useOpenBetCount().count;
  const bodyId = useId();

  const [latch, setLatch] = useState<Latch | null>(null);
  const [open, setOpen] = useState(false);
  // The wallet the open prompt was shown to (lowercased): it closes if the account changes.
  const shownFor = useRef<string | null>(null);
  const settle = useRef<ReturnType<typeof setTimeout> | null>(null);

  // User-started only: wagmi's connect action sets "connected" while its ["connect"] mutation is still pending (every
  // connect in the app goes through RainbowKit's modal, which calls useConnect); reconnect() runs no mutation, so a
  // page-load restore, or a load-time auto-connect that is not one (isReconnected false), never latches.
  const onConnect = useCallback<OnConnect>(
    ({ isReconnected, connector, address }) => {
      const userStarted = !isReconnected && queryClient.isMutating({ mutationKey: ["connect"] }) > 0;
      if (!userStarted || isSafeConnector(connector) || isGetStartedPath(window.location.pathname)) return;
      setLatch({ address });
    },
    [queryClient],
  );
  const onDisconnect = useCallback(() => {
    setLatch(null);
    setOpen(false);
  }, []);
  // Stable callbacks: it subscribes once, before wagmi's reconnect runs.
  useAccountEffect({ onConnect, onDisconnect });

  // An account switch inside the wallet fires no onConnect. While latched, the latch follows the wallet actually
  // connected and its Ready starts over, so `seen`, its history and the 3 s limits apply to that wallet.
  const latchedAddress = latch?.address;
  useEffect(() => {
    if (latchedAddress && address && address.toLowerCase() !== latchedAddress.toLowerCase()) setLatch({ address });
  }, [address, latchedAddress]);

  // Ready = screened and the Terms attestation signed: the moment useWalletFunnel sends Wallet Ready.
  const ready =
    !!latchedAddress && screeningStatus === "clear" && address?.toLowerCase() === latchedAddress.toLowerCase();
  useEffect(() => {
    if (ready) setLatch(l => (l && l.readyAt === undefined ? { ...l, readyAt: Date.now() } : l));
  }, [ready]);

  const seen = ready && !!latchedAddress && seenFor(latchedAddress);
  // Asked only once a latched wallet is Ready and not already seen: a wallet that skips never costs a query.
  const historyQuery = useSwapHistoryCount(latchedAddress, ready && !seen);
  const history: PromptInput["history"] = historyQuery.isError ? "error" : (historyQuery.data ?? "loading");
  const safe = isSafeConnector(connector) || connections.some(c => isSafeConnector(c.connector));
  // Read only while the prompt is closed: its own sheet and hold raise these.
  const busy =
    modalCount > 0 ||
    sheetCount > 0 ||
    held ||
    connectModalOpen ||
    accountModalOpen ||
    chainModalOpen ||
    termsOpen ||
    mutating > 0;

  // The latest inputs, for the settle timer and the tick.
  const live = useRef({ latch, open, ready, seen, safe, openBets, history, busy, wallet: walletName(connector?.name) });
  live.current = { latch, open, ready, seen, safe, openBets, history, busy, wallet: walletName(connector?.name) };

  /**
   * One check. "change" is a reactive input changing; "tick" the 1 s re-check; "settled" the settle timer. The timer
   * and the tick fold in domBusy(). A "show" from a change or a tick starts the 700 ms settle timer, and only the timer
   * opens the prompt. Any skip drops the latch without writing the per-wallet key.
   */
  const run = (stage: "change" | "tick" | "settled") => {
    const s = live.current;
    if (!s.latch || s.open) return;
    const { address: wallet, readyAt } = s.latch;
    const verdict = promptVerdict({
      path: window.location.pathname,
      safe: s.safe,
      ready: s.ready,
      seen: s.ready && seenFor(wallet),
      openBets: s.openBets,
      history: s.history,
      sinceReadyMs: readyAt === undefined ? 0 : Date.now() - readyAt,
      busy: s.busy || (stage !== "change" && domBusy()),
    });
    if (verdict === "wait") {
      // Something is (still) in the way: wait for the next change or tick, and settle again after it.
      if (stage === "change" && settle.current) {
        clearTimeout(settle.current);
        settle.current = null;
      }
      return;
    }
    if (verdict === "show" && stage !== "settled") {
      settle.current ??= setTimeout(() => {
        settle.current = null;
        runRef.current("settled");
      }, SETTLE_MS);
      return;
    }
    if (settle.current) clearTimeout(settle.current);
    settle.current = null;
    live.current = { ...s, latch: null, open: verdict === "show" };
    setLatch(null);
    if (verdict === "show") {
      shownFor.current = wallet.toLowerCase();
      setOpen(true);
      markPrompted(wallet);
      track("Get Started Prompt Shown", { wallet: s.wallet });
    } else if (verdict === "skip:has_positions" || verdict === "skip:crowded") {
      track("Get Started Prompt Skipped", { reason: verdict.slice("skip:".length) });
    }
  };
  const runRef = useRef(run);
  runRef.current = run;

  useEffect(() => {
    runRef.current("change");
  }, [latch, open, pathname, ready, seen, safe, openBets, history, busy]);

  // The re-check tick: while latched, Ready and not open. It moves the 3 s limits on and reads the DOM.
  const readyAt = latch?.readyAt;
  useEffect(() => {
    if (readyAt === undefined || open) return;
    const id = setInterval(() => runRef.current("tick"), RECHECK_MS);
    return () => clearInterval(id);
  }, [readyAt, open]);

  useEffect(
    () => () => {
      if (settle.current) clearTimeout(settle.current);
    },
    [],
  );

  // Close silently (the key is already written): the account changed, the route became the flow (including after
  // "Show me how"), or something opened over it on its own (a Modal stacks above the sheet, and one Escape would
  // close both; a RainbowKit modal).
  useEffect(() => {
    if (!open) return;
    if (
      !address ||
      address.toLowerCase() !== shownFor.current ||
      isGetStartedPath(pathname) ||
      modalCount > 0 ||
      connectModalOpen ||
      accountModalOpen ||
      chainModalOpen
    )
      setOpen(false);
  }, [open, address, pathname, modalCount, connectModalOpen, accountModalOpen, chainModalOpen]);

  // While open, first-visit overlays (the quest modal) wait.
  useOverlayHold(open);

  const dismiss = (via: "not_now" | "close") => {
    if (!open) return;
    track("Get Started Prompt Dismissed", { via });
    setOpen(false);
  };

  return (
    <BottomSheet
      open={open}
      onClose={() => dismiss("close")}
      title="New to rate trading?"
      ariaDescribedBy={bodyId}
      desktopMaxWidth="lg:max-w-md"
      footer={
        <div className="flex flex-col-reverse gap-2 lg:flex-row lg:justify-end">
          <button
            type="button"
            className="btn btn-ghost max-lg:h-[50px] max-lg:w-full max-lg:text-[17px]"
            onClick={() => dismiss("not_now")}
          >
            Not now
          </button>
          <Link
            href="/get-started?src=connect_prompt"
            prefetch={false}
            className="btn btn-primary max-lg:h-[50px] max-lg:w-full max-lg:text-[17px]"
            onClick={() => track("Get Started Prompt Accepted")}
          >
            Show me how
          </Link>
        </div>
      }
    >
      <div className="flex items-start gap-3">
        <Image src="/logo.svg" alt="" width={28} height={28} className="mt-0.5 shrink-0" />
        <div className="space-y-2">
          <p id={bodyId} className="text-base-content/80">
            Our guided first trade takes about 3 minutes and shows the most you can lose before you confirm anything in
            your wallet.
          </p>
          <p className="text-sm text-base-content/60">
            <span className="max-lg:hidden">
              <b>Get Started</b> is always in the menu.
            </span>
            <span className="lg:hidden">
              <b>Get Started</b> is always under <b>More</b>.
            </span>
          </p>
        </div>
      </div>
    </BottomSheet>
  );
};

export default GetStartedPrompt;
