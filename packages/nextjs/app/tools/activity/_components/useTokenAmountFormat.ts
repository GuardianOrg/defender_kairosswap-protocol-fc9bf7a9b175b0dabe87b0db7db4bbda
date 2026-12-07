import { useCallback } from "react";
import { formatUnits } from "viem";
import { useTokenPricesUsd } from "~~/hooks/useIndexer";
import { useSwapTokenSymbols } from "~~/hooks/useSwapTokenSymbols";

/** Formats raw amounts of `tokens` (swap tokens on `chain`) as "1,234.56 USDC"; "--" until the decimals load. */
export const useTokenAmountFormat = (chain: string | undefined, tokens: readonly string[]) => {
  const { decimalsByToken } = useTokenPricesUsd(chain);
  const symbols = useSwapTokenSymbols([...tokens]);
  return useCallback(
    (raw: string | bigint, token: string | undefined) => {
      const decimals = token ? decimalsByToken.get(token.toLowerCase()) : undefined;
      if (decimals === undefined) return "--";
      const formatted = Number(formatUnits(BigInt(raw), decimals)).toLocaleString(undefined, {
        maximumFractionDigits: 2,
      });
      const symbol = symbols[token!.toLowerCase()];
      return symbol ? `${formatted} ${symbol}` : formatted;
    },
    [decimalsByToken, symbols],
  );
};
