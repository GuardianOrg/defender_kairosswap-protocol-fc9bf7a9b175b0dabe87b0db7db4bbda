import fs from "fs";
import path from "path";

/**
 * The books the maker knows: each one's hardhat-deploy record, whether its index is cumulative or funding, and
 * the rate it tracks (the 7-day books track the daily ones').
 */
export const BOOKS = {
  aave: { deployment: "RateOrderBook", kind: "cumulative", source: "aave" },
  compound: { deployment: "RateOrderBook_compound_usdc_borrow", kind: "cumulative", source: "compound" },
  aave7d: { deployment: "RateOrderBook_aave_usdc_borrow_7d", kind: "cumulative", source: "aave" },
  compound7d: { deployment: "RateOrderBook_compound_usdc_borrow_7d", kind: "cumulative", source: "compound" },
  funding: { deployment: "FundingRateOrderBook_hl_btc", kind: "funding", source: "funding" },
  ethfunding: { deployment: "FundingRateOrderBook_hl_eth", kind: "funding", source: "ethfunding" },
} as const;
export type BookName = keyof typeof BOOKS;

/** The real-USDC books are each book's record plus this (packages/hardhat's RATE_ORDER_BOOK_COLLATERAL=usdc). */
export const USDC_DEPLOYMENT_SUFFIX = "_usdc";

/** A deployed book: its address, its ABI, and the block it was deployed in (where its events start). */
export type BookDeployment = { name: BookName; address: string; abi: any[]; deployedAt: number };

export function bookName(arg?: string): BookName {
  const name = (arg || "aave").toLowerCase();
  if (!(name in BOOKS)) throw new Error(`book must be one of ${Object.keys(BOOKS).join(", ")}, got "${name}"`);
  return name as BookName;
}

/**
 * The books' deployments from a hardhat-deploy folder (packages/hardhat/deployments/<network>), the
 * real-USDC ones with `usdc`. A book with no record there is left out.
 */
export function readDeployments(dir: string, usdc: boolean, names: BookName[]): BookDeployment[] {
  return names.flatMap(name => {
    const file = path.join(dir, `${BOOKS[name].deployment}${usdc ? USDC_DEPLOYMENT_SUFFIX : ""}.json`);
    if (!fs.existsSync(file)) return [];
    const record = JSON.parse(fs.readFileSync(file, "utf8"));
    return [{ name, address: record.address, abi: record.abi, deployedAt: record.receipt?.blockNumber ?? 0 }];
  });
}

/** A revert's custom error name, or the message when there is none. */
export function revertReason(error: any): string {
  const message = String(error?.shortMessage ?? error?.message ?? error);
  const name = error?.revert?.name ?? message.match(/custom error '(\w+)/)?.[1];
  if (name) return name;
  // An error the calling contract's ABI doesn't know: its selector says whose it is.
  const data = error?.data;
  return typeof data === "string" && data.length >= 10 ? `${message} [${data.slice(0, 10)}]` : message;
}
