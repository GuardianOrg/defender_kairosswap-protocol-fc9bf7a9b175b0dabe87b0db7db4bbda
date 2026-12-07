/**
 * The rate order book, on Base. With NEXT_PUBLIC_ORDER_BOOK_ENABLED=true the nav has Predict (/predict, the
 * order book's Up/Down cards) and Order Book (/orderbook), and the homepage's Predict tile and section open
 * /predict; the rate up/down bet page and the swap prediction cards are then only on ORDER_BOOK_PREVIEW_HOSTS,
 * at /predict/bet and /predict/swaps. Off unless "true", inlined at build time, so flipping it takes a
 * rebuild. Off, Predict is the bet page or the prediction cards as before, and the order book (with its
 * cards at /orderbook/predict) is not found except on ORDER_BOOK_PREVIEW_HOSTS. No React or Node APIs here.
 */
export const ORDER_BOOK_ENABLED = process.env.NEXT_PUBLIC_ORDER_BOOK_ENABLED === "true";

export const ORDER_BOOK_PATH = "/orderbook";

/** Predict's path, which is an order book page once the order book is on. */
export const PREDICT_PATH = "/predict";

/**
 * Whether `pathname` trades the order books (on Base, whatever chains the rest of the app enables): the order
 * book page or below it, and with the order book on, /predict itself (not /predict/bet or /predict/swaps) and the
 * homepage, whose hero card trades today's best market.
 */
export const isOrderBookPath = (pathname: string | null | undefined) =>
  pathname === ORDER_BOOK_PATH ||
  !!pathname?.startsWith(`${ORDER_BOOK_PATH}/`) ||
  (ORDER_BOOK_ENABLED && (pathname === PREDICT_PATH || pathname === "/"));

/** Hosts where the order book opens with NEXT_PUBLIC_ORDER_BOOK_ENABLED off: local development and dev. */
export const ORDER_BOOK_PREVIEW_HOSTS = ["localhost", "127.0.0.1", "dev.kairosswap.com"];

/** Whether the order book page opens on `hostname`: everywhere once enabled, else only on a preview host. */
export const orderBookOpenOn = (hostname: string) =>
  ORDER_BOOK_ENABLED || ORDER_BOOK_PREVIEW_HOSTS.includes(hostname.toLowerCase());

/**
 * Every deployed build (prod, dev, previews) shows the real-USDC books, the markets the market maker quotes, so dev
 * shows exactly what prod does: each book's real-USDC deployment (its name plus `_usdc`, as packages/hardhat's
 * RATE_ORDER_BOOK_COLLATERAL=usdc deploys it), listing only the books that have one. A local build
 * (NEXT_PUBLIC_ENV=localhost) shows the kUSD test books, under the names a local Hardhat node deploys them with.
 * Either still opens the other by `?book=<address>`, and /predict by `?collateral=kusd|usdc`, for testing.
 */
export const ORDER_BOOK_USDC = process.env.NEXT_PUBLIC_ENV !== "localhost";

export const USDC_DEPLOYMENT_SUFFIX = "_usdc";
