/**
 * DeFiLlama price API integration.
 * Fetches historical and current token prices in USD.
 * Free, no API key, supports any token with DEX liquidity.
 */

/** Map internal chain names to DeFiLlama chain identifiers. */
const CHAIN_TO_LLAMA: Record<string, string> = {
  ethereum: "ethereum",
  base: "base",
  mainnet: "ethereum",
  sepolia: "ethereum", // Sepolia tokens map to mainnet equivalents
  hardhat: "",         // Local testnet — no price available
};

/** In-memory cache keyed by coinId + 5-minute time bucket to avoid redundant API calls. */
const priceCache = new Map<string, { price: number }>();

/**
 * Fetch the USD price of a token at a given timestamp via DeFiLlama.
 * Returns 0 if the price is unavailable (unsupported chain, unknown token, API error).
 */
export async function fetchTokenPrice(
  chain: string,
  tokenAddress: string,
  timestamp: number,
): Promise<number> {
  const llamaChain = CHAIN_TO_LLAMA[chain];
  if (!llamaChain) return chain === "hardhat" ? 1.0 : 0; // Mock $1 for hardhat, 0 for unknown chains

  const coinId = `${llamaChain}:${tokenAddress.toLowerCase()}`;
  // Bucket timestamp to 5-minute windows so nearby events share the same cache entry
  const timeBucket = Math.floor(timestamp / 300) * 300;
  const cacheKey = `${coinId}:${timeBucket}`;

  // Check in-memory cache
  const cached = priceCache.get(cacheKey);
  if (cached) {
    return cached.price;
  }

  try {
    const url = `https://coins.llama.fi/prices/historical/${timestamp}/${coinId}`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000); // 10s timeout

    const resp = await fetch(url, { signal: controller.signal });
    clearTimeout(timeout);

    if (!resp.ok) return 0;

    const data: any = await resp.json();
    const price = data?.coins?.[coinId]?.price ?? 0;

    // Cache the result keyed by time bucket
    priceCache.set(cacheKey, { price });

    return price;
  } catch {
    return 0; // Network error, timeout, etc.
  }
}

/**
 * Convert a raw token amount (bigint in token decimals) to USD.
 * Returns a floating-point USD value.
 */
export function toUsd(rawAmount: bigint, decimals: number, priceUsd: number): number {
  if (priceUsd === 0) return 0;
  // Use bigint division to avoid Number precision loss for 18-decimal tokens.
  // Scale price to 8 decimal places of precision before converting.
  const PRICE_SCALE = 100_000_000n;
  const scaledPrice = BigInt(Math.round(priceUsd * Number(PRICE_SCALE)));
  const usdScaled = (rawAmount * scaledPrice) / (10n ** BigInt(decimals));
  return Number(usdScaled) / Number(PRICE_SCALE);
}
