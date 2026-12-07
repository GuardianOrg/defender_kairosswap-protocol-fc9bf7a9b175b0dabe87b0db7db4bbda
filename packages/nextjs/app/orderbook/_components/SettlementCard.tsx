import { Fragment, useState } from "react";
import { type Roll, RollModal } from "./RollModal";
import { bookBlocker } from "./TradeTicket";
import { useBookWrite } from "./useBookWrite";
import { type ScheduledBook, useBookSeries } from "./useOrderBook";
import { type Hex, encodeFunctionData, zeroAddress } from "viem";
import { useAccount, useReadContracts } from "wagmi";
import { ConnectGate } from "~~/components/ConnectGate";
import { RATE_ORDER_BOOK_ABI } from "~~/contracts/rateOrderBookAbi";
import { bookFlag } from "~~/utils/orderBooks";
import {
  Account,
  Side,
  accountHolds,
  claimablePayouts,
  endedExpiries,
  formatLocal,
  formatSignedUsdc,
  formatUsdc,
  payoff,
} from "~~/utils/rateOrderBook";

export const SCAN_REFRESH_MS = 15_000;

/**
 * The ended series, newest first, where the connected account still has collateral or a position, settled or
 * not: what a settlement card shows itself for. `claimable` is those finalized with a payout to claim, and its
 * amount. `loaded` once the accounts have been read.
 */
export const useUnclaimedSeries = (data: ScheduledBook) => {
  const { address } = useAccount();
  const { book, chainId, expiry, prevExpiry } = data;
  const spacing = prevExpiry === undefined ? undefined : expiry - prevExpiry;
  const ended = spacing === undefined ? [] : endedExpiries(expiry, spacing);
  const { series, refetch: refetchSeries } = useBookSeries(
    data.profile.kind,
    book,
    chainId,
    ended,
    !!address && ended.length > 0,
  );
  const { data: accounts, refetch: refetchAccounts } = useReadContracts({
    allowFailure: false,
    contracts: ended.map(
      e =>
        ({
          address: book ?? zeroAddress,
          abi: RATE_ORDER_BOOK_ABI,
          functionName: "getAccount",
          args: [BigInt(e), address ?? zeroAddress],
          chainId,
        }) as const,
    ),
    query: { enabled: !!book && !!address && ended.length > 0, refetchInterval: SCAN_REFRESH_MS },
  });
  const unclaimed = ended.filter((_, i) => {
    const a = accounts?.[i] as Account | undefined;
    return !!a && !a.claimed && accountHolds(a);
  });
  const claimable = claimablePayouts(ended, accounts as Account[] | undefined, series);
  // The unclaimed series with their reads, once both are in.
  const rows = ended.flatMap((expiry, i) => {
    const account = accounts?.[i] as Account | undefined;
    const s = series?.[i];
    return account && s && s.openedAt !== 0n && !account.claimed && accountHolds(account)
      ? [{ expiry, series: s, account }]
      : [];
  });
  const refetch = () => {
    refetchSeries();
    void refetchAccounts();
  };
  return { unclaimed, claimable, rows, loaded: accounts !== undefined, refetch };
};

/**
 * One card for every recently ended series the account has something in, newest first, whether or not a series
 * is open now: each finalized (anyone can), then all claimed to the wallet in one transaction, or rolled into the
 * open series (RollModal). `rollTo` is the open series a claim can roll into, if one is.
 */
export const SettlementCard = ({
  data,
  isLocalFork,
  rollTo,
}: {
  data: ScheduledBook;
  isLocalFork: boolean;
  rollTo: number | undefined;
}) => {
  const { address } = useAccount();
  const { rows, refetch } = useUnclaimedSeries(data);
  const { book, profile, now } = data;
  const { send, pending } = useBookWrite(
    book,
    data.chainId,
    () => {
      refetch();
      // A roll credits the open series.
      data.refetch();
    },
    { product: "orderbook", market: profile.title },
  );
  const [roll, setRoll] = useState<Roll | null>(null);
  if (!book) return null;
  // The modal outlives the rows it rolls: they read as claimed once its transaction lands.
  const rollModal = roll && <RollModal data={data} roll={roll} onClose={() => setRoll(null)} onDone={refetch} />;
  if (rows.length === 0) return rollModal;

  const resultOf = (r: (typeof rows)[number]) =>
    payoff(r.account.fixedCash, r.account.indexUnits, r.series.settlementIndex);
  // Those paying nothing too, so a claim clears every finalized series.
  const finalized = rows.filter(r => r.series.finalized);
  const total = finalized.reduce((sum, r) => sum + r.account.collateral + resultOf(r), 0n);
  const batch = (call: (expiry: bigint) => Hex) => [finalized.map(r => call(BigInt(r.expiry)))];
  const claimAll = () =>
    address &&
    send(
      "claim",
      "multicall",
      batch(e => encodeFunctionData({ abi: RATE_ORDER_BOOK_ABI, functionName: "claim", args: [e, address] })),
      { action: "claim" },
    );
  // A roll trades, so it waits while the book can't take an order on either side.
  const rollBlocked = bookBlocker(data, [Side.PAY_FIXED, Side.RECEIVE_FIXED]);
  const openRoll = () =>
    setRoll({
      expiries: finalized.map(r => r.expiry),
      amount: total,
      units: finalized.find(r => r.account.indexUnits !== 0n)?.account.indexUnits ?? 0n,
    });
  const label = "text-[11px] uppercase tracking-wider text-base-content/50 font-sans";

  return (
    <>
      {rollModal}
      <div className="card bg-base-200 border border-primary/30">
        <div className="card-body p-5 gap-3">
          <h2 className="text-xl m-0">{rows.length === 1 ? "Series ended" : "Ended series"}</h2>

          <div className="grid grid-cols-[1fr_auto_auto] items-baseline gap-x-4 gap-y-2 tabular-nums text-sm">
            <div className={label}>Ended</div>
            <div className={`${label} text-right`}>Result</div>
            <div className={`${label} text-right`}>You receive</div>
            {rows.map(r => {
              if (!r.series.finalized)
                return (
                  <Fragment key={r.expiry}>
                    <div className="text-xs text-base-content/70">{formatLocal(r.expiry)}</div>
                    <div className="col-span-2 justify-self-end">
                      <ConnectGate className="btn btn-outline btn-xs">
                        {() => (
                          <button
                            type="button"
                            className="btn btn-outline btn-xs"
                            disabled={!!pending || now < r.expiry}
                            onClick={() =>
                              send(`finalize-${r.expiry}`, "finalize", [BigInt(r.expiry)], { action: "finalize" })
                            }
                          >
                            {pending === `finalize-${r.expiry}` ? (
                              <span className="loading loading-spinner loading-xs" />
                            ) : (
                              "Finalize"
                            )}
                          </button>
                        )}
                      </ConnectGate>
                    </div>
                  </Fragment>
                );
              const result = resultOf(r);
              return (
                <Fragment key={r.expiry}>
                  <div className="text-xs text-base-content/70">{formatLocal(r.expiry)}</div>
                  <div className={`text-right ${result > 0n ? "text-success" : ""}`}>{formatSignedUsdc(result)}</div>
                  <div className="text-right">{formatUsdc(r.account.collateral + result)}</div>
                </Fragment>
              );
            })}
          </div>

          {rows.some(r => !r.series.finalized) && (
            <>
              <p className="text-sm text-base-content/70 m-0">
                {profile.kind === "funding"
                  ? `Finalizing reads the funding total at the expiry hour from the feed. Anyone can do it once ${profile.venue}'s settlement for that hour is reported.`
                  : `Finalizing reads ${profile.venue}'s index now and works out its value at expiry. Anyone can do it; the sooner after expiry, the more exact the result.`}
              </p>
              {isLocalFork && (
                <p className="text-xs text-base-content/60 m-0">
                  Local fork:{" "}
                  <code className="font-mono">npx hardhat orderbook-settle{bookFlag(profile)} --network localhost</code>{" "}
                  jumps to expiry and finalizes.
                </p>
              )}
            </>
          )}

          {finalized.length > 0 && (
            <ConnectGate className="btn btn-primary w-full max-lg:min-h-11!">
              {() => (
                <div className="flex flex-col gap-2">
                  <button
                    type="button"
                    className="btn btn-primary w-full max-lg:min-h-11!"
                    disabled={!!pending}
                    onClick={claimAll}
                  >
                    {pending === "claim" ? (
                      <span className="loading loading-spinner loading-sm" />
                    ) : (
                      `Claim ${formatUsdc(total)} USDC`
                    )}
                  </button>
                  {rollTo !== undefined && (
                    <button
                      type="button"
                      className="btn btn-outline w-full max-lg:min-h-11!"
                      disabled={!!pending || rollBlocked !== undefined}
                      title={rollBlocked}
                      onClick={openRoll}
                    >
                      Roll into current series
                    </button>
                  )}
                </div>
              )}
            </ConnectGate>
          )}
        </div>
      </div>
    </>
  );
};
