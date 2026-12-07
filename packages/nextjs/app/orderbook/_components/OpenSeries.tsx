import { useBookWrite } from "./useBookWrite";
import type { ScheduledBook } from "./useOrderBook";
import { BaseError, ContractFunctionRevertedError } from "viem";
import { useSimulateContract } from "wagmi";
import { RATE_ORDER_BOOK_ABI } from "~~/contracts/rateOrderBookAbi";

const revertName = (error: unknown) =>
  error instanceof BaseError
    ? (error.walk(e => e instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null)?.data
        ?.errorName
    : undefined;

/**
 * A testnet book has no keeper: whoever visits opens the day's series (openSeries is permissionless). After a
 * lull of more than 48h no checkpoint is left to centre a band on, so the button records one instead (poke),
 * and the series can open 12h later.
 */
export const OpenSeries = ({ data }: { data: ScheduledBook }) => {
  const { book, chainId, expiry, profile, refetch } = data;
  const { error, refetch: resimulate } = useSimulateContract({
    address: book as `0x${string}` | undefined,
    abi: RATE_ORDER_BOOK_ABI,
    functionName: "openSeries",
    args: [BigInt(expiry)],
    chainId,
    query: { enabled: !!book, refetchInterval: 15_000 },
  });
  const { send, pending } = useBookWrite(
    book,
    chainId,
    () => {
      refetch();
      void resimulate();
    },
    { product: "orderbook", market: profile.title },
  );

  const reason = revertName(error);
  if (reason === "NoBandCheckpoint") {
    return (
      <div className="flex flex-col items-center gap-2">
        <p className="text-sm text-base-content/60">
          Nobody has opened a series for over two days. Record the rate now, and the series can open 12 hours later.
        </p>
        <button
          className="btn btn-outline"
          disabled={!!pending}
          onClick={() => send("poke", "poke", [], { action: "poke" })}
        >
          {pending === "poke" ? <span className="loading loading-spinner loading-sm" /> : "Record the rate"}
        </button>
      </div>
    );
  }
  return (
    <div className="flex flex-col items-center gap-2">
      <button
        className="btn btn-primary"
        disabled={!!pending || !!error}
        onClick={() => send("open", "openSeries", [BigInt(expiry)], { action: "open_series" })}
      >
        {pending === "open" ? <span className="loading loading-spinner loading-sm" /> : "Open this series"}
      </button>
      {error && <p className="text-sm text-base-content/60">It can&apos;t open yet{reason ? ` (${reason})` : ""}.</p>}
    </div>
  );
};
