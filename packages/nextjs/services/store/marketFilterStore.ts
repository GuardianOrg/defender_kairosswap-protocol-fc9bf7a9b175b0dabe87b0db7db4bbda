import { create } from "zustand";

/**
 * "Prod Only" markets filter.
 *
 * The market allowlist in `market_whitelist.ts` is the default everywhere: every market
 * surface (except /portfolio, which shows the user's own positions in any market) lists
 * only allowlisted markets. Prod builds (NEXT_PUBLIC_ENV="prod") enforce it
 * unconditionally; the toggle does not exist there. Every other build (dev.kairosswap.com,
 * previews, localhost) can flip it off to see all markets. The opt-out persists per browser.
 */
export const IS_PROD_BUILD = process.env.NEXT_PUBLIC_ENV === "prod";

export const PROD_ONLY_STORAGE_KEY = "kairos:prodOnlyMarkets";

type MarketFilterState = {
  /** Restrict every market surface to the allowlist. Default `true`; constant `true` on prod builds. */
  prodOnly: boolean;
  /** True once the persisted choice has been read (client only; prod is hydrated from the start). */
  hydrated: boolean;
  setProdOnly: (on: boolean) => void;
  /** Read the persisted choice. Idempotent; call from an effect so SSR and the first client render agree. */
  hydrate: () => void;
};

// Only the opt-out is stored ("false"); anything else — including a legacy "true" — means on.
const readStored = (): boolean => {
  try {
    return localStorage.getItem(PROD_ONLY_STORAGE_KEY) !== "false";
  } catch {
    return true;
  }
};

export const useMarketFilterStore = create<MarketFilterState>((set, get) => ({
  prodOnly: true,
  hydrated: IS_PROD_BUILD,
  setProdOnly: on => {
    if (IS_PROD_BUILD) return;
    try {
      if (on) localStorage.removeItem(PROD_ONLY_STORAGE_KEY);
      else localStorage.setItem(PROD_ONLY_STORAGE_KEY, "false");
    } catch {
      // Storage unavailable — the in-memory value still drives this session.
    }
    set({ prodOnly: on, hydrated: true });
  },
  hydrate: () => {
    if (get().hydrated) return;
    set({ prodOnly: readStored(), hydrated: true });
  },
}));
