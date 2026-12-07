"use client";

import { useState } from "react";
import Link from "next/link";
import type { LearnRule } from "~~/components/learn/LearnPredict";
import { BottomSheet } from "~~/components/ui/BottomSheet";
import { track } from "~~/utils/analytics";
import { DEFAULT_TOTAL_IN_SLIPPAGE_BPS } from "~~/utils/orderCalculations";
import type { TradeStep } from "~~/utils/trade/urlState";

export type LearnLinkProps = {
  /** Which learn point the sheet opens on (it comes first, marked). */
  rule: LearnRule["id"];
  /** "How it works". */
  label: string;
  /** The step it sits on, for `Get Started Learn Opened`. */
  step: TradeStep;
};

/**
 * The four learn points, in this flow's own words. They follow LearnPredict's RULES (the same ids, the same order) but
 * say what a position settles on and qualify it on the spot (early close is different), and they name what an order
 * takes rather than what it "posts": RULES is shared with /learn and /predict and words both differently.
 */
const POINTS: readonly { id: LearnRule["id"]; title: string; body: string }[] = [
  {
    id: "average",
    title: "It settles on the average.",
    body: "When the term ends, the rate averaged over the whole term is compared with the fixed rate, so a spike late in the term barely moves it. Early close is different: a sharp move against you can close the position before it ends.",
  },
  {
    id: "breakEvens",
    title: "Each side has its own break-even.",
    body: "Up comes out ahead if the rate averages above Up's break-even; Down, if it averages below Down's. Fees sit between the two: with an average in between, neither side comes out ahead.",
  },
  {
    id: "gainsCapped",
    title: "Gains are capped.",
    body: "The most you can make is set when you open, however far the rate moves. You see it before you sign.",
  },
  {
    id: "maxLoss",
    title: "You see the most you can lose first.",
    body: `It is everything your order takes: your collateral, a bounty (returned unless the position is liquidated) and any protocol fee (never returned, and already counted in every gain and loss shown), plus up to ${
      Number(DEFAULT_TOTAL_IN_SLIPPAGE_BPS) / 100
    }% more if the rates move before your transaction lands. The amount step and the review show each part before you sign. A sharp move against you can close the position early and lose all of it.`,
  },
];

/**
 * A step's quiet "How it works" link (§2 row 28): opens a BottomSheet with the four learn points, the asked-for one
 * first, and a link to Swaps 101, and fires `Get Started Learn Opened`. It never leaves the flow.
 *
 * The sheet is portalled to <body>, outside `.trade-scene`, so its content uses DaisyUI's semantic classes (the
 * scene keeps <html> dark while it is mounted) rather than the scene's own.
 */
export const LearnLink = ({ rule, label, step }: LearnLinkProps) => {
  const [open, setOpen] = useState(false);
  const points = [...POINTS].sort((a, b) => Number(b.id === rule) - Number(a.id === rule));
  return (
    <>
      <button
        type="button"
        className="ts-link"
        aria-haspopup="dialog"
        onClick={() => {
          setOpen(true);
          track("Get Started Learn Opened", { step, rule });
        }}
      >
        {label}
      </button>
      <BottomSheet open={open} onClose={() => setOpen(false)} title="How it works" desktopMaxWidth="lg:max-w-lg">
        <ol className="flex flex-col pb-2">
          {points.map(point => (
            <li
              key={point.id}
              className={`border-t border-base-content/10 py-4 first:border-t-0 ${
                point.id === rule ? "border-l-2 border-l-primary pl-4" : ""
              }`}
            >
              <p className="m-0 text-[15px] font-semibold text-base-content">{point.title}</p>
              <p className="m-0 mt-1.5 text-sm leading-relaxed text-base-content/70">{point.body}</p>
            </li>
          ))}
        </ol>
        <p className="m-0 pt-2 pb-1 text-sm text-base-content/70">
          <Link href="/learn" className="link" onClick={() => setOpen(false)}>
            Read Swaps 101
          </Link>{" "}
          for the whole picture.
        </p>
      </BottomSheet>
    </>
  );
};
