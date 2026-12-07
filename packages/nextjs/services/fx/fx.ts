import { prefersReducedMotion, useFxSettings } from "~~/services/fx/fxSettings";
import { type SfxName, playSfx } from "~~/services/fx/sfx";

/**
 * One call per app event: `fx.celebrate("swapOpened")` after a swap lands, `fx.bubble(...)` when someone
 * else trades in the market being viewed. Each plays its sound (when sounds are on) and hands the visual
 * to <FxLayer />, the single overlay mounted at the app root. Callers never check settings themselves.
 */
export type CelebrationKind = Exclude<SfxName, "marketSwap">;

export type Celebration = {
  kind: CelebrationKind;
  /** 0..1, scales the light burst: a bigger trade gets a bigger bloom. */
  intensity: number;
  /** The serif headline over the bloom. Defaults per kind ("Position open", …). */
  title: string;
  /** One quiet line under the headline, e.g. "Pay fixed on 25,000 USDC". */
  caption?: string;
  /** Reduced motion: FxLayer shows the headline with a plain fade and skips the particles. */
  reducedMotion: boolean;
};

export type SwapBubble = {
  id: string;
  /** Address shown (and drawn as a blockie) for the trader. */
  trader: string;
  /** Formatted notional with its token, e.g. "25,000 USDC". Absent until decimals resolve. */
  amount?: string;
  side?: "Pay Fixed" | "Receive Fixed";
};

type Listener<T> = (payload: T) => void;

const celebrationListeners = new Set<Listener<Celebration>>();
const bubbleListeners = new Set<Listener<SwapBubble>>();

const DEFAULTS: Record<CelebrationKind, { intensity: number; title: string }> = {
  swapOpened: { intensity: 1, title: "Position open" },
  swapClosed: { intensity: 0.6, title: "Position closed" },
  claimed: { intensity: 0.7, title: "Payment claimed" },
  lpSupplied: { intensity: 0.7, title: "Liquidity added" },
};

export const fx = {
  celebrate(kind: CelebrationKind, opts: { intensity?: number; title?: string; caption?: string } = {}) {
    playSfx(kind);
    if (!useFxSettings.getState().effects) return;
    const intensity = Math.min(1, Math.max(0.2, opts.intensity ?? DEFAULTS[kind].intensity));
    const celebration: Celebration = {
      kind,
      intensity,
      title: opts.title ?? DEFAULTS[kind].title,
      caption: opts.caption,
      reducedMotion: prefersReducedMotion(),
    };
    celebrationListeners.forEach(l => l(celebration));
  },
  bubble(bubble: SwapBubble) {
    if (!useFxSettings.getState().effects) return;
    playSfx("marketSwap");
    bubbleListeners.forEach(l => l(bubble));
  },
  onCelebrate(listener: Listener<Celebration>) {
    celebrationListeners.add(listener);
    return () => void celebrationListeners.delete(listener);
  },
  onBubble(listener: Listener<SwapBubble>) {
    bubbleListeners.add(listener);
    return () => void bubbleListeners.delete(listener);
  },
};

/**
 * Bloom size for a trade: log-scaled notional in token units, so 100 → ~0.45, 10k → ~0.75,
 * 1M+ → 1. Keeps tiny test trades lively without making whale trades melt the GPU.
 */
export const intensityForNotional = (notional: number | undefined): number => {
  if (notional === undefined || !Number.isFinite(notional) || notional <= 0) return 1;
  return Math.min(1, Math.max(0.3, Math.log10(notional) / 6 + 0.1));
};

/** The swap-opened celebration, sized and captioned from the decoded SwapCreated log when we have it. */
export const celebrateSwapOpened = (details?: {
  notionalAmount?: bigint;
  tokenDecimals?: number;
  tokenSymbol?: string;
  rateType?: number;
}) => {
  let notional: number | undefined;
  let caption: string | undefined;
  if (details?.notionalAmount !== undefined && details.tokenDecimals !== undefined) {
    notional = Number(details.notionalAmount) / 10 ** details.tokenDecimals;
    const amount = `${notional.toLocaleString(undefined, { maximumFractionDigits: 0 })}${
      details.tokenSymbol ? ` ${details.tokenSymbol}` : ""
    }`;
    caption =
      details.rateType === 0
        ? `Paying fixed on ${amount}`
        : details.rateType === 1
          ? `Receiving fixed on ${amount}`
          : `${amount} notional`;
  }
  fx.celebrate("swapOpened", { intensity: intensityForNotional(notional), caption });
};
