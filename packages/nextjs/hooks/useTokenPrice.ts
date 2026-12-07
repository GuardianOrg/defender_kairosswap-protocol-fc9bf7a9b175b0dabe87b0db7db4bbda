import { useCallback, useEffect, useState } from "react";

/** DeFiLlama chain identifiers. */
const CHAIN_TO_LLAMA: Record<string, string> = {
  ethereum: "ethereum",
  base: "base",
  sepolia: "ethereum",
  hardhat: "",
};

interface TokenPriceResult {
  price: number;
  isLoading: boolean;
  error: Error | null;
}

/** Cache prices in memory for 60 seconds to avoid redundant API calls. */
const priceCache = new Map<string, { price: number; fetchedAt: number }>();
const CACHE_TTL_MS = 60_000;

/**
 * Fetches the current USD price for a token via DeFiLlama.
 * Used for live stock metric conversion (OI, TVL, locked collateral).
 */
export function useTokenPrice(chain: string, tokenAddress: string | undefined): TokenPriceResult {
  const [price, setPrice] = useState(0);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  const llamaChain = CHAIN_TO_LLAMA[chain.toLowerCase()] ?? "";
  const coinId = tokenAddress ? `${llamaChain}:${tokenAddress.toLowerCase()}` : "";

  const fetchPrice = useCallback(async () => {
    if (!coinId || !llamaChain) {
      setPrice(0);
      return;
    }

    // Check cache
    const cached = priceCache.get(coinId);
    if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
      setPrice(cached.price);
      return;
    }

    setIsLoading(true);
    setError(null);

    try {
      const resp = await fetch(`https://coins.llama.fi/prices/current/${coinId}`);
      if (!resp.ok) throw new Error(`DeFiLlama ${resp.status}`);

      const data = await resp.json();
      const p = data?.coins?.[coinId]?.price ?? 0;

      priceCache.set(coinId, { price: p, fetchedAt: Date.now() });
      setPrice(p);
    } catch (e) {
      setError(e as Error);
      setPrice(0);
    } finally {
      setIsLoading(false);
    }
  }, [coinId, llamaChain]);

  useEffect(() => {
    fetchPrice();
  }, [fetchPrice]);

  return { price, isLoading, error };
}

/**
 * Batch variant: fetches prices for multiple tokens at once.
 * DeFiLlama supports comma-separated coin IDs in a single request.
 */
export function useTokenPrices(chain: string, tokenAddresses: string[]): Record<string, number> {
  const [prices, setPrices] = useState<Record<string, number>>({});

  const llamaChain = CHAIN_TO_LLAMA[chain.toLowerCase()] ?? "";
  const coinIds = tokenAddresses.filter(Boolean).map(addr => `${llamaChain}:${addr.toLowerCase()}`);
  const key = coinIds.join(",");

  const fetchPrices = useCallback(async () => {
    if (!key || !llamaChain) return;

    // Check if all are cached
    const result: Record<string, number> = {};
    let allCached = true;
    for (const id of coinIds) {
      const cached = priceCache.get(id);
      if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
        result[id.split(":")[1]] = cached.price;
      } else {
        allCached = false;
        break;
      }
    }
    if (allCached) {
      setPrices(result);
      return;
    }

    try {
      const resp = await fetch(`https://coins.llama.fi/prices/current/${key}`);
      if (!resp.ok) return;

      const data = await resp.json();
      const newPrices: Record<string, number> = {};
      for (const id of coinIds) {
        const p = data?.coins?.[id]?.price ?? 0;
        priceCache.set(id, { price: p, fetchedAt: Date.now() });
        newPrices[id.split(":")[1]] = p;
      }
      setPrices(newPrices);
    } catch {
      // Silently fail — prices stay at 0
    }
  }, [key, llamaChain]);

  useEffect(() => {
    fetchPrices();
  }, [fetchPrices]);

  return prices;
}
