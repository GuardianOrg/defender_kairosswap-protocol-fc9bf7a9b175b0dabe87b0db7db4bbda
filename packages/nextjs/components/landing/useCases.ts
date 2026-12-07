/**
 * The three things a visitor can do on Kairos, in the order the homepage presents them. One source for
 * the hero tiles, the homepage sections and the /learn anchors, so a label or route only changes here.
 *
 * Copy rules (tasks/plan-homepage-use-cases.md §9): no "guaranteed", "risk-free", "bet", "odds" or
 * "prediction market"; fixed rates hold within a protected range; Kairos fixes the borrow leg of a
 * carry trade, not the yield.
 */
import { ORDER_BOOK_ENABLED, ORDER_BOOK_PATH, PREDICT_PATH } from "~~/utils/orderBookFlag";

export type UseCaseId = "fixed" | "carry" | "predict";

export type UseCase = {
  id: UseCaseId;
  /** Small uppercase label above the title. Matches the nav wording. */
  eyebrow: string;
  /** Hero tile title. */
  title: string;
  /** Primary CTA once the app is live. */
  ctaLabel: string;
  href: string;
  /** Section id on the homepage and on /learn, e.g. `/learn#fixed-rates`. */
  anchor: string;
  /** CSS custom property (defined on .landing-root) that tints this use case. */
  accentVar: "--l-accent" | "--l-accent-2" | "--l-accent-3";
};

export const USE_CASES: readonly UseCase[] = [
  {
    id: "fixed",
    eyebrow: "Fixed-rate loans",
    title: "Fixed-rate loans on Aave.",
    ctaLabel: "Get a fixed-rate loan",
    href: "/borrow",
    anchor: "fixed-rates",
    accentVar: "--l-accent",
  },
  {
    id: "carry",
    eyebrow: "Carry trades",
    title: "Borrow at a fixed cost. Find yields above it.",
    ctaLabel: "See carry trades",
    href: "/carry",
    anchor: "carry",
    accentVar: "--l-accent-2",
  },
  // With the order book on (utils/orderBookFlag.ts), Predict is its Up/Down cards on each book's current series.
  ORDER_BOOK_ENABLED
    ? {
        id: "predict",
        eyebrow: "Predict",
        title: "Call the next rate move.",
        ctaLabel: "Call the direction",
        href: PREDICT_PATH,
        anchor: "predict",
        accentVar: "--l-accent-3",
      }
    : {
        id: "predict",
        eyebrow: "Predict",
        title: "Call the next rate move.",
        ctaLabel: "Call the direction",
        href: "/predict",
        anchor: "predict",
        accentVar: "--l-accent-3",
      },
] as const;

export const getUseCase = (id: UseCaseId): UseCase => USE_CASES.find(u => u.id === id) as UseCase;

/** Swaps 101, the public education page. */
export const LEARN_PATH = "/learn";

/** /learn heading that explains the protected range; the homepage's fixed-rate card links to it. */
export const PROTECTED_RANGE_ANCHOR = "protected-range";

export type UseCaseCta = { label: string; href: string };

export type CtaTarget = UseCaseId | "markets" | "earn" | "getStarted";

/**
 * Label and destination for a homepage or Swaps 101 CTA. The fixed-rate CTA opens /borrow, not /fix-rate: the homepage
 * sells /borrow, and /fix-rate is a different product (founder decision 1).
 */
export const getUseCaseCta = (target: CtaTarget): UseCaseCta => {
  if (target === "getStarted") return { label: "Swap Now", href: "/get-started" };
  if (target === "markets") return { label: "Browse all markets", href: "/markets" };
  if (target === "earn") return { label: "Earn as a liquidity provider", href: "/earn" };
  const useCase = getUseCase(target);
  return { label: useCase.ctaLabel, href: useCase.href };
};

/** What a hero tile shows: a use case, or the order book, which has a tile but no homepage section. */
export type HeroTile = Pick<UseCase, "eyebrow" | "title" | "accentVar"> & { id: string };

/**
 * The hero's three tiles. With the order book on, its tile takes Carry's slot, in Carry's tint; Carry keeps its
 * homepage section and /learn anchor further down.
 */
export const HERO_TILES: readonly { tile: HeroTile; cta: UseCaseCta }[] = USE_CASES.map(useCase =>
  ORDER_BOOK_ENABLED && useCase.id === "carry"
    ? {
        tile: {
          id: "orderbook",
          eyebrow: "Order book",
          title: "Name your rate.",
          accentVar: useCase.accentVar,
        },
        cta: { label: "Open the order book", href: ORDER_BOOK_PATH },
      }
    : { tile: useCase, cta: getUseCaseCta(useCase.id) },
);
