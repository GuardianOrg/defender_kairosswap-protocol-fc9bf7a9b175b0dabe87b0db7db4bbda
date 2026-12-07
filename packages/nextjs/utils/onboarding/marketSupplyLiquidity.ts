import { MARKET_TOUR } from "./marketFirstSwap";
import { type OnboardingSeries } from "./types";

/**
 * Series 2 — "Supplying your first liquidity".
 *
 * Walks a new liquidity provider down the market page's Supply Liquidity view, in reading order,
 * and ends on the deposit button and the LP tables. Auto-opens the first time the user lands on
 * that view (see the market page); the Buy view has its own series. Pure data, same rules as
 * `marketFirstSwapSeries`: edit, reorder or drop entries freely, bump `version` to re-show.
 *
 * Copy notes:
 * - Share-price step mirrors SharePriceChartWidget's stat tips: deposits convert at the mint
 *   price, withdrawals at the burn price, and the spread protects existing LPs from dilution.
 * - Position / withdraw steps mirror SupplyLiquidityWidget: mark-to-market is shares × burn
 *   price; profit above the entry price vests, and withdrawing inside the vest window forfeits it.
 * - Deposit step mirrors the widget's note that supply/withdraw first settle expired swaps.
 */
export const marketSupplyLiquiditySeries: OnboardingSeries = {
  id: "market-supply-liquidity",
  version: 1,
  name: "Supplying your first liquidity",
  steps: [
    {
      id: "welcome",
      title: "Earn as a liquidity provider",
      body: [
        "Liquidity providers take the other side of every swap in this market. Your deposit backs the swaps buyers open, earns the fees they pay, and gains or loses as those swaps settle.",
        "This short guide walks through the Supply Liquidity view and ends with your first deposit. Close it any time and reopen it from the guide button on this page.",
      ],
      nextLabel: "Show me around",
    },
    {
      id: "metrics",
      anchor: MARKET_TOUR.metrics,
      title: "What the pool is doing",
      body: [
        "The rate tiles are what swap buyers lock in against the pool. Collateral is the token you deposit, earn in and withdraw.",
        "Available Liquidity is how much more size the pool can back right now. Utilization is the share of the pool already allocated to open swaps: high utilization means your deposit is put to work quickly, and also that more of the pool is exposed to those swaps.",
      ],
    },
    {
      id: "share-price",
      anchor: MARKET_TOUR.sharePriceChart,
      title: "Share price",
      body: [
        "Your deposit buys pool shares, and the share price is what one share is worth in collateral. Fees and settlement gains push it up; settlement losses push it down.",
        "Deposits convert at the Mint Price and withdrawals at the Burn Price. The small spread between them protects existing providers from being diluted. The APY tile is the annualized growth of the share price over the selected window, a realized figure, not a promise.",
      ],
    },
    {
      id: "view-tabs",
      anchor: MARKET_TOUR.viewTabs,
      title: "You are on the supply side",
      body: [
        "Buy Swaps opens a position against the pool. Supply Liquidity puts your tokens on the other side of every swap and earns the pool's fees.",
        "This guide covers supplying, so keep Supply Liquidity selected.",
      ],
    },
    {
      id: "position",
      anchor: MARKET_TOUR.supplyPosition,
      title: "Your position",
      body: [
        "Once you hold shares, this box shows what they are worth at the current burn price, how much of that you can withdraw right now, and the share count itself.",
        "Profit above your entry price vests over a window before it becomes withdrawable. While that cap is active the box also shows the unvested amount and when the window ends.",
      ],
    },
    {
      id: "mode",
      anchor: MARKET_TOUR.supplyMode,
      title: "Supply or withdraw",
      body: [
        "Supply deposits collateral and mints shares. Withdraw burns shares and returns collateral to your wallet.",
        "Withdrawing while your profit is still vesting forfeits the unvested part, and the widget asks you to confirm that first. Waiting until the vest ends captures it.",
      ],
    },
    {
      id: "amount",
      anchor: MARKET_TOUR.supplyAmount,
      title: "Choose an amount",
      body: [
        "Enter how much collateral to deposit, or use MAX for your whole wallet balance. The line underneath estimates how many shares that mints at the current mint price.",
        "Slippage protection between the preview and execution is on by default. Advanced options let you adjust or disable it.",
      ],
    },
    {
      id: "submit",
      anchor: MARKET_TOUR.supplySubmit,
      title: "Make the deposit",
      body: [
        "Connect a wallet if you have not yet. The first time you deposit a token you will be asked to Approve it, then the button becomes Deposit.",
        "Depositing first settles any expired swaps in this market, so the transaction can take a moment longer. Once it is mined, your shares appear in Your Position.",
      ],
    },
    {
      id: "lp-positions",
      anchor: MARKET_TOUR.lpPositions,
      title: "Track your liquidity",
      body: [
        "Your LP position in this market appears here with its share count, current value, share of the pool and return on capital. Every deposit and withdrawal is listed in the transaction history below it.",
        "Fees and settlement gains flow into the share price automatically. There is nothing to claim: withdraw whenever you want to realize them.",
      ],
      nextLabel: "Done",
    },
  ],
};
