/**
 * Onboarding tour data model.
 *
 * A tour is a JSON-shaped `OnboardingSeries`: an ordered list of steps, each pointing at an
 * on-page anchor by name. Anchors are plain `data-tour="<name>"` attributes on the elements a
 * step talks about, so the page owns *where* things are and the series owns *what to say*.
 * Adding, removing or reordering steps is a data change in the series file; no runtime code
 * needs to know how many steps exist.
 *
 * A step whose anchor is absent from the DOM (a widget hidden behind a tab, a button that only
 * renders once connected) still renders — centred in the viewport, without a spotlight — so a
 * series never breaks when the page is in a state it did not anticipate. A step with no anchor
 * at all is an intentional centred slide (welcome / wrap-up).
 */

export interface OnboardingStep {
  /** Stable id, unique within the series. Used as the React key and for analytics. */
  id: string;
  /**
   * The `data-tour` value of the element this step highlights. Omit for a centred slide.
   * Typed as string so a series can point at any registered anchor map (see `TourAnchor`).
   */
  anchor?: string;
  title: string;
  /** Paragraphs. Plain text — rendered as separate `<p>`s. */
  body: string[];
  /** Optional call-to-action label for the Next button on this step (default: "Next"). */
  nextLabel?: string;
}

export interface OnboardingSeries {
  /** Storage identity. Bump `version` to re-show a series to users who completed an older one. */
  id: string;
  version: number;
  /** Short name shown in the step card and as the desktop help pill label, e.g. "Buying your first swap". */
  name: string;
  steps: OnboardingStep[];
}

/** Helper to build a typed anchor map: `const A = defineTourAnchors({ header: "market-header" })`. */
export const defineTourAnchors = <T extends Record<string, string>>(anchors: T): Readonly<T> => Object.freeze(anchors);

/** Props spread onto the element a step points at: `<div {...tourAnchor(A.header)}>`. */
export const tourAnchor = (anchor: string) => ({ "data-tour": anchor }) as const;

/** DOM attribute name shared by the page (writer) and the tour runtime (reader). */
export const TOUR_ANCHOR_ATTR = "data-tour";
