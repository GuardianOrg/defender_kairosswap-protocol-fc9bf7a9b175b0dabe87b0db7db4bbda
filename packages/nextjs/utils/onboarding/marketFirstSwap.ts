import { type OnboardingSeries, defineTourAnchors } from "./types";

/**
 * Anchor map for the single-market page. The page (and the widgets it composes) tag elements
 * with `{...tourAnchor(MARKET_TOUR.<key>)}`; any series for this page points at these keys
 * (this file's first-swap series and marketSupplyLiquidity.ts's supply series).
 * Keep the values stable — they are the contract between the page and every series that
 * targets it. Add a key here when a new element becomes tour-worthy.
 */
export const MARKET_TOUR = defineTourAnchors({
  header: "market-header",
  metrics: "market-metrics",
  rateChart: "market-rate-chart",
  viewTabs: "market-view-tabs",
  orderDirection: "order-direction",
  orderSize: "order-size",
  orderQuote: "order-quote",
  orderSubmit: "order-submit",
  positions: "market-positions",
  // Supply Liquidity view. The chart and positions wrappers host a different widget per view,
  // and carry the view's anchor name so a series never spotlights the wrong widget.
  sharePriceChart: "market-share-price-chart",
  lpPositions: "market-lp-positions",
  supplyPosition: "supply-position",
  supplyMode: "supply-mode",
  supplyAmount: "supply-amount",
  supplySubmit: "supply-submit",
});

/**
 * Series 1 — "Buying your first swap".
 *
 * Walks a new user down the market page in reading order and ends on the buy button and the
 * positions table. Pure data: edit, reorder or drop entries freely. Bump `version` when the
 * content changes enough that users who dismissed v1 should see it again.
 *
 * Copy notes:
 * - Direction step mirrors the "How this works" text in MarketDirectionSelector: break-even is
 *   against the fixed rate AS DISPLAYED (fee included), in both directions.
 * - Size step mirrors OrderWidget's max-loss line: Total Required is the most a buyer can lose.
 */
export const marketFirstSwapSeries: OnboardingSeries = {
  id: "market-first-swap",
  version: 1,
  name: "Buying your first swap",
  steps: [
    {
      id: "welcome",
      title: "Welcome to a Kairos market",
      body: [
        "This is a single interest-rate swap market. Everything you need to understand it and open a position is on this page.",
        "This short guide walks through each section and ends with your first swap. You can close it any time and reopen it from the guide button on this page.",
      ],
      nextLabel: "Show me around",
    },
    {
      id: "header",
      anchor: MARKET_TOUR.header,
      title: "The market",
      body: [
        "The title names the underlying rate this market tracks — the variable rate that swaps here settle against.",
        "Every market has a Fixed side and a Floating side. You are looking at one of them; you can flip to the other from the order card.",
      ],
    },
    {
      id: "metrics",
      anchor: MARKET_TOUR.metrics,
      title: "Rates and market stats",
      body: [
        "The first two tiles are the swap's two legs: the rate you pay and the rate you receive. One is fixed for the whole term, the other floats with the underlying rate.",
        "Swap Term is how long a position runs. Collateral is the token you post and settle in. Available Liquidity and Utilization tell you how much size the pool can take right now.",
      ],
    },
    {
      id: "rate-chart",
      anchor: MARKET_TOUR.rateChart,
      title: "Rate history",
      body: [
        "The chart plots the underlying rate over time. Use it to form a view: a swap pays out on where the average of this rate lands over your term, compared to the fixed rate you lock in today.",
      ],
    },
    {
      id: "view-tabs",
      anchor: MARKET_TOUR.viewTabs,
      title: "Two ways to participate",
      body: [
        "Buy Swaps opens a position against the pool. Supply Liquidity puts your tokens on the other side of every swap and earns the pool's fees.",
        "This guide covers buying, so keep Buy Swaps selected.",
      ],
    },
    {
      id: "direction",
      anchor: MARKET_TOUR.orderDirection,
      title: "Pick a direction",
      body: [
        "Fixed: you pay the fixed rate and receive the variable rate. You profit if the variable rate averages above the fixed rate shown over the term.",
        "Floating: you receive the fixed rate and pay the variable rate. You profit if the variable rate averages below it.",
        "Switching tabs takes you to the paired market for the other side.",
      ],
    },
    {
      id: "size",
      anchor: MARKET_TOUR.orderSize,
      title: "Choose your size",
      body: [
        "Enter a position either as a notional size or as the total you want to spend — the ⇅ button swaps which one you type. The slider covers the market's minimum up to what the pool can back.",
        "Total Required is the collateral, liquidation bounty and protocol fee pulled from your wallet. It is also the most you can lose on the swap.",
      ],
    },
    {
      id: "quote",
      anchor: MARKET_TOUR.orderQuote,
      title: "Check the quote",
      body: [
        "The quote updates as you change size: the exact fixed rate you would lock in, the pool and protocol fees, and the maximum profit the position can pay out.",
        "Rates move, so the quote is refreshed right before you submit. Optional slippage limits live under advanced options.",
      ],
    },
    {
      id: "submit",
      anchor: MARKET_TOUR.orderSubmit,
      title: "Buy the swap",
      body: [
        "Connect a wallet if you have not yet. The first time you buy with a token you will be asked to Approve it, then the button becomes Buy Swap.",
        "Confirm the transaction in your wallet. Once it is mined, a receipt appears and your position is open.",
      ],
    },
    {
      id: "positions",
      anchor: MARKET_TOUR.positions,
      title: "Track your position",
      body: [
        "Open positions for this market appear here with their live profit and loss. Expand a row for the full details.",
        "At the end of the term, claim to settle and collect. If the market allows it, you can also exit early before then.",
      ],
      nextLabel: "Done",
    },
  ],
};
