"use client";

import { type MutableRefObject, type ReactNode, useCallback, useEffect, useRef } from "react";
import { useStagePresent } from "~~/components/trade/StagePresence";
import { todayClause } from "~~/components/trade/glass/glassMath";
import type { PreviewReport } from "~~/components/trade/glass/types";
import { ENTER_HINT } from "~~/components/trade/steps/RateStep";
import { StepBody } from "~~/components/trade/steps/StepBody";
import { ChoiceGroup, ChoiceMark, ChoiceRow } from "~~/components/trade/ui/ChoiceRow";
import { Details } from "~~/components/trade/ui/Details";
import type { FlowPrimary } from "~~/components/trade/ui/FlowButtons";
import { isEditable, useIsoLayoutEffect, useLatest } from "~~/components/trade/ui/hooks";
import { type Side, formatRatePct, thresholdForDisplay } from "~~/utils/trade/payoff";

/** Room kept between a chosen row and the sticky action bar when it is scrolled into view (§3.10, F10). */
const BAR_CLEARANCE_PX = 12;
/** Room kept between the site's sticky header and the step's question whenever a row is revealed. */
const HEADER_CLEARANCE_PX = 8;

/**
 * How far an element sits from where it will settle: the sum of the vertical translations on it and its ancestors
 * (an arriving screen rises or descends 16 px, §3.9). Zero at rest, under reduced motion and once the motion ends.
 */
const motionOffsetY = (el: Element) => {
  let ty = 0;
  for (let n: Element | null = el; n; n = n.parentElement) {
    const t = getComputedStyle(n).transform;
    if (t && t !== "none") ty += new DOMMatrixReadOnly(t).m42;
  }
  return ty;
};

/** Where a pick came from: a row (a tap, Enter or Space), the glass's zone, or a key (U / D, the arrows). */
export type SideVia = "row" | "glass" | "keys";

/**
 * The move that can close each side early (§4.1): a fall hurts Up, a spike hurts Down. On a tight market (A2, ≥ 4x:
 * `isTightLeverage`) a smaller move does it, so the subject says so; it still names no trigger level.
 */
export const earlyCloseMove = (side: Side, tight = false) =>
  side === 0 ? (tight ? "Even a modest fall" : "A sharp fall") : tight ? "Even a brief spike" : "A short spike";

/** `earlyCloseMove` with the rate it happens in. */
export const earlyCloseRisk = (rateOwner: string, side: Side, tight = false) =>
  `${earlyCloseMove(side, tight)} in ${rateOwner}'s rate`;

/** `earlyCloseRisk` mid-sentence: the same subject with a lower-case first letter. */
const earlyCloseRiskInline = (rateOwner: string, side: Side, tight: boolean) => {
  const subject = earlyCloseRisk(rateOwner, side, tight);
  return subject.charAt(0).toLowerCase() + subject.slice(1);
};

/**
 * How a position closes early, with the side's move that does it (build r2: the mechanism, not only "a sharp fall"),
 * for the amount step and the review. No trigger level: liquidation works on the losses so far, so the all-lost
 * average is not where it closes early.
 */
export const earlyCloseLine = (rateOwner: string, side: Side, tight = false) =>
  `It closes early, losing all of it, if losses use up the collateral first: ${earlyCloseRiskInline(
    rateOwner,
    side,
    tight,
  )} can do that.`;

/** A side's risk clause (build amendment 1; in the side step's Details since §10.4), from the amount step's source. */
export const sideRiskLine = (rateOwner: string, side: Side, tight = false) =>
  `${earlyCloseRisk(rateOwner, side, tight)} can close it early and lose your whole amount.`;

/** A side's fixed rate as the copy shows it, rounded against the buyer (Up pays it: up; Down receives it: down). */
const fixedText = (side: Side, report: PreviewReport | undefined) =>
  report?.quote
    ? formatRatePct(thresholdForDisplay(side, report.quote.fixedLegWad), side === 0 ? "ceil" : "floor")
    : null;

/** A side's break-even as the copy shows it, rounded away from the buyer. */
const breakEvenText = (side: Side, report: PreviewReport | undefined) =>
  report?.summary
    ? formatRatePct(thresholdForDisplay(side, report.summary.breakEvenWad), side === 0 ? "ceil" : "floor")
    : null;

const Wait = () => (
  <span className="ts-num-wait skeleton" aria-hidden="true">
    0.00%
  </span>
);
const Num = ({ children, tone }: { children: ReactNode; tone?: "float" }) => (
  <span className={`ts-num ${tone === "float" ? "ts-num--float" : ""}`}>{children}</span>
);

/** Today's clause with today's rate in amber (G13). From glassMath.todayClause. */
const TodayClauseText = ({ text }: { text: string }) => {
  const m = /−?\d+(?:\.\d+)?%/.exec(text);
  if (!m) return <>{text}</>;
  return (
    <>
      {text.slice(0, m.index)}
      <Num tone="float">{m[0]}</Num>
      {text.slice(m.index + m[0].length)}
    </>
  );
};

/** What a side's row can say: paused, can only lose at today's fees, can't be priced, or when it comes out ahead. */
const sideState = (report: PreviewReport | undefined) =>
  report?.status === "oracleInvalid"
    ? "paused"
    : report?.summary && !report.summary.canProfit
      ? "onlyLoses"
      : report?.status === "unavailable" && !report.summary
        ? "unavailable"
        : "ahead";

/** The plain line under a side's title (§10.4): when it comes out ahead. Today's clause and the risk are in Details. */
const SideLine = ({
  side,
  report,
  rateOwner,
}: {
  side: Side;
  report: PreviewReport | undefined;
  rateOwner: string;
}) => {
  const state = sideState(report);
  if (state === "paused") return <>Pricing is paused for this side right now.</>;
  if (state === "onlyLoses") return <>At today&apos;s fees this side can only lose.</>;
  if (state === "unavailable") return <>This side can&apos;t be priced right now.</>;
  const be = breakEvenText(side, report);
  return (
    <>
      Ahead if {rateOwner} averages {side === 0 ? "above" : "below"} {be ? <Num>{be}</Num> : <Wait />}.
    </>
  );
};

/** A side's clause about today's rate (G13), for Details: only where its row says when it comes out ahead. */
const todayFor = (report: PreviewReport | undefined, todayWad: bigint | undefined) =>
  report && sideState(report) === "ahead" ? todayClause(report.quote, todayWad, report.summary) : null;

export type DirectionStepProps = {
  side?: Side;
  /** Chooses a side. `via` says where it came from; the flow tracks row and glass picks. */
  onSide: (side: Side, via: SideVia) => void;
  onContinue: () => void;
  /** Both sides' previews, from the flow's PreviewSources (§6.2). */
  previews: { up?: PreviewReport; down?: PreviewReport };
  /** The rate now, for each side's today clause in Details. */
  todayWad?: bigint;
  /**
   * Where the step publishes its `pick`, so a tap on the glass's Up or Down zone runs exactly the row's code (choose,
   * scroll the row into view on phones, move on after the wash). Null while the step is not mounted.
   */
  pickRef: MutableRefObject<((side: Side, via: "row" | "glass") => void) | null>;
  /** This step's glass card below 1024 px (§6.2); undefined where the aside card is used. */
  glass?: ReactNode;
  /** A2: the previewed term's markets are tight (≥ 4x), so each side's risk clause names a smaller move. */
  tight?: boolean;
  /** Who sets the rate, as the copy names it mid-sentence (labels.rateOwnerFrom). */
  rateOwner: string;
};

/**
 * Step 2, "Pay or receive fixed?" (§4.4, §10.4, png/side-*): one short line, then two stacked rows, Up ("Pay about
 * 5.56% fixed.") and Down ("Receive about 5.56% fixed."), each saying when it comes out ahead against the fixed line.
 * Details holds the rest: how each side swaps, what today's rate would do to each (G13), what each break-even is (the
 * fixed rate, after any protocol fee) and the fees between them, the sharp move that can close each early (amendment
 * 1), and who is on the other side. No glyph in the rows: the glass's Up and Down zones are the picture, and tapping
 * one chooses it.
 *
 * A pick (a tap, Enter or Space on a row, U / D, the arrow keys, or a zone on the glass) only chooses, as on the rate
 * and term steps: the CTA ("Continue with Down") or Enter moves on (build r2). It scrolls the chosen row clear of the
 * sticky bar on phones when it is hidden there, never so far that the question goes under the site's header. A paused
 * side cannot be chosen, and nothing is chosen while the screen fades out. A side chosen before the step mounted is
 * brought clear the same way, but not once the user has scrolled or pressed a key.
 */
export const DirectionStep = ({
  side,
  onSide,
  onContinue,
  previews,
  todayWad,
  pickRef,
  glass,
  tight = false,
  rateOwner,
}: DirectionStepProps) => {
  const upPaused = previews.up?.status === "oracleInvalid";
  const downPaused = previews.down?.status === "oracleInvalid";
  const rows = useRef<Record<Side, HTMLButtonElement | null>>({ 0: null, 1: null });

  // A screen fading out stays mounted for its exit (and U / D are still bound): a pick then would change the side
  // under the next screen, so it is ignored.
  const present = useStagePresent();
  const latest = useLatest({ onSide, present });

  /**
   * Brings a chosen row's bottom (when it comes out ahead) out from under the sticky bar (§3.10), and only
   * when it is actually hidden there: never at 1024 px and up, where the bar sits inline under the rows, and never so
   * far that the question goes under the site's sticky header (final review round: a tap on Down pushed the h1 under
   * the translucent header, and a side chosen earlier was scrolled even when its row was in view). Measured where the
   * arriving screen will settle (it may still be rising or descending) and against where the bar sticks, not where it
   * happens to be, in page coordinates, so it also takes over from the flow's scroll back to the top. `seeded`: a side
   * chosen before the step mounted, revealed while that scroll to the top may still be running.
   */
  const reveal = useCallback((s: Side, seeded = false) => {
    const row = rows.current[s];
    if (!row || typeof window === "undefined") return;
    requestAnimationFrame(() => {
      const bar = document.querySelector<HTMLElement>(".trade-scene .ts-flow-bar");
      const barStyle = bar ? getComputedStyle(bar) : null;
      if (!bar || !barStyle || barStyle.position !== "sticky") return;
      // Where the bar's top is while it sticks: the rows come before it, so a row's bottom below that is under it.
      const stuckTop = window.innerHeight - (parseFloat(barStyle.bottom) || 0) - bar.offsetHeight;
      const limit = stuckTop - BAR_CLEARANCE_PX;
      // Where the page will be: a seeded reveal runs as the screen arrives, while the flow's scroll to the top may
      // still be under way, so it is judged at the top; a tap, where the user has the page.
      const from = seeded ? 0 : window.scrollY;
      const pageBottom = window.scrollY + row.getBoundingClientRect().bottom - motionOffsetY(row);
      if (pageBottom - from <= limit) return;
      // Where the page must be for the row's bottom to sit on the limit, but never past where the question's top
      // meets the header (the screen must still say what it asks).
      let top = pageBottom - limit;
      const h1 = Array.from(document.querySelectorAll<HTMLElement>(".trade-scene .ts-question")).find(
        el => !el.closest("[aria-hidden='true']"),
      );
      if (h1) {
        const header = document.querySelector<HTMLElement>(".kv1h");
        const headerBottom = header ? Math.max(0, header.getBoundingClientRect().bottom) : 0;
        const h1Top = window.scrollY + h1.getBoundingClientRect().top - motionOffsetY(h1);
        top = Math.min(top, h1Top - headerBottom - HEADER_CLEARANCE_PX);
      }
      // Never scroll up to do it: a seeded reveal leaves the flow's own scroll to the top standing, and a tap never
      // moves the page against where the user put it.
      if (top <= from) return;
      const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      window.scrollTo({ top, behavior: reduce ? "auto" : "smooth" });
    });
  }, []);

  // A side already chosen when the step mounts (the tab's draft, or Back from the term step) is brought clear of the
  // bar the way a tap brings it, once its row has its figures (they change its height). A pick before then reveals
  // its own row instead, and a wheel, a touch or a key first leaves the page where the user put it (a slow preview
  // must not scroll the page under someone already reading).
  const seeded = useRef(side);
  useEffect(() => {
    const stop = () => {
      seeded.current = undefined;
    };
    const events = ["wheel", "touchmove", "keydown"] as const;
    events.forEach(e => window.addEventListener(e, stop, { passive: true }));
    return () => events.forEach(e => window.removeEventListener(e, stop));
  }, []);
  const chosenReport = side === undefined ? undefined : side === 0 ? previews.up : previews.down;
  const rowSettled =
    !!chosenReport &&
    (chosenReport.status === "unavailable" || chosenReport.status === "oracleInvalid" || chosenReport.summary !== null);
  useEffect(() => {
    const s = seeded.current;
    if (s === undefined || !rowSettled) return;
    seeded.current = undefined;
    if (side === s) reveal(s, true);
  }, [rowSettled, side, reveal]);

  /** Chooses a side and brings its row into view. Never moves the flow on. */
  const pick = (next: Side, via: SideVia) => {
    if (!latest.current.present || (next === 0 ? upPaused : downPaused)) return;
    seeded.current = undefined;
    latest.current.onSide(next, via);
    reveal(next);
  };
  const pickLatest = useLatest(pick);

  // A tap on the glass's zone runs exactly this code (§6.3, S6).
  useIsoLayoutEffect(() => {
    pickRef.current = (s, via) => pickLatest.current(s, via);
    return () => {
      pickRef.current = null;
    };
  }, [pickRef, pickLatest]);

  // U / D choose, silently (A7); focus follows the choice when it was on a row. Enter or the CTA moves on.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || isEditable(document.activeElement)) return;
      const k = e.key.toLowerCase();
      const want: Side | undefined = k === "u" ? 0 : k === "d" ? 1 : undefined;
      if (want === undefined || !latest.current.present || (want === 0 ? upPaused : downPaused)) return;
      e.preventDefault();
      const onRow = Object.values(rows.current).includes(document.activeElement as HTMLButtonElement);
      pickLatest.current(want, "keys");
      if (onRow) rows.current[want]?.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [upPaused, downPaused, pickLatest, latest]);

  const chosenPaused = side !== undefined && (side === 0 ? upPaused : downPaused);
  const primary: FlowPrimary =
    side === undefined
      ? { label: "Choose Up or Down", disabled: true }
      : chosenPaused
        ? { label: "Pricing paused for this side", disabled: true }
        : { label: `Continue with ${side === 0 ? "Up" : "Down"}`, onClick: onContinue, hint: ENTER_HINT };

  // One tab stop for the group: the chosen row, or the first one on offer.
  const tabStop: Side = side ?? (upPaused && !downPaused ? 1 : 0);
  const upFixed = fixedText(0, previews.up);
  const downFixed = fixedText(1, previews.down);
  const upBe = breakEvenText(0, previews.up);
  const downBe = breakEvenText(1, previews.down);
  // The note names what parts break-even from the fixed rate (round 4: "the fixed rate after fees" sat beside an equal
  // fixed rate, and nothing here said most of a fee market's stays loss is the protocol fee): only a protocol fee does
  // (payoff.breakEvenFor; the pool fee is already in the fixed rate). Three lines at most at 1440, so the CTA stays
  // above the site's fixed bottom strip.
  const protocolFee = [previews.up, previews.down].some(r => (r?.quote?.protocolFeeRateWad ?? 0n) > 0n);
  const feeApart = (upBe !== null && upBe !== upFixed) || (downBe !== null && downBe !== downFixed);

  const upToday = todayFor(previews.up, todayWad);
  const downToday = todayFor(previews.down, todayWad);

  const row = (s: Side) => {
    const report = s === 0 ? previews.up : previews.down;
    const fixed = s === 0 ? upFixed : downFixed;
    const paused = s === 0 ? upPaused : downPaused;
    return (
      <ChoiceRow
        key={s}
        ref={el => {
          rows.current[s] = el;
        }}
        tone={s === 0 ? "up" : "down"}
        selected={side === s}
        disabled={paused}
        tabIndex={tabStop === s ? 0 : -1}
        onSelect={() => pick(s, "row")}
        className="ts-side-row"
        data-side={s}
        data-step-focus={tabStop === s || undefined}
      >
        <span className="ts-side-row__main">
          <span className="ts-side-row__k">{s === 0 ? "Up" : "Down"}</span>
          {/* A preview's rate, priced before the amount is known: "about", as every preview figure is (§4.1). */}
          <span className="ts-side-row__t">
            {s === 0 ? "Pay" : "Receive"} {fixed ? `about ${fixed}` : "a"} fixed{fixed ? "" : " rate"}.
          </span>
          <span className="ts-side-row__d">
            <SideLine side={s} report={report} rateOwner={rateOwner} />
          </span>
        </span>
        <ChoiceMark />
      </ChoiceRow>
    );
  };

  return (
    <StepBody primary={primary}>
      {/* One line at every width (§10.4); each side's own fixed rate is in its row (build r2: never one shared rate). */}
      <p className="ts-subtitle ts-step-sub">You swap a fixed rate for {rateOwner}&apos;s rate.</p>
      {glass && <div className="ts-step-glass">{glass}</div>}
      <ChoiceGroup
        label="Your side"
        className="ts-choices ts-side-rows"
        onMove={() => {
          const s = (document.activeElement as HTMLElement | null)?.dataset.side;
          if (s === "0" || s === "1") pick(s === "0" ? 0 : 1, "keys");
        }}
      >
        {row(0)}
        {row(1)}
      </ChoiceGroup>
      <Details>
        <ul className="tr-fine__list">
          <li>
            Up pays the fixed rate and receives {rateOwner}&apos;s rate; Down receives the fixed rate and pays{" "}
            {rateOwner}&apos;s. Only the difference is ever paid.
          </li>
          {upToday && (
            <li>
              Up: <TodayClauseText text={upToday.text} />
            </li>
          )}
          {downToday && (
            <li>
              Down: <TodayClauseText text={downToday.text} />
            </li>
          )}
          <li>
            Break-even is the fixed rate{feeApart ? " after the protocol fee" : ""}:{" "}
            {upBe ? <Num>{upBe}</Num> : <Wait />} for Up, {downBe ? <Num>{downBe}</Num> : <Wait />} for Down.
            {/* Final review round: "both sides lose a little" sat beside today's clauses saying Up loses ~17%. */}
            {upBe !== downBe &&
              (protocolFee
                ? " Between the two, neither side comes out ahead. The protocol fee is paid once and is already in each result above."
                : " Between the two, neither side comes out ahead: the gap is the pool fee.")}
          </li>
          <li>Up: {sideRiskLine(rateOwner, 0, tight)}</li>
          <li>Down: {sideRiskLine(rateOwner, 1, tight)}</li>
          <li>The other side is the Kairos pool: liquidity providers, not a trader.</li>
        </ul>
      </Details>
    </StepBody>
  );
};
