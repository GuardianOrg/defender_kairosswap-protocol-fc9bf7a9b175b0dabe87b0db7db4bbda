"use client";

import type { ReactNode } from "react";

/** Where a wallet step stands: done (a teal tick), now (the teal ring), or next (dim). */
export type WalletStepState = "done" | "now" | "next";

export type WalletTrackProps = {
  /** "USDC". */
  symbol: string;
  /** Whether the allowance is still to give; null while unknown (no wallet yet, or still reading it). */
  needsApproval: boolean | null;
  /** The open is in flight: the wallet's prompt or the network's wait (useSwapOrder cannot tell them apart). */
  opening: boolean;
  /** "21,034,118" once the open is mined. */
  confirmedBlock?: string | null;
};

const Tick = () => (
  <svg viewBox="0 0 12 12" width="12" height="12" fill="none" aria-hidden="true">
    <path d="M2.5 6.2 5 8.5l4.5-5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
  </svg>
);

const Step = ({
  n,
  state,
  title,
  tag,
  children,
}: {
  n: number;
  state: WalletStepState;
  title: string;
  tag?: string;
  children?: ReactNode;
}) => (
  <li className="tr-wstep" data-state={state}>
    <span className="tr-wstep__n" aria-hidden="true">
      {state === "done" ? <Tick /> : n}
    </span>
    <div className="tr-wstep__body">
      <p className="tr-wstep__t">
        <span className="sr-only">
          Step {n}
          {state === "done" ? ", done" : state === "now" ? ", next to do" : ""}:{" "}
        </span>
        {title}
        {tag && <span className="ts-chip tr-wstep__tag">{tag}</span>}
      </p>
      {children}
    </div>
  </li>
);

/**
 * The review's two wallet steps (tasks/plan-get-started.md §10.4, png/review-*): a vertical dotted track on the page,
 * never boxed in an inset card and never beside an image. Its heading, "Two steps in your wallet", is for screen
 * readers only. Step 1 is the one-time allowance, a title alone ("Done." once given; review r7 moved what it lets
 * Kairos do into Details); step 2 is the open itself, a title alone until it is busy or confirmed. Each is done, now or
 * next. While the open is in flight step 2 says so in one mono line with DaisyUI's spinner (the glass never moves
 * while anything is pending). What the allowance does and leaves out (what it lets Kairos take and when, no cap,
 * revoking it, the network fee) is in the review's Details. The button itself sits in ReviewStep's bar, with
 * `ticketAction`'s label.
 */
export const WalletTrack = ({ symbol, needsApproval, opening, confirmedBlock }: WalletTrackProps) => {
  const allowed = needsApproval === false;
  const first: WalletStepState = allowed ? "done" : needsApproval === true ? "now" : "next";
  const second: WalletStepState = confirmedBlock ? "done" : allowed ? "now" : "next";
  return (
    <section className="tr-wtrack" aria-labelledby="tr-wtrack-title">
      <h2 className="sr-only" id="tr-wtrack-title">
        Two steps in your wallet
      </h2>
      <ol className="tr-wtrack__list">
        <Step n={1} state={first} title={`Allow ${symbol}`} tag="Once">
          {allowed && <p className="tr-wstep__d">Done.</p>}
        </Step>
        <Step n={2} state={second} title="Open position">
          {confirmedBlock && <p className="tr-wstep__d">Confirmed in block {confirmedBlock}.</p>}
          {opening && !confirmedBlock && (
            <p className="tr-wstep__busy">
              <span className="loading loading-spinner loading-xs" aria-hidden="true" />
              Confirm in your wallet · then usually under a minute
            </p>
          )}
        </Step>
      </ol>
    </section>
  );
};
