"use client";

import { Suspense, useCallback, useEffect, useState } from "react";
import type { NextPage } from "next";
import { useOverlayHold } from "~~/components/overlayHold";
import { GET_STARTED_INTRO, GetStartedIntro } from "~~/components/trade/GetStartedIntro";
import { TradeFlow } from "~~/components/trade/TradeFlow";
import { TradeLoading } from "~~/components/trade/TradeStatus";
import { Scene } from "~~/components/trade/ui/Scene";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { useChainUrlSync } from "~~/hooks/useChainUrl";
import { hasSeenOnboarding } from "~~/utils/onboarding/storage";
import { useQuietTxToasts } from "~~/utils/scaffold-eth/quietTxToasts";
import { parseTradeSearch, readDraft, sessionDraftStorage } from "~~/utils/trade/urlState";

/** Binds ?chain= to the active network. It reads useSearchParams, so it sits in its own Suspense boundary. */
const ChainUrlSync = () => {
  useChainUrlSync();
  return null;
};

/**
 * Whether the intro opens (§5.3): never over a link into the flow (a step, rate or term in the URL), a draft (which
 * also carries any submit lock) or a returning reader. A storage read that throws counts as seen.
 */
const introApplies = () => {
  const url = parseTradeSearch(window.location.search);
  if (url.step !== undefined || url.rate !== undefined || url.term !== undefined) return false;
  if (readDraft(sessionDraftStorage())) return false;
  return !hasSeenOnboarding(GET_STARTED_INTRO);
};

/**
 * /get-started: the guided first rate trade. The Scene (the tokens, the forced dark scheme, the orbs and the grid)
 * wraps the intro, the loading state and the flow, so nothing remounts the atmosphere on Start. The flow reads its own
 * params from window.location, so the shell stays static.
 *
 * The intro is decided once, after mount (`hasSeenOnboarding` reads true on the server): until then the page shows
 * the loading state and never mounts the flow, so the flow cannot record a step view or write a draft before the
 * intro has decided. It sits outside the chain-keyed flow, so a network switch never re-shows it.
 *
 * The flow is keyed on the target network: every answer, kept rate and order in the flow belongs to one chain's
 * markets, so a network switch starts the flow afresh (from the URL and the tab's draft, which also carries any submit
 * lock) instead of pricing the old chain's market ids on the new one. Never while a buy is pending or its success is
 * up: remounting then would drop the transaction's outcome, so the switch waits until the flow lets go.
 */
const GetStartedPage: NextPage = () => {
  const { targetNetwork } = useTargetNetwork();
  const [flowChain, setFlowChain] = useState(targetNetwork.id);
  const [holding, setHolding] = useState(false);
  useEffect(() => {
    if (!holding) setFlowChain(targetNetwork.id);
  }, [holding, targetNetwork.id]);

  // undefined until decided; "intro" or "flow" after. `entered`: how the current screen was reached, for focus.
  const [screen, setScreen] = useState<"intro" | "flow" | undefined>();
  const [entered, setEntered] = useState<"start" | "back" | undefined>();
  // First-visit overlays (the quest announcement) wait while the intro is pending or up. Held by the page from its
  // first render (the decision is pending until the effect below), in a layout effect, so the hold is in place before
  // QuestAnnouncement's passive effects in the same commit read its dismissal and decide to open; a hold the intro took
  // on its own mount would land one commit after the modal had opened over it. Should the modal open first anyway (a
  // page that hydrates in a later commit), the hold puts it away until the flow starts, without dismissing it.
  useOverlayHold(screen !== "flow");
  // Wallet progress toasts stay off this page: the review's chip, wallet track and lock say the same in place.
  useQuietTxToasts();
  useEffect(() => setScreen(introApplies() ? "intro" : "flow"), []);
  const start = useCallback(() => {
    setEntered("start");
    setScreen("flow");
  }, []);
  const backToIntro = useCallback(() => {
    setEntered("back");
    setScreen("intro");
  }, []);

  return (
    <Scene className="flex w-full flex-1 flex-col overflow-x-clip">
      <Suspense fallback={null}>
        <ChainUrlSync />
      </Suspense>
      {screen === undefined ? (
        <div className="ts-layout">
          <div className="ts-layout__body">
            <TradeLoading />
          </div>
        </div>
      ) : screen === "intro" ? (
        <GetStartedIntro onStart={start} focusHeading={entered === "back"} />
      ) : (
        <TradeFlow
          key={flowChain}
          onHoldingChange={setHolding}
          focusOnMount={entered === "start"}
          onIntro={backToIntro}
        />
      )}
    </Scene>
  );
};

export default GetStartedPage;
