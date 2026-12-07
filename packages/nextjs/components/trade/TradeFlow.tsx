"use client";

import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { FlowBar, FlowBarProvider, useFlowBarHost } from "~~/components/trade/FlowBar";
import { PreviewSource } from "~~/components/trade/PreviewSource";
import { type StageMove, StagePresence, stageMotion } from "~~/components/trade/StagePresence";
import { TradeFooter } from "~~/components/trade/TradeFooter";
import { TradeOrder } from "~~/components/trade/TradeOrder";
import { TradeEmpty, TradeLoading, TradeUnreachable } from "~~/components/trade/TradeStatus";
import { GlassCard } from "~~/components/trade/glass/GlassCard";
import { buildGlassModel, glassSizeFor } from "~~/components/trade/glass/glassMath";
import {
  type GlassInput,
  type GlassStep,
  type OrderGlass,
  type PreviewReport,
  sameOrderGlass,
} from "~~/components/trade/glass/types";
import {
  UNKNOWN_RATE_OWNER,
  chainDisplayName,
  endsAboutDate,
  isTightLeverage,
  money,
  termAdjective,
  termLabel,
  typedMoney,
  utcClock,
} from "~~/components/trade/labels";
import { createLiveValue } from "~~/components/trade/liveValue";
import { DirectionStep, type SideVia } from "~~/components/trade/steps/DirectionStep";
import { PeriodStep } from "~~/components/trade/steps/PeriodStep";
import { RateStep } from "~~/components/trade/steps/RateStep";
import type { SubmitLock, SubmitTracker, TradeTerms } from "~~/components/trade/types";
import { QuestionHeader } from "~~/components/trade/ui/QuestionHeader";
import { anyMarketIdOf } from "~~/components/trade/ui/RateCardSource";
import { useSceneLockFlash, useSceneTone } from "~~/components/trade/ui/Scene";
import { StepRail, type StepRailColumn } from "~~/components/trade/ui/StepRail";
import { sideMarketOf } from "~~/components/trade/ui/TermTable";
import { useLatest, useMediaQueryOnClient } from "~~/components/trade/ui/hooks";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { type TradeRateGroup, useTradeCatalogue } from "~~/hooks/trade/useTradeCatalogue";
import { termValue, tokenValue, track } from "~~/utils/analytics";
import { type MarketData, useCurrentReferenceRate } from "~~/utils/swapMarkets";
import { type Side, formatAmount, formatRatePct, thresholdForDisplay } from "~~/utils/trade/payoff";
import { defaultRateGroup, defaultTerm, findRateGroup, findTerm, termDays } from "~~/utils/trade/rateGroups";
import { publishSubmit, settledLock, subscribeSubmit } from "~~/utils/trade/submitBus";
import {
  type StepCompletion,
  TRADE_STEPS,
  type TradeStep,
  type TradeUrlPatch,
  clampStep,
  isGetStartedPath,
  parseTradeSearch,
  patchTradeSearch,
  readDraft,
  restorableFromDraft,
  sessionDraftStorage,
  settleDraftSubmit,
  stepIndex,
  writeDraft,
} from "~~/utils/trade/urlState";

/** Everything the flow remembers (§6 "State"). Side, what-if, amount and the acknowledgement never reach the URL. */
type FlowState = {
  /** `RateGroup.key`, stable across symbol lookups. */
  rateKey: string | undefined;
  termSec: number | undefined;
  side: Side | undefined;
  /**
   * The Amount step's what-if average (signed WAD, §10.3), the user's scenario; null until they move it (the glass
   * shows its default meanwhile, which is never written here). Kept in the draft as `target`.
   */
  targetWad: bigint | null;
  /** Canonical typed amount, "" when empty. */
  amount: string;
  acknowledged: boolean;
  step: TradeStep;
  phase: "step" | "done";
  /** The furthest step reached on this order. */
  reached: number;
  /** Set when the chosen term closed under the user (§5 "Terminated"); shown on step 3 until the next pick. */
  closedNotice: string | null;
  /**
   * The last submit may still open its position (queued in a Safe, or sent and unconfirmed): while it matches the
   * order on screen, the button stays off. Kept here, and in the tab's draft, so leaving steps 4-5 (which unmounts
   * the order), leaving /get-started or reloading cannot forget it; cleared only by the user changing the rate, term,
   * side or amount.
   */
  submitLock: SubmitLock | null;
};

const completionOf = (s: FlowState): StepCompletion => ({
  rate: s.rateKey !== undefined,
  side: s.side !== undefined,
  term: s.termSec !== undefined,
  amount: Number(s.amount) > 0,
});

/** The rail's step names, in TRADE_STEPS order (§10.2). */
const STEP_LABELS = ["Rate", "Side", "Term", "Amount", "Review"];

/**
 * Writes a patch to the address bar: a step change pushes (so Back moves one step), anything else replaces.
 *
 * Called only from the user's own actions on this page (a step move, a rate or term pick, Open another, Back and
 * Forward), never from an async completion (the catalogue landing, a term closing, a receipt arriving). The App
 * Router discards a pending navigation when history is written under it, and while the next route is still loading
 * the address bar still says /get-started, so no path check can tell; a write that only follows a tap here cannot
 * race a tap on a link. A URL left stale by an async change (a closed term, a finished buy) is put right by the next
 * write, and on a reload by `clampStep`.
 */
const writeUrl = (mode: "push" | "replace", patch: TradeUrlPatch) => {
  const { pathname, search, hash } = window.location;
  if (!isGetStartedPath(pathname)) return;
  const next = `${pathname}${patchTradeSearch(search, patch)}${hash}`;
  if (mode === "push") window.history.pushState(null, "", next);
  else window.history.replaceState(null, "", next);
};

/**
 * The submit lock after an edit: kept only when the edited value did not actually change. Tapping the chosen side or
 * landing on the same amount is not a new order, and must not re-offer one that may already be open.
 */
const keepLock = (s: FlowState, unchanged: boolean) => (unchanged ? s.submitLock : null);

/** Each step's question (§1.3): the words up to the accent phrase, then the italic gradient phrase. */
const QUESTIONS: Readonly<Record<Exclude<TradeStep, "ticket">, { title: string; accent: string }>> = {
  rate: { title: "Which rate are you", accent: "watching?" },
  direction: { title: "Pay or", accent: "receive fixed?" },
  period: { title: "Choose how long", accent: "it runs." },
  amount: { title: "Choose your", accent: "amount." },
};

/** The order a TradeOrder is mounted for. */
type OrderSelection = { market: MarketData; marketId: string; terms: TradeTerms };

const termsFor = (group: TradeRateGroup, termSec: number, nowMs: number): TradeTerms => {
  return {
    symbol: group.symbol ?? "tokens",
    rateOwner: group.rateOwner,
    rateVenue: group.rateVenue,
    rateDescription: group.rateDescription,
    termSec,
    termLabel: termLabel(termSec),
    endsAbout: endsAboutDate(termSec, nowMs),
    endsAboutMs: nowMs + termSec * 1000,
    rateFloorWad: group.rateFloorWad,
    tight: isTightLeverage(group.terms.find(t => t.termSec === termSec)?.pair.longRateMarket.leverageMultiplier),
  };
};

/** Controls that take Enter themselves. */
const INTERACTIVE = "button, a, input, textarea, select, summary, [contenteditable='true']";

/** The CTA Enter presses: the bar's in the screen that is not fading out, and only when it is enabled. */
const currentCta = () =>
  Array.from(document.querySelectorAll<HTMLButtonElement>(".trade-scene .ts-flow-bar .ts-cta")).find(
    el => !el.closest('[data-stage="leaving"]') && el.getAttribute("aria-disabled") !== "true",
  );

/** What a step moves focus to when it has marked none (`data-step-focus`): its own control, so the keys work at once. */
const FOCUS_TARGETS = ['[role="radio"][aria-checked="true"]', '[role="radio"]:not(:disabled)', '[role="slider"]'];

/** One shared empty list (never mutated), so an empty catalogue does not hand the effects a new array every render. */
const NO_GROUPS: TradeRateGroup[] = [];

/** The rail reads the order's figures from its glass report; the quoted total it also reports is not shown. */
const IGNORE_QUOTED = () => undefined;

/** A side preview the flow keeps, tagged with the market it priced, so another term's figures are never shown. */
type KeptPreview = { marketId: string; report: PreviewReport };

/** The glass's step for a flow screen (§3.6): review, opening and locked are the ticket's phases. */
const glassStepOf = (step: TradeStep, done: boolean, lockPhase: "sending" | "mined" | undefined): GlassStep => {
  switch (step) {
    case "rate":
      return "rate";
    case "direction":
      return "side";
    case "period":
      return "term";
    case "amount":
      return "amount";
    case "ticket":
      return done || lockPhase === "mined" ? "locked" : lockPhase === "sending" ? "opening" : "review";
  }
};

/** A side's fixed rate as the copy shows it, rounded against the buyer (Up pays it: up; Down receives it: down). */
const fixedRateText = (side: Side, fixedWad: bigint) =>
  formatRatePct(thresholdForDisplay(side, fixedWad), side === 0 ? "ceil" : "floor");

export type TradeFlowProps = {
  /** Hears whether a buy is pending or its success is up: the page must not remount the flow then. */
  onHoldingChange?: (holding: boolean) => void;
  /** The flow was opened by the intro's Start: its first screen takes focus (the Start button has gone). */
  focusOnMount?: boolean;
  /** "← Intro" on step 1, while nothing is held: back to the intro screen. */
  onIntro?: () => void;
};

/**
 * /get-started: the guided first rate trade (tasks/plan-get-started.md, §10). Five screens under a labelled rail, one
 * decision each: the rate, the side, the term, the amount (with its optional what-if) and the review, ending on the
 * success. At 1024px and up the questions sit on the left and one glass card on the right, which never re-mounts and
 * only draws in each step's new marks; below that, each step shows its own card in its slot (§6.2). Both are mounted
 * by a JS media query, never hidden with CSS, so no hidden twin control is ever in the DOM.
 *
 * Owns the answers, the URL (rate, term and step only), the tab's draft and each step's analytics; builds the glass
 * model from the side previews (two PreviewSources), the rate now and the order's report (TradeOrder's `onGlass`);
 * renders steps 1-3 itself and steps 4-5 through one TradeOrder per market, so the order (and a pending buy) survives
 * Amount ↔ Review. The page renders the Scene around it.
 */
export const TradeFlow = ({ onHoldingChange, focusOnMount = false, onIntro }: TradeFlowProps) => {
  const catalogue = useTradeCatalogue();
  const { targetNetwork } = useTargetNetwork();
  // The chain this flow was mounted for (app/get-started/page.tsx keys the flow on it).
  const [flowChain] = useState(() => targetNetwork);
  const reduce = useReducedMotion();
  const [state, setState] = useState<FlowState | null>(null);
  const [src, setSrc] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => setHydrated(true), []);
  // The one action bar under steps 1-4 (FlowBar), outside the step change, so it never moves with the steps.
  const bar = useFlowBarHost();
  // The what-if while it moves (the slider, a row, −/+), read by the glass and the calculator without re-rendering the
  // flow (§10.3: one value feeds both).
  const [targetLive] = useState(() => createLiveValue<bigint | null>(null));
  // Which card mounts: the aside at 1024px and up, a step's own slot below that; neither until the query resolves.
  const wide = useMediaQueryOnClient("(min-width: 1024px)");
  const phone = useMediaQueryOnClient("(max-width: 760px)");
  const flashLock = useSceneLockFlash();

  // Once rates have loaded, a later reload or failure keeps the last ones on screen: unmounting the order mid-flow
  // would drop a pending buy. An empty list is not a failure but an answer (every market closed or left the
  // allowlist), so it replaces them; a pending buy keeps its frozen order (see `order` below). A rate or term that
  // actually closed is handled below.
  const [kept, setKept] = useState<TradeRateGroup[]>([]);
  useEffect(() => {
    if (catalogue.status === "ready") setKept(catalogue.groups);
    else if (catalogue.status === "empty") setKept([]);
  }, [catalogue.status, catalogue.groups]);
  const catalogueAnswered = catalogue.status === "ready" || catalogue.status === "empty";
  const groups = catalogue.status === "ready" ? catalogue.groups : catalogue.status === "empty" ? NO_GROUPS : kept;

  const update = useCallback((patch: Partial<FlowState>) => setState(s => (s ? { ...s, ...patch } : s)), []);

  // ── First resolve: the URL, then the draft, then USDC and 30 days ──────
  useEffect(() => {
    if (state || groups.length === 0) return;
    const url = parseTradeSearch(window.location.search);
    const draft = readDraft(sessionDraftStorage());
    const group = findRateGroup(groups, url.rate) ?? findRateGroup(groups, draft?.rate) ?? defaultRateGroup(groups);
    if (!group) return;
    const term =
      findTerm(group, url.term) ??
      (draft?.rate === group.slug ? findTerm(group, draft.term) : undefined) ??
      defaultTerm(group);
    const days = term ? termDays(term) : undefined;
    const { side, amount = "", lock, target } = restorableFromDraft(draft, group.slug, days);
    const next: FlowState = {
      rateKey: group.key,
      termSec: term?.termSec,
      side,
      // The user's what-if (the draft's `target`, from this flow or the old step 4), so a reload keeps it on Amount.
      targetWad: target !== undefined ? BigInt(target) : null,
      amount,
      acknowledged: false,
      step: "rate",
      phase: "step",
      reached: 0,
      closedNotice: null,
      // A submit that may still open this order outlives a visit to Portfolio, a reload and a remount.
      submitLock: lock ?? null,
    };
    next.step = clampStep(url.step, completionOf(next));
    next.reached = stepIndex(next.step);
    setSrc(url.src);
    setState(next);
    // The URL is left as the link wrote it: this runs when the catalogue lands, not on a tap (see writeUrl). The
    // user's first move writes the canonical rate, term and step.
  }, [state, groups]);

  // ── Derived selection ──────────────────────────────────────────────────
  const group = state ? groups.find(g => g.key === state.rateKey) : undefined;
  const term = group && state?.termSec !== undefined ? group.terms.find(t => t.termSec === state.termSec) : undefined;
  // Steps 1-2 price their previews on the chosen term, or the default one until step 3 picks.
  const previewTerm = term ?? (group ? defaultTerm(group) : undefined);
  const pair = term?.pair;
  const side = state?.side;
  const market = pair && side !== undefined ? (side === 0 ? pair.longRateMarket : pair.shortRateMarket) : undefined;
  const marketId =
    pair && side !== undefined ? (side === 0 ? pair.longRateMarketId : pair.shortRateMarketId) : undefined;
  const knownSymbol = group?.symbol;
  const symbol = knownSymbol ?? "tokens";
  // One "now" per step visit, read on arrival: the term table's rows, the glass and the review's end times all use it,
  // so a short term's minute-precise end (§9.1 A3) agrees across the screen and is fresh on each step.
  const visitStep = state?.step;
  const [visit, setVisit] = useState(() => ({ step: visitStep, nowMs: Date.now() }));
  if (visit.step !== visitStep) setVisit({ step: visitStep, nowMs: Date.now() });
  const visitNowMs = visit.nowMs;
  // Memoised per selection and step visit, so the order below receives a stable object within a step.
  const terms = useMemo<TradeTerms | undefined>(
    () => (group && term ? termsFor(group, term.termSec, visitNowMs) : undefined),
    [group, term, visitNowMs],
  );
  const slug = group?.slug;
  const days = term ? termDays(term) : undefined;
  const { referenceRateWad: todayWad } = useCurrentReferenceRate(anyMarketIdOf(group));
  useSceneTone(side === 1 ? "down" : side === 0 ? "up" : undefined);

  // The order the flow mounted last, frozen while a buy is pending (or just filled): a catalogue refetch can drop
  // the term, or list a newer pair for the same rate and term under a new market id, and either would unmount the
  // order mid-transaction (TradeOrder is keyed by market) and lose its success. So while holding, the frozen order
  // renders whatever the catalogue says; once the wallet is done and the success is left, the live one takes over,
  // and a closed term is handled after that.
  const live = useMemo<OrderSelection | undefined>(
    () => (market && marketId && terms ? { market, marketId, terms } : undefined),
    [market, marketId, terms],
  );
  const holding = busy || state?.phase === "done";
  useEffect(() => onHoldingChange?.(holding), [holding, onHoldingChange]);
  const [lastOrder, setLastOrder] = useState<OrderSelection | undefined>();
  useEffect(() => {
    if (!holding && live && live !== lastOrder) setLastOrder(live);
  }, [holding, live, lastOrder]);
  const order = holding && lastOrder ? lastOrder : live;
  // Nothing to trade (no rates loaded yet, or every market closed) and no pending buy to keep: the status screen
  // stands in for the steps, as it does before the first answer.
  const statusScreen = !state || (groups.length === 0 && !holding);

  // The box was ticked for one market. When the order on screen moves to another (a new pair listed for the same
  // rate and term, once nothing is pending), the tick does not carry over. Edits clear it on their own.
  const orderMarketId = order?.marketId;
  const ackedFor = useRef(orderMarketId);
  useEffect(() => {
    if (orderMarketId === undefined) return;
    if (ackedFor.current !== undefined && ackedFor.current !== orderMarketId) update({ acknowledged: false });
    ackedFor.current = orderMarketId;
  }, [orderMarketId, update]);

  // ── Draft: the tab's unfinished trade, and any submit lock on it ───────
  const draftSide = state?.side;
  const draftAmount = state?.amount;
  const draftLock = state?.submitLock;
  const draftTarget = state?.targetWad;
  useEffect(() => {
    if (slug === undefined || days === undefined) return;
    writeDraft(sessionDraftStorage(), {
      rate: slug,
      term: days,
      side: draftSide,
      amount: draftAmount || undefined,
      lock: draftLock ?? undefined,
      target: draftTarget !== null && draftTarget !== undefined ? draftTarget.toString() : undefined,
    });
  }, [slug, days, draftSide, draftAmount, draftLock, draftTarget]);

  // ── A term that closed under the user (gone from the list, or E304) ────
  // Not written to the URL: this follows a refetch or a failed buy, not a tap (see writeUrl). The next pick does.
  const closeTerm = useCallback(() => {
    setState(s => {
      if (!s || s.termSec === undefined) return s;
      const closed = termAdjective(s.termSec);
      const step: TradeStep = s.side === undefined ? "direction" : "period";
      return {
        ...s,
        termSec: undefined,
        targetWad: null,
        step,
        phase: "step",
        acknowledged: false,
        closedNotice: `The ${knownSymbol ? `${closed} ${knownSymbol}` : closed} market just closed to new positions. Choose another term.`,
      };
    });
  }, [knownSymbol]);
  const termGone = !!state && state.termSec !== undefined && catalogueAnswered && !term;
  const phase = state?.phase;
  useEffect(() => {
    if (termGone && !busy && phase !== "done") closeTerm();
  }, [termGone, busy, phase, closeTerm]);

  // ── Navigation ─────────────────────────────────────────────────────────
  const goTo = (target: TradeStep) => {
    if (!state || busy) return;
    const step = clampStep(target, completionOf(state));
    if (step === state.step && state.phase === "step") return;
    writeUrl("push", { rate: slug, term: days ?? null, step });
    update({
      step,
      phase: "step",
      reached: Math.max(state.reached, stepIndex(step)),
      closedNotice: step === "period" ? state.closedNotice : null,
    });
  };

  // Browser back/forward: re-read the step (clamped); the rate and term on screen stay, and the URL is made to say
  // so. While a transaction is pending the step is pinned: the history entry is put back.
  const latest = useRef<{ state: FlowState | null; busy: boolean; slug?: string; days?: number }>({
    state: null,
    busy: false,
  });
  latest.current = { state, busy, slug, days };
  useEffect(() => {
    const onPop = () => {
      // Back can leave /get-started: the next route may still be loading while this listener runs. Its URL is not ours.
      if (!isGetStartedPath(window.location.pathname)) return;
      const { state: current, busy: pending, slug: rate, days: termNow } = latest.current;
      if (!current) return;
      if (pending) {
        writeUrl("push", { rate, term: termNow ?? null, step: current.step });
        return;
      }
      const step = clampStep(parseTradeSearch(window.location.search).step, completionOf(current));
      writeUrl("replace", { rate, term: termNow ?? null, step });
      setState(s => (s ? { ...s, step, phase: "step", reached: Math.max(s.reached, stepIndex(step)) } : s));
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  // Enter continues, wherever focus is on something that does not take Enter itself. Only the flow bar's CTA (steps
  // 1-4) is pressed this way: review and success have their own bar, so Enter can never allow or open.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Enter" || e.defaultPrevented || e.repeat || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey)
        return;
      const target = e.target instanceof Element ? e.target : null;
      // A chosen row hands Enter on (an unchosen one keeps it: Enter picks it); any other control keeps it.
      const radio = target?.closest('[role="radio"]');
      if (radio ? radio.getAttribute("aria-checked") !== "true" : target?.closest(INTERACTIVE)) return;
      const cta = currentCta();
      if (!cta) return;
      e.preventDefault();
      cta.click();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // ── Focus: a new screen starts at its top, and focus moves to its control ──
  // The step's marked control (`data-step-focus`) in the current screen, then in the aside glass card, then a radio
  // or slider; a closed term's notice; the review's or the success's heading. The control can arrive a moment after
  // the screen (the amount waits for the term's limits), so it is looked for a little while, and focus is checked to
  // have landed, before settling for the question. The first screen keeps the page's own focus, unless the intro's
  // Start opened the flow (Start has unmounted).
  const screen = state && !statusScreen ? `${state.phase}:${state.step}` : "";
  const firstScreen = useRef(!focusOnMount);
  useEffect(() => {
    if (!screen) return;
    if (firstScreen.current) {
      firstScreen.current = false;
      return;
    }
    if (window.scrollY > 0) window.scrollTo({ top: 0, behavior: reduce ? "auto" : "smooth" });
    const [phaseNow, stepNow] = screen.split(":");
    let tries = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const usable = (el: HTMLElement | null | undefined): el is HTMLElement =>
      !!el && !el.closest("[aria-hidden='true'], [inert], [data-stage='leaving']");
    const attempt = () => {
      const stage = Array.from(document.querySelectorAll<HTMLElement>('[data-stage="current"]')).pop();
      let control: HTMLElement | null | undefined;
      if (stepNow === "ticket") {
        control = document.getElementById(phaseNow === "done" ? "trade-success-title" : "trade-ticket-title");
      } else {
        const notice = stepNow === "period" ? document.getElementById("trade-closed-notice") : null;
        control =
          notice ??
          [
            stage?.querySelector<HTMLElement>("[data-step-focus]"),
            document.querySelector<HTMLElement>('[data-glass-card][data-slot="aside"] [data-step-focus]'),
            ...FOCUS_TARGETS.map(sel => stage?.querySelector<HTMLElement>(sel)),
          ].find(usable);
      }
      const el = usable(control)
        ? control
        : tries >= 12
          ? Array.from(document.querySelectorAll<HTMLElement>(".trade-scene .ts-question")).find(usable)
          : undefined;
      if (el) {
        if (!el.hasAttribute("tabindex") && !el.matches("button, input, [role=slider]"))
          el.setAttribute("tabindex", "-1");
        el.focus({ preventScroll: true });
        if (document.activeElement === el) return;
      }
      if (tries++ >= 24) return;
      timer = setTimeout(attempt, 100);
    };
    const raf = requestAnimationFrame(attempt);
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(timer);
    };
  }, [screen, reduce]);

  // "Get Started Step Viewed" once per screen (never the amount, side, what-if or any address).
  const viewed = useRef("");
  // Each screen view gets a number, so "Get Started What If Set" fires once per view of the Amount screen.
  const view = useRef(0);
  useEffect(() => {
    if (!state || !screen || viewed.current === screen) return;
    viewed.current = screen;
    view.current++;
    if (state.phase !== "step") return;
    track("Get Started Step Viewed", {
      step: state.step,
      rate: group ? tokenValue(group.symbol) : undefined,
      term: term ? termValue(term.termSec) : undefined,
      src,
    });
  }, [screen, state, group, term, src]);

  // ── Edits (§6): any edit clears the acknowledgement; a real change also clears the submit lock ──
  const pickRate = (key: string) => {
    const next = groups.find(g => g.key === key);
    if (!next || !state || busy) return;
    const keepTerm = next.terms.find(t => t.termSec === state.termSec) ?? defaultTerm(next);
    setState(s =>
      s
        ? {
            ...s,
            rateKey: key,
            termSec: keepTerm?.termSec,
            // Another rate is another scale: its what-if starts from its own default.
            targetWad: s.rateKey === key ? s.targetWad : null,
            acknowledged: false,
            closedNotice: null,
            submitLock: keepLock(s, s.rateKey === key && s.termSec === keepTerm?.termSec),
          }
        : s,
    );
    writeUrl("replace", { rate: next.slug, term: keepTerm ? (termDays(keepTerm) ?? null) : null, step: state.step });
  };
  const pickTerm = (termSec: number) => {
    if (!group || busy) return;
    const picked = group.terms.find(t => t.termSec === termSec);
    setState(s =>
      s
        ? {
            ...s,
            termSec,
            // Another term is another scale (its own break-even and gain cap): its what-if starts from its own default.
            targetWad: s.termSec === termSec ? s.targetWad : null,
            acknowledged: false,
            closedNotice: null,
            submitLock: keepLock(s, s.termSec === termSec),
          }
        : s,
    );
    writeUrl("replace", { rate: group.slug, term: picked ? (termDays(picked) ?? null) : null, step: state?.step });
  };
  const pickSide = useCallback((next: Side, via: SideVia) => {
    setState(s =>
      s
        ? {
            ...s,
            side: next,
            // A what-if is a view on one side ("above 6%"): the other side starts from its own default.
            targetWad: s.side === next ? s.targetWad : null,
            acknowledged: false,
            submitLock: keepLock(s, s.side === next),
          }
        : s,
    );
    // The keys (U / D, the arrows) are the rows' keyboard twin.
    track("Get Started Side Selected", { side: next === 0 ? "up" : "down", via: via === "glass" ? "glass" : "row" });
  }, []);
  // A tap on the glass's Up or Down zone runs DirectionStep's own pick (published here), exactly as a row tap does.
  const sidePick = useRef<((s: Side, via: "row" | "glass") => void) | null>(null);
  const pickFromGlass = useCallback((s: Side) => sidePick.current?.(s, "glass"), []);

  // The what-if is the user's scenario, not part of the order: it never clears the box or the lock. The glass slider,
  // the outcome rows and the calculator's −/+ all commit through here; "Get Started What If Set" fires on the first
  // change per view of the Amount screen (§10.2). Its default is never written, so it never fires for the default.
  const targetSetIn = useRef(-1);
  const commitTarget = useCallback(
    (targetWad: bigint, via: "drag" | "keys" | "row" | "panel") => {
      update({ targetWad });
      if (targetSetIn.current === view.current) return;
      targetSetIn.current = view.current;
      track("Get Started What If Set", { via });
    },
    [update],
  );
  const setAmount = useCallback(
    (amount: string) =>
      setState(s => (s ? { ...s, amount, acknowledged: false, submitLock: keepLock(s, s.amount === amount) } : s)),
    [],
  );
  const setAcknowledged = useCallback((acknowledged: boolean) => update({ acknowledged }), [update]);
  // A submit, locked before the wallet opens. A buy can settle after /get-started unmounted (a visit to Portfolio
  // mid-send), when nothing here hears it, so each step also goes straight to the stored draft for the next visit to
  // restore: while it may still open the position the order stays locked, a failure frees it, and a fill clears the
  // amount.
  const onSubmitStart = useCallback(
    (lock: SubmitLock): SubmitTracker => {
      const order =
        slug !== undefined && days !== undefined
          ? { rate: slug, term: days, marketId: lock.marketId, amount: lock.amount }
          : null;
      const store = (next: SubmitLock | null, filled = false) => {
        if (!order) return;
        settleDraftSubmit(sessionDraftStorage(), order, next, filled);
        // A flow mounted after this one (a visit to Portfolio and back) restored the lock from the draft once; this is
        // how it hears the outcome.
        publishSubmit({ ...order, next, filled });
      };
      store(lock);
      update({ submitLock: lock });
      return {
        // It may yet open the position: hold the order until the user changes it, and ask for a fresh tick then.
        lock: next => {
          store(next);
          update({ submitLock: next, acknowledged: false });
        },
        clear: () => {
          store(null);
          setState(s =>
            s?.submitLock?.kind === "sending" &&
            s.submitLock.marketId === lock.marketId &&
            s.submitLock.amount === lock.amount
              ? { ...s, submitLock: null }
              : s,
          );
        },
        // The receipt's arrival, not a tap: the URL keeps the review step (see writeUrl), which a reload clamps back
        // to the amount step now that the draft's amount is cleared.
        filled: () => {
          store(null, true);
          update({ phase: "done", amount: "", acknowledged: false, submitLock: null });
        },
      };
    },
    [slug, days, update],
  );
  // A submit sent by an earlier mount of this flow can settle while this one shows its restored lock: a failure frees
  // the order (it can be tried again), a queued or unconfirmed outcome replaces the lock. A fill leaves it ("it may have
  // gone through" is then true; the draft is already clear for the next visit).
  useEffect(
    () =>
      subscribeSubmit(settled =>
        setState(s => {
          if (!s) return s;
          const next = settledLock({ rate: slug, term: days, amount: s.amount, lock: s.submitLock }, settled);
          return next === undefined ? s : { ...s, submitLock: next };
        }),
      ),
    [slug, days],
  );
  const openAnother = () => {
    writeUrl("push", { rate: slug, term: days ?? null, step: "amount" });
    update({ phase: "step", step: "amount" });
  };

  // ── The side previews (steps 1-3) ──────────────────────────────────────
  // Both sides, priced on the chosen term (the default one until step 3): the side rows and the glass before the
  // amount step. They unmount once the order mounts (its own reads take over); what they last said is kept for the
  // glass's two break-evens and the what-if's default while the order is first priced.
  const [keptPreviews, setKeptPreviews] = useState<{ up?: KeptPreview; down?: KeptPreview }>({});
  const storePreview = useCallback((s: Side, id: string, report: PreviewReport) => {
    setKeptPreviews(p => ({ ...p, [s === 0 ? "up" : "down"]: { marketId: id, report } }));
  }, []);
  const previewPair = previewTerm?.pair;
  const upId = previewPair?.longRateMarketId;
  const downId = previewPair?.shortRateMarketId;
  const upKept = keptPreviews.up;
  const downKept = keptPreviews.down;
  const previews = useMemo(
    () => ({
      up: upKept && upKept.marketId === upId ? upKept.report : undefined,
      down: downKept && downKept.marketId === downId ? downKept.report : undefined,
    }),
    [upKept, downKept, upId, downId],
  );
  const step = (!statusScreen && state?.step) || "rate";
  const index = stepIndex(step);
  const inFlow = !statusScreen && state?.phase === "step";
  const previewSources =
    inFlow && previewPair && group && index <= stepIndex("period") ? (
      <>
        <PreviewSource
          key={`up:${previewPair.longRateMarketId}`}
          side={0}
          market={previewPair.longRateMarket}
          marketId={previewPair.longRateMarketId}
          chainId={targetNetwork.id}
          rateFloorWad={group.rateFloorWad}
          onPreview={(s, r) => storePreview(s, previewPair.longRateMarketId, r)}
        />
        <PreviewSource
          key={`down:${previewPair.shortRateMarketId}`}
          side={1}
          market={previewPair.shortRateMarket}
          marketId={previewPair.shortRateMarketId}
          chainId={targetNetwork.id}
          rateFloorWad={group.rateFloorWad}
          onPreview={(s, r) => storePreview(s, previewPair.shortRateMarketId, r)}
        />
      </>
    ) : null;
  const sidePreview = side === undefined ? undefined : side === 0 ? previews.up : previews.down;

  // ── The order's report: its quote (the fill, on success), chip, lock and quote time (§6.2) ──
  const orderShown = !statusScreen && (step === "amount" || step === "ticket") && !!order && side !== undefined;
  const [orderGlass, setOrderGlass] = useState<OrderGlass | null>(null);
  // `Get Started Completed` and the scene's lock flash: once per transaction, on an observed sending → mined (a
  // remount or reload restores a success without one, so neither ever repeats). Its own set, not the glass's played
  // locks: the success's slot card is a child, and it marks its hash played before this runs (§5.4.9).
  const completedLocks = useRef(new Set<string>());
  const sawSending = useRef(false);
  // The order's term and token for `Get Started Completed` (A7), read when the lock lands.
  const completedTerms = useLatest(order?.terms);
  const onGlass = useCallback(
    (next: OrderGlass) => {
      const lock = next.lock;
      if (lock?.phase === "sending") sawSending.current = true;
      else if (lock?.phase === "mined" && sawSending.current) {
        sawSending.current = false;
        const key = lock.txHash ?? `block:${lock.blockNumber ?? ""}`;
        if (!completedLocks.current.has(key)) {
          completedLocks.current.add(key);
          const filled = completedTerms.current;
          track("Get Started Completed", {
            term: filled ? termValue(filled.termSec) : undefined,
            rate: filled ? tokenValue(filled.symbol) : undefined,
          });
          flashLock();
        }
      }
      setOrderGlass(prev => (sameOrderGlass(prev, next) ? prev : next));
    },
    [flashLock, completedTerms],
  );
  // Steps 1-3 have no order: a stale quote must never draw walls or rows.
  useEffect(() => {
    if (!orderShown) {
      setOrderGlass(null);
      sawSending.current = false;
    }
  }, [orderShown]);
  const reported = orderShown ? orderGlass : null;

  // ── The glass ──────────────────────────────────────────────────────────
  const playedLocks = useRef(new Set<string>());
  const glassStep = glassStepOf(step, state?.phase === "done", reported?.lock?.phase);
  const offeredTermSec = useMemo(() => (group ? group.terms.map(t => t.termSec) : []), [group]);
  const endsAtSec = terms ? Math.floor(terms.endsAboutMs / 1000) : undefined;
  const chainName = chainDisplayName(flowChain.id, flowChain.name);
  const targetWad = state?.targetWad ?? null;
  const rateFloorWad = group?.rateFloorWad ?? null;
  // The frozen order's own, so a pending buy keeps naming the rate it was sent on.
  const rateOwner = order?.terms.rateOwner ?? group?.rateOwner ?? UNKNOWN_RATE_OWNER;
  const rateVenue = order?.terms.rateVenue ?? group?.rateVenue ?? null;
  const glassInput = useMemo<GlassInput | null>(
    () =>
      statusScreen
        ? null
        : {
            step: glassStep,
            side,
            symbol: knownSymbol,
            rateOwner,
            rateVenue,
            chainName,
            todayWad,
            preview: previews,
            previewQuote: sidePreview?.quote ?? null,
            quote: reported?.quote ?? null,
            decimals: reported?.decimals,
            termSec: term?.termSec,
            offeredTermSec,
            endsAtSec,
            targetWad,
            status: reported?.status ?? null,
            lock: reported?.lock ?? null,
            quoteAgeText: reported?.quoteAgeText,
            maxTotalIn: reported?.maxTotalIn ?? null,
            rateFloorWad,
          },
    [
      statusScreen,
      glassStep,
      side,
      knownSymbol,
      rateOwner,
      rateVenue,
      chainName,
      todayWad,
      previews,
      sidePreview,
      reported,
      term,
      offeredTermSec,
      endsAtSec,
      targetWad,
      rateFloorWad,
    ],
  );
  const model = useMemo(() => (glassInput ? buildGlassModel(glassInput) : null), [glassInput]);
  const card = (slot: "aside" | "inline") =>
    model ? (
      <GlassCard
        model={model}
        size={slot === "aside" ? "desktop" : glassSizeFor(model.step, phone !== false)}
        slot={slot}
        playedLocks={playedLocks}
        targetLive={targetLive}
        onTarget={commitTarget}
        onPickSide={pickFromGlass}
      />
    ) : null;
  // The slot card for phones and tablets; at 1024px and up the aside card below is used, and before the query
  // resolves neither renders (the aside column keeps its width, so nothing shifts when it fills).
  const glass = wide === false ? card("inline") : undefined;

  // ── Render ─────────────────────────────────────────────────────────────
  // How the screen arrives: rising on the way forward, descending on the way back (§3.9).
  const [arrival, setArrival] = useState<{ step: TradeStep; move: StageMove }>({ step, move: "forward" });
  if (arrival.step !== step) {
    setArrival({ step, move: stepIndex(step) >= stepIndex(arrival.step) ? "forward" : "back" });
  }
  const move: StageMove = arrival.step === step ? arrival.move : "forward";
  const prev = index > 0 ? TRADE_STEPS[index - 1] : undefined;
  const back =
    step === "rate"
      ? onIntro && !holding
        ? { label: "Intro", onClick: onIntro }
        : undefined
      : prev && state?.phase === "step"
        ? { label: "Back", onClick: () => goTo(prev), disabled: busy }
        : undefined;

  let stageKey: string = step;
  let body: ReactNode;
  // No rates at all (none loaded yet, or every market closed): the status screen, unless a pending buy or its
  // success is up, which keeps its frozen order below.
  if (statusScreen) {
    stageKey = `status:${catalogue.status}`;
    body =
      catalogue.status === "empty" ? (
        <TradeEmpty />
      ) : catalogue.status === "error" ? (
        <TradeUnreachable onRetry={catalogue.retry} />
      ) : (
        <TradeLoading />
      );
  } else if (orderShown && order && side !== undefined) {
    stageKey = "order";
    // The lock holds only the order it was set for: this market, this amount.
    const lock = state.submitLock;
    const submitLock = lock && lock.marketId === order.marketId && lock.amount === state.amount ? lock : null;
    body = (
      <TradeOrder
        key={order.marketId}
        market={order.market}
        marketId={order.marketId}
        side={side}
        terms={order.terms}
        step={step === "ticket" ? "ticket" : "amount"}
        showDone={state.phase === "done"}
        amount={state.amount}
        onAmount={setAmount}
        acknowledged={state.acknowledged}
        onAcknowledge={setAcknowledged}
        submitLock={submitLock}
        onSubmitStart={onSubmitStart}
        onContinue={() => goTo("ticket")}
        onEdit={() => goTo("amount")}
        onTryAnotherTerm={() => goTo("period")}
        onOpenAnother={openAnother}
        onTerminated={closeTerm}
        onBusyChange={setBusy}
        onQuotedTotal={IGNORE_QUOTED}
        onGlass={onGlass}
        glass={glass}
        whatIf={{ model: model?.step === "amount" ? model : null, live: targetLive, onCommit: commitTarget }}
      />
    );
  } else if (step === "period" && group && side !== undefined && group.terms.length > 0) {
    const sideTerms = group.terms;
    body = (
      <PeriodStep
        group={group}
        termSec={term?.termSec}
        onTerm={pickTerm}
        nowSec={Math.floor(visitNowMs / 1000)}
        side={side}
        chainId={targetNetwork.id}
        rateFloorWad={rateFloorWad}
        notice={state.closedNotice}
        earlyExit={sec => {
          const t = sideTerms.find(x => x.termSec === sec);
          return t ? sideMarketOf(t, side).market.earlyExitAllowed !== false : true;
        }}
        earlyExitFee={sec => {
          const t = sideTerms.find(x => x.termSec === sec);
          return t ? (sideMarketOf(t, side).market.earlyExitFee ?? 0n) : 0n;
        }}
        protocolFee={(sidePreview?.quote?.protocolFeeRateWad ?? 0n) > 0n}
        onContinue={() => goTo("amount")}
        glass={glass}
      />
    );
  } else if (step === "direction" && previewTerm) {
    body = (
      <DirectionStep
        side={side}
        onSide={pickSide}
        onContinue={() => goTo("period")}
        previews={previews}
        todayWad={todayWad}
        pickRef={sidePick}
        glass={glass}
        tight={isTightLeverage(previewTerm.pair.longRateMarket.leverageMultiplier)}
        rateOwner={rateOwner}
      />
    );
  } else {
    stageKey = "rate";
    body = (
      <RateStep
        groups={groups}
        rateKey={state.rateKey}
        onRate={pickRate}
        chainId={targetNetwork.id}
        primary={group ? { label: "Continue", onClick: () => goTo("direction") } : { label: "Choose a rate" }}
        glass={glass}
      />
    );
  }

  // ── The rail: the step names, and each finished step's answer (desktop) ──
  const done = state?.phase === "done";
  const fixedWad = model?.fixedWad;
  const quote = reported?.quote ?? null;
  const decimals = reported?.decimals;
  const notionalText =
    quote && decimals !== undefined ? `${formatAmount(quote.notional, decimals, "floor", { dp: 0 })} ${symbol}` : null;
  const amountText =
    state && Number(state.amount) > 0
      ? typedMoney(state.amount, symbol)
      : quote && decimals !== undefined
        ? money(quote.totalIn, decimals, "ceil", symbol)
        : null;
  const openedAt = reported?.lock?.blockTimeSec;
  const columns: StepRailColumn[] = STEP_LABELS.map((label, i) => {
    switch (TRADE_STEPS[i]) {
      case "rate":
        return {
          label,
          value: group
            ? `${symbol}${todayWad !== undefined ? ` · ${formatRatePct(todayWad, "floor")}` : ""}`
            : undefined,
          short: group ? symbol : undefined,
        };
      case "direction":
        return side === undefined
          ? { label }
          : {
              label,
              value: side === 0 ? "Up · pay fixed" : "Down · receive fixed",
              short: side === 0 ? "Up" : "Down",
              tone: side === 0 ? "up" : "down",
            };
      case "period":
        return term
          ? {
              label,
              value: `${termLabel(term.termSec)}${
                fixedWad !== undefined && side !== undefined ? ` · ${fixedRateText(side, fixedWad)}` : ""
              }`,
              short: termLabel(term.termSec),
            }
          : { label };
      case "amount":
        return amountText
          ? { label, value: notionalText ? `${amountText} · ${notionalText}` : amountText, short: amountText }
          : { label };
      case "ticket":
        return {
          label,
          value: done ? `Opened${openedAt ? ` ${utcClock(openedAt, { seconds: false })}` : ""}` : undefined,
        };
    }
  });

  // The review and the success render their own eyebrow and h1 (#trade-ticket-title, #trade-success-title).
  const showQuestion = !(stageKey === "order" && step === "ticket");
  const question = QUESTIONS[step === "ticket" ? "amount" : step];
  const stage = stageMotion(move, reduce);
  return (
    <>
      {previewSources}
      <div className="ts-layout" data-headless={showQuestion ? undefined : ""}>
        <div className="ts-layout__rail">
          <StepRail
            columns={columns}
            active={done ? "done" : index}
            mode={done ? "done" : "steps"}
            onJump={inFlow && !busy ? i => goTo(TRADE_STEPS[i]) : undefined}
            back={
              step === "ticket"
                ? done
                  ? undefined
                  : { label: "Back", onClick: () => goTo("amount"), disabled: busy }
                : back
            }
          />
        </div>
        {showQuestion && (
          <div className="ts-layout__head">
            <QuestionHeader
              stepKey={step}
              move={move}
              eyebrow={{ index: index + 1, total: TRADE_STEPS.length, label: STEP_LABELS[index], back }}
              title={question.title}
              accent={question.accent}
            />
          </div>
        )}
        <div className="ts-layout__body">
          <FlowBarProvider registry={bar.registry}>
            {/* Only this column moves on a step change; the glass card beside it stays (§3.9). */}
            <div className="grid w-full">
              <AnimatePresence>
                <motion.div
                  key={stageKey}
                  className="col-start-1 row-start-1 flex min-w-0 flex-col"
                  initial={hydrated ? stage.initial : false}
                  animate={stage.animate}
                  exit={stage.exit}
                >
                  <StagePresence>{body}</StagePresence>
                </motion.div>
              </AnimatePresence>
            </div>
          </FlowBarProvider>
          <FlowBar view={bar.view} owner={bar.owner} />
        </div>
        <div className="ts-layout__card">{wide === true && card("aside")}</div>
      </div>
      <TradeFooter variant={step === "ticket" && !statusScreen ? (done ? "success" : "review") : "flow"} />
    </>
  );
};
