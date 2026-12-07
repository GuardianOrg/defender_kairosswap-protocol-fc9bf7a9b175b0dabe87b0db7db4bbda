/**
 * Which order books the deploy script (deploy/rateorderbook) and the orderbook-* tasks work on, shared so
 * they always agree. RATE_ORDER_BOOK_COLLATERAL=usdc: the real-USDC books, deployed under each book's
 * name plus USDC_DEPLOYMENT_SUFFIX at the launch collateral cap. Unset or `kusd`: the test books (kUSD on
 * Base, USDC on a fork) under the plain names. The app shows the real-USDC books on every deployed build
 * (prod, dev, previews) and the test books on a local one (NEXT_PUBLIC_ENV=localhost).
 */
export const USDC_DEPLOYMENT_SUFFIX = "_usdc";

export function realUsdcBooks(): boolean {
  const value = (process.env.RATE_ORDER_BOOK_COLLATERAL ?? "").trim().toLowerCase();
  if (value === "usdc") return true;
  if (value === "" || value === "kusd") return false;
  throw new Error(`RATE_ORDER_BOOK_COLLATERAL must be usdc or kusd, got "${process.env.RATE_ORDER_BOOK_COLLATERAL}"`);
}

/** A book's deployment name for the collateral RATE_ORDER_BOOK_COLLATERAL selects. */
export const bookDeploymentName = (name: string) => (realUsdcBooks() ? `${name}${USDC_DEPLOYMENT_SUFFIX}` : name);
