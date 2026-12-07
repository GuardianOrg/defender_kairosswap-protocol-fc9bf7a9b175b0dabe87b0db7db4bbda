"use client";

import { useEffect } from "react";
import type { PreviewReport } from "~~/components/trade/glass/types";
import { useLatest } from "~~/components/trade/ui/hooks";
import { type SidePreview, useSidePreview } from "~~/components/trade/useSidePreview";
import type { MarketData } from "~~/utils/swapMarkets";
import type { Side } from "~~/utils/trade/payoff";

export type PreviewSourceProps = {
  side: Side;
  market: MarketData;
  marketId: string;
  chainId: number;
  rateFloorWad: bigint | null;
  onPreview: (side: Side, preview: PreviewReport) => void;
};

/**
 * A side preview as the flow reports it (§6.3): paused when the oracle is invalid, unpriceable when unavailable,
 * priced once it has a summary, else still loading. The side step's rows and the glass's what-if default (glassMath:
 * break-even when priced, today's rate when it cannot be priced, nothing while it loads) read this status.
 */
export const previewReportOf = (p: Pick<SidePreview, "quote" | "summary" | "oracleInvalid" | "unavailable">) => {
  const report: PreviewReport = {
    quote: p.quote,
    summary: p.summary,
    status: p.oracleInvalid ? "oracleInvalid" : p.unavailable ? "unavailable" : p.summary ? "ready" : "loading",
  };
  return report;
};

/**
 * One side's 1%-of-pool preview (useSidePreview), reported up to TradeFlow: hooks cannot run in a loop, so the flow
 * renders one per side (§6.2). Renders nothing. It reports from an effect keyed on the side, the status and the
 * quote's identity (useSidePreview memoises the quote on its inputs), so a re-render that changes nothing reports
 * nothing.
 */
export const PreviewSource = ({ side, market, marketId, chainId, rateFloorWad, onPreview }: PreviewSourceProps) => {
  const preview = useSidePreview(market, marketId, chainId, rateFloorWad);
  const { quote, summary } = preview;
  const { status } = previewReportOf(preview);
  const report = useLatest(onPreview);
  useEffect(() => {
    report.current(side, { quote, summary, status });
  }, [report, side, quote, summary, status]);
  return null;
};
