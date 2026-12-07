"use client";

import type { ReactNode } from "react";
import Link from "next/link";
import { useFlowBar } from "~~/components/trade/FlowBar";

const LOADING_BAR = { primary: { label: "Loading rates…", busy: true } };

/**
 * Before the rates land: two quiet shapes where step 1's rate cards will be, and the CTA saying what it waits on, so
 * nothing jumps when the cards arrive (the question above is already the real one). Outside the flow (the page's own
 * loading state, before the intro has decided) there is no bar to claim, and the shapes stand alone.
 */
export const TradeLoading = () => {
  useFlowBar(LOADING_BAR);
  return (
    <div className="flex w-full flex-col" aria-busy="true">
      <div className="flex w-full flex-col gap-3" aria-hidden="true">
        <div className="ts-skeleton h-[104px] w-full" />
        <div className="ts-skeleton h-[104px] w-full opacity-60" />
      </div>
      <p className="sr-only" role="status">
        Loading rates…
      </p>
    </div>
  );
};

/** A calm card in the scene for the two dead ends: nothing open, or nothing reachable. */
const Dead = ({ title, subtitle, children }: { title: string; subtitle?: ReactNode; children?: ReactNode }) => (
  <div className="flex w-full flex-col">
    <div className="ts-status">
      <p className="ts-status__title">{title}</p>
      {subtitle && <p className="ts-status__sub">{subtitle}</p>}
      {children && <div className="ts-status__actions">{children}</div>}
    </div>
  </div>
);

/** No market is open on this network. */
export const TradeEmpty = () => (
  <Dead
    title="No rates are open right now."
    subtitle={
      <>
        Check back soon, or{" "}
        <Link href="/markets" className="ts-link">
          browse all markets
        </Link>
        .
      </>
    }
  />
);

/** The market list or the catalogue's reads failed with nothing to show. */
export const TradeUnreachable = ({ onRetry }: { onRetry: () => void }) => (
  <Dead title="We couldn't reach the rates.">
    <button type="button" className="btn btn-primary ts-cta" onClick={onRetry}>
      Try again
    </button>
  </Dead>
);
