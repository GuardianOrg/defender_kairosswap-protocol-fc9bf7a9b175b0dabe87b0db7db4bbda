import { isAddress } from "viem";
import { hardhat } from "viem/chains";
import deployedContracts from "~~/contracts/deployedContracts";
import { ORDER_BOOK_USDC, USDC_DEPLOYMENT_SUFFIX } from "~~/utils/orderBookFlag";
import type { BookKind } from "~~/utils/rateOrderBook";

/** Where a book's "right now" rate comes from, for the ladder's marker. */
/** `index`: the index's own growth since the book's last checkpoint, for a source that publishes no rate (a mock). */
export type CurrentRateSource = "aave" | "compound" | "funding" | "index";

/** One order book the app can trade: its contract, what its floating leg is, and how to describe it. */
export type BookProfile = {
  /** The `?market=` value. */
  id: string;
  kind: BookKind;
  /** deployedContracts name of the book on each chain it is deployed on. */
  deployment: string;
  /** Picker and header title. */
  title: string;
  /** Header badge. */
  badge: string;
  /** MARKET_IMAGES key. */
  protocol: string;
  /** The floating rate in a sentence: "Pay a fixed rate and receive {rate}". */
  rate: string;
  /** Short name for the rate in labels: "{short} now", "{short} averages above". */
  short: string;
  /** Who publishes the index: "Finalizing reads {venue}'s index". */
  venue: string;
  /** The chart's legend for the floating rate. */
  chartLabel: string;
  currentRate: CurrentRateSource;
  /** The hardhat tasks' `--book` name. */
  cli: string;
  /** A funding book's Hyperliquid coin, whose predicted funding for the hour in progress ends the chart. */
  hlCoin?: string;
  /**
   * Replaced by a newer deployment: the app only lets accounts cancel orders, withdraw and claim. Pause
   * the contract too, so the book itself stops trading.
   */
  retired?: boolean;
  /**
   * Deployed only under its plain name, on every build: a testnet book on kUSD with no real-USDC
   * deployment (Sepolia's), so the build's `_usdc` suffix never applies.
   */
  unsuffixed?: boolean;
};

/** The page subtitle, the same for every book. */
export const ORDER_BOOK_SUBTITLE =
  "Pay or receive a fixed rate against a floating one, peer to peer on an order book. Every trade in a series ends at the same time, and collateral always covers the worst case, so nothing is liquidated.";

export const ORDER_BOOKS: BookProfile[] = [
  {
    id: "aave-usdc-borrow",
    kind: "cumulative",
    deployment: "RateOrderBook",
    title: "Aave USDC borrow",
    badge: "Aave Base · USDC borrow",
    protocol: "aave",
    rate: "Aave's USDC borrow rate",
    short: "Aave",
    venue: "Aave",
    chartLabel: "Aave USDC borrow rate",
    currentRate: "aave",
    cli: "aave",
  },
  {
    id: "compound-usdc-borrow",
    kind: "cumulative",
    deployment: "RateOrderBook_compound_usdc_borrow",
    title: "Compound USDC borrow",
    badge: "Compound V3 Base · USDC borrow",
    protocol: "compound",
    rate: "Compound's USDC borrow rate",
    short: "Compound",
    venue: "Compound",
    chartLabel: "Compound USDC borrow rate",
    currentRate: "compound",
    cli: "compound",
  },
  {
    id: "aave-usdc-borrow-7d",
    kind: "cumulative",
    deployment: "RateOrderBook_aave_usdc_borrow_7d",
    title: "Aave USDC borrow (7-day)",
    badge: "Aave Base · USDC borrow · 7-day series",
    protocol: "aave",
    rate: "Aave's USDC borrow rate",
    short: "Aave",
    venue: "Aave",
    chartLabel: "Aave USDC borrow rate",
    currentRate: "aave",
    cli: "aave7d",
  },
  {
    id: "compound-usdc-borrow-7d",
    kind: "cumulative",
    deployment: "RateOrderBook_compound_usdc_borrow_7d",
    title: "Compound USDC borrow (7-day)",
    badge: "Compound V3 Base · USDC borrow · 7-day series",
    protocol: "compound",
    rate: "Compound's USDC borrow rate",
    short: "Compound",
    venue: "Compound",
    chartLabel: "Compound USDC borrow rate",
    currentRate: "compound",
    cli: "compound7d",
  },
  {
    id: "hl-btc-funding",
    kind: "funding",
    deployment: "FundingRateOrderBook_hl_btc",
    title: "Hyperliquid BTC funding",
    badge: "Hyperliquid · BTC perp funding",
    protocol: "hyperliquid",
    rate: "Hyperliquid's BTC funding rate",
    short: "Funding",
    venue: "Hyperliquid",
    chartLabel: "Hyperliquid BTC funding rate",
    currentRate: "funding",
    cli: "funding",
    hlCoin: "BTC",
  },
  {
    id: "hl-eth-funding",
    kind: "funding",
    deployment: "FundingRateOrderBook_hl_eth",
    title: "Hyperliquid ETH funding",
    badge: "Hyperliquid · ETH perp funding",
    protocol: "hyperliquid",
    rate: "Hyperliquid's ETH funding rate",
    short: "Funding",
    venue: "Hyperliquid",
    chartLabel: "Hyperliquid ETH funding rate",
    currentRate: "funding",
    cli: "ethfunding",
    hlCoin: "ETH",
  },
  {
    id: "mock-index",
    kind: "cumulative",
    deployment: "RateOrderBook_mock",
    title: "Test rate (mock index)",
    badge: "Sepolia · mock index, 2–18% a year",
    protocol: "example",
    rate: "a mock index's rate",
    short: "Mock",
    venue: "the mock",
    chartLabel: "Mock index rate",
    currentRate: "index",
    cli: "mock",
    unsuffixed: true,
  },
];

/** The hardhat tasks' `--book` flag for a profile, empty for their default (Aave). */
export const bookFlag = (profile: BookProfile) => (profile.cli === "aave" ? "" : ` --book ${profile.cli}`);

const deployedAddress = (chainId: number, deployment: string): string | undefined =>
  (deployedContracts as Record<number, Record<string, { address: string }>>)[chainId]?.[deployment]?.address;

/**
 * A book's deployment: its real-USDC one with `usdc`, else the kUSD test one. `usdc` defaults to the
 * build's (real USDC in production); a page opened on the other one with `?book=` passes its own.
 */
const deploymentOf = (profile: BookProfile, usdc = ORDER_BOOK_USDC) =>
  usdc && !profile.unsuffixed ? `${profile.deployment}${USDC_DEPLOYMENT_SUFFIX}` : profile.deployment;

/** A book's deployed address on `chainId`, if it has one. */
export const bookAddress = (chainId: number, profile: BookProfile, usdc = ORDER_BOOK_USDC) =>
  deployedAddress(chainId, deploymentOf(profile, usdc));

/** The books deployed on `chainId`, in registry order. */
export const deployedBooks = (chainId: number, usdc = ORDER_BOOK_USDC) =>
  ORDER_BOOKS.filter(b => deployedAddress(chainId, deploymentOf(b, usdc)));

/** The books Predict quotes on `chainId`: the live ones. */
export const predictBooks = (chainId: number, usdc = ORDER_BOOK_USDC) =>
  deployedBooks(chainId, usdc).filter(b => !b.retired);

/** The books deployed on `chainId` with their lowercased addresses, as the indexer stores them, and their collateral. */
export const deployedBookAddresses = (chainId: number, usdc = ORDER_BOOK_USDC) =>
  deployedBooks(chainId, usdc).flatMap(profile => {
    const book = bookAddress(chainId, profile, usdc);
    return book ? [{ profile, book: book.toLowerCase(), usdc: usdc && !profile.unsuffixed }] : [];
  });

/** Every book deployed on `chainId`, on either collateral. An unsuffixed book has one deployment, listed under both. */
export const everyBookAddress = (chainId: number) => {
  const all = [...deployedBookAddresses(chainId, false), ...deployedBookAddresses(chainId, true)];
  return all.filter((b, i) => all.findIndex(o => o.book === b.book) === i);
};

/**
 * The books the portfolio reads an account's trades from: the build's, and on a local build the real-USDC ones as
 * well, so trades made on dev or prod show up locally too (their totals then mix kUSD and USDC, both counted at $1).
 */
export const portfolioBookAddresses = (chainId: number) =>
  ORDER_BOOK_USDC ? deployedBookAddresses(chainId) : everyBookAddress(chainId);

/**
 * The network the order book page shows: `current` (the app's network, which follows the wallet) when
 * it has books, such as a local fork; else the first of `enabled` that does; else the first mainnet of `all`
 * (every network the app is built with) that does, since the books live on Base whatever
 * NEXT_PUBLIC_ENABLED_CHAINS allows; else `current`. A local chain is only ever `current`, and a testnet
 * (Sepolia) only when the deployment enables it, so it never reaches prod through the fallback.
 */
export const orderBookNetwork = <T extends { id: number; testnet?: boolean }>(
  current: T,
  enabled: T[],
  all: T[] = [],
) => {
  const hasBooks = (n: T) => n.id !== hardhat.id && deployedBooks(n.id).length > 0;
  if (deployedBooks(current.id).length > 0) return current;
  return enabled.find(hasBooks) ?? all.find(n => !n.testnet && hasBooks(n)) ?? current;
};

/** Chains with a book deployed, which a wallet may stay on while on the order book page. */
export const orderBookChainIds = (): number[] =>
  Object.keys(deployedContracts)
    .map(Number)
    .filter(id => id !== hardhat.id && deployedBooks(id).length > 0);

/**
 * The books the page lists: every one deployed on `chainId` on the same collateral as the open book
 * (`usdc`), plus `current`, retired ones last.
 */
export const listedBooks = (chainId: number, current: BookProfile, usdc = ORDER_BOOK_USDC) => {
  const deployed = deployedBooks(chainId, usdc);
  const shown = ORDER_BOOKS.filter(b => b.id === current.id || deployed.includes(b));
  return [...shown.filter(b => !b.retired), ...shown.filter(b => b.retired)];
};

/** Which of `profile`'s deployments on `chainId` is at `address`: real USDC, kUSD, or neither. */
const collateralOf = (chainId: number, profile: BookProfile, address: string): boolean | undefined =>
  [true, false].find(usdc => bookAddress(chainId, profile, usdc)?.toLowerCase() === address.toLowerCase());

/**
 * The book the page shows: `?market=` picks the profile (default: the first live book deployed on this
 * chain), and `?book=` switches it to another of that book's deployments, e.g. the real-USDC one in a kUSD
 * build. `usdc` says which collateral the page is on, so the other books it lists match the open one's.
 * On a local Hardhat node `?book=` takes any address. Anywhere else an address that isn't one of the
 * book's own deployments is ignored: it would show under the market's name and be granted the wallet's
 * approval.
 */
export const resolveBook = (chainId: number, market: string | null, override: string | null) => {
  const deployed = deployedBooks(chainId);
  const profile =
    ORDER_BOOKS.find(b => b.id === market) ?? deployed.find(b => !b.retired) ?? deployed[0] ?? ORDER_BOOKS[0];
  const matched = override && isAddress(override) ? collateralOf(chainId, profile, override) : undefined;
  if (override && isAddress(override) && (matched !== undefined || chainId === hardhat.id))
    return { profile, address: override, usdc: matched ?? ORDER_BOOK_USDC };
  return { profile, address: bookAddress(chainId, profile), usdc: ORDER_BOOK_USDC };
};

/**
 * The page's link to the market `id` on the same collateral: `?book=` carries it when that isn't the
 * build's, and is left off when that market has no book on it.
 */
export const marketQuery = (chainId: number, id: string, usdc: boolean) => {
  const profile = ORDER_BOOKS.find(b => b.id === id);
  const address = profile && usdc !== ORDER_BOOK_USDC ? bookAddress(chainId, profile, usdc) : undefined;
  return address ? `?market=${id}&book=${address}` : `?market=${id}`;
};
