import { useState } from "react";
import Image from "next/image";
import { ApprovalProgress } from "./ApprovalProgress";
import { useBookWrite } from "./useBookWrite";
import { type ScheduledBook, useBookSchedules } from "./useOrderBook";
import { parseUnits, zeroAddress } from "viem";
import { useAccount, useReadContracts } from "wagmi";
import { ConnectGate } from "~~/components/ConnectGate";
import { LocaleNumberInput } from "~~/components/ui/LocaleNumberInput";
import { RATE_ORDER_BOOK_ABI } from "~~/contracts/rateOrderBookAbi";
import MARKET_IMAGES from "~~/utils/marketImgs";
import { type BookProfile, bookAddress, listedBooks } from "~~/utils/orderBooks";
import { bookApproval, formatUsdc, seriesExpiry } from "~~/utils/rateOrderBook";
import { useAllowanceGate } from "~~/utils/swapMarkets";

type Tab = "deposit" | "withdraw";

/** The other books' figures change only when the account uses them, so they poll slowly. */
const REFRESH_MS = 15_000;

/** One book's collateral in its current series (`expiry`, once its schedule is read). `free` (what a withdrawal
 *  may take) is the deposit less the margin; `depositRoom` is what the book's deposit cap has left. */
type BookCollateral = {
  profile: BookProfile;
  address: string | undefined;
  expiry: number | undefined;
  deposited: bigint;
  used: bigint;
  free: bigint;
  depositRoom: bigint | undefined;
};

/**
 * The account's collateral in each book's current series, and deposits and withdrawals for the one
 * picked in the list (the open book until another is picked). A retired book is withdraw-only and is
 * listed only while it holds collateral, or when it is the open book. The other books are those on the
 * open book's collateral (`usdc`), so the token, wallet balance and totals are one token's.
 */
export const AccountCard = ({ data, usdc }: { data: ScheduledBook; usdc: boolean }) => {
  const { address } = useAccount();
  const { profile: current, chainId } = data;
  const [picked, setPicked] = useState<string>();
  // Follows the page: opening another book picks it here too.
  const [shownFor, setShownFor] = useState(current.id);
  if (shownFor !== current.id) {
    setShownFor(current.id);
    setPicked(undefined);
  }
  const [tab, setTab] = useState<Tab>("deposit");
  const [amount, setAmount] = useState("");

  const { books, refetch } = useBookCollaterals(data, address, usdc);
  const listed = books.filter(b => !b.profile.retired || b.profile.id === current.id || b.deposited > 0n);
  const selected = listed.find(b => b.profile.id === (picked ?? current.id)) ?? listed[0];
  const withdrawOnly = !!selected?.profile.retired;
  const activeTab: Tab = withdrawOnly ? "withdraw" : tab;

  const txAnalytics = { product: "orderbook", market: selected?.profile.title };
  const { send, pending } = useBookWrite(
    selected?.address,
    chainId,
    () => {
      refetch();
      data.refetch();
    },
    txAnalytics,
  );

  let value = 0n;
  try {
    value = parseUnits(amount || "0", 6);
  } catch {
    value = 0n;
  }

  const { isAllowanceLoaded, requiresApproval, approveMax, isApproving, isConfirmingApproval } = useAllowanceGate(
    data.collateralToken,
    address,
    selected?.address,
    chainId,
    activeTab === "deposit" ? value : undefined,
    txAnalytics,
    bookApproval(value),
  );

  const max = activeTab === "deposit" ? (data.walletUsdc ?? 0n) : (selected?.free ?? 0n);
  const blocker = !selected?.address
    ? "Not deployed on this network"
    : selected.expiry === undefined
      ? "Loading the book..."
      : value === 0n
        ? "Enter an amount"
        : value > max
          ? activeTab === "deposit"
            ? "More than your wallet balance"
            : "More than your free collateral"
          : activeTab === "deposit" && selected.depositRoom !== undefined && value > selected.depositRoom
            ? `Deposit cap: ${formatUsdc(selected.depositRoom)} USDC left`
            : null;

  const submit = async () => {
    if (selected?.expiry === undefined) return;
    const expiry = BigInt(selected.expiry);
    if (activeTab === "deposit") {
      if (requiresApproval) {
        await approveMax();
        return;
      }
      await send("collateral", "deposit", [expiry, value], { action: "deposit" });
    } else {
      await send("collateral", "withdraw", [expiry, value, address], { action: "withdraw" });
    }
    setAmount("");
  };

  // The collateral goes to the order book's series, never to the protocol whose rate it trades.
  const label =
    activeTab === "deposit" ? (requiresApproval ? "Approve USDC" : "Deposit to market") : "Withdraw from market";
  const total = (key: "deposited" | "used") => listed.reduce((sum, b) => sum + b[key], 0n);

  return (
    <div className="card bg-base-200 border border-base-content/10">
      <div className="card-body p-5 gap-4">
        <div className="flex items-baseline justify-between gap-4">
          <h2 className="text-xl m-0">Your USDC</h2>
          <span className="tabular-nums text-sm">
            <span className="text-base-content/60">Wallet</span> {formatUsdc(data.walletUsdc ?? 0n)}{" "}
            <span className="text-base-content/60">USDC</span>
          </span>
        </div>

        <div className="overflow-x-auto -mx-2">
          <table className="table table-sm tabular-nums" aria-label="Collateral in each book's current series">
            <thead>
              <tr>
                <th>Book</th>
                <th className="cell-num">Deposited</th>
                <th className="cell-num">Margin</th>
              </tr>
            </thead>
            <tbody>
              {listed.map(b => {
                const active = b.profile.id === selected?.profile.id;
                const pick = () => setPicked(b.profile.id);
                const image = MARKET_IMAGES[b.profile.protocol];
                return (
                  <tr
                    key={b.profile.id}
                    aria-current={active || undefined}
                    tabIndex={active ? undefined : 0}
                    onClick={pick}
                    onKeyDown={e => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        pick();
                      }
                    }}
                    className={
                      active
                        ? "cursor-default [&>td]:bg-primary/[0.06]! [&>td:first-child]:shadow-[inset_3px_0_0_var(--color-primary)]"
                        : "row-link cursor-pointer focus-visible:outline-2 focus-visible:outline-primary"
                    }
                  >
                    <td title={b.profile.title}>
                      <div className="flex items-center gap-1.5">
                        {image && <Image src={image} alt="" width={16} height={16} className="shrink-0 rounded" />}
                        <span>{b.profile.short}</span>
                        {b.profile.retired && <span className="badge badge-xs badge-ghost">Retired</span>}
                      </div>
                    </td>
                    <td className="cell-num">{formatUsdc(b.deposited)}</td>
                    <td className="cell-num">{formatUsdc(b.used)}</td>
                  </tr>
                );
              })}
            </tbody>
            {listed.length > 1 && (
              <tfoot>
                <tr>
                  <td>Total</td>
                  <td className="cell-num">{formatUsdc(total("deposited"))}</td>
                  <td className="cell-num">{formatUsdc(total("used"))}</td>
                </tr>
              </tfoot>
            )}
          </table>
        </div>

        {!withdrawOnly && (
          <div className="join w-full">
            {(["deposit", "withdraw"] as const).map(t => (
              <button
                key={t}
                type="button"
                className={`btn btn-sm join-item flex-1 max-lg:min-h-11! ${activeTab === t ? "btn-primary" : "btn-outline"}`}
                onClick={() => setTab(t)}
              >
                {t === "deposit" ? "Deposit" : "Withdraw"}
              </button>
            ))}
          </div>
        )}
        <div className="flex gap-2">
          <LocaleNumberInput
            className="input input-bordered w-full tabular-nums"
            value={amount}
            onValueChange={setAmount}
            maxDecimals={6}
            placeholder="0.00"
          />
          <button
            type="button"
            className="btn btn-outline max-lg:min-h-11!"
            onClick={() => setAmount((Number(max) / 1e6).toString())}
          >
            Max
          </button>
        </div>
        <ConnectGate className="btn btn-primary w-full max-lg:min-h-11!">
          {() => (
            <button
              type="button"
              className="btn btn-primary w-full max-lg:min-h-11!"
              disabled={!!blocker || !!pending || isApproving || (activeTab === "deposit" && !isAllowanceLoaded)}
              onClick={submit}
            >
              {isApproving ? (
                <ApprovalProgress confirming={isConfirmingApproval} />
              ) : pending === "collateral" ? (
                <span className="loading loading-spinner loading-sm" />
              ) : (
                (blocker ?? label)
              )}
            </button>
          )}
        </ConnectGate>
      </div>
    </div>
  );
};

/**
 * Each listed book's collateral in its current series, which differs between a daily and a weekly book. The open
 * book's row comes from the page's live reads, so a trade shows at once; the others are read here, once their
 * schedules are.
 */
const useBookCollaterals = (data: ScheduledBook, address: string | undefined, usdc: boolean) => {
  const { profile: current, chainId, now, series, account, index, math } = data;
  const books = listedBooks(chainId, current, usdc).map(profile => ({
    profile,
    address: profile.id === current.id ? data.book : bookAddress(chainId, profile, usdc),
  }));
  const others = books.filter(b => b.profile.id !== current.id && b.address);
  const { schedules } = useBookSchedules(
    chainId,
    others.map(b => b.address!),
  );
  const expiryOf = (b: (typeof books)[number]) => {
    if (b.profile.id === current.id) return data.expiry;
    const schedule = b.address ? schedules?.get(b.address.toLowerCase()) : undefined;
    return schedule && seriesExpiry(now, schedule);
  };
  const who = address ?? zeroAddress;
  const { data: reads, refetch } = useReadContracts({
    contracts: others.flatMap(b => {
      const c = { address: b.address!, abi: RATE_ORDER_BOOK_ABI, chainId } as const;
      const exp = BigInt(expiryOf(b) ?? 0);
      return [
        { ...c, functionName: "getAccount", args: [exp, who] },
        { ...c, functionName: "marginUsed", args: [exp, who] },
        { ...c, functionName: "maxTotalCollateral" },
        { ...c, functionName: "totalCollateral" },
      ] as const;
    }),
    query: { enabled: others.length > 0 && schedules !== undefined, refetchInterval: REFRESH_MS },
  });

  const row = (
    profile: BookProfile,
    bookAddr: string | undefined,
    expiry: number | undefined,
    deposited: bigint,
    used: bigint,
    room?: bigint,
  ) => ({
    profile,
    address: bookAddr,
    expiry,
    deposited,
    used,
    free: deposited > used ? deposited - used : 0n,
    depositRoom: room,
  });

  const result: BookCollateral[] = books.map(b => {
    if (b.profile.id === current.id) {
      // What the account must hold: its position with any of its resting orders filled.
      const used =
        series && account && index !== undefined && math
          ? math.marginUsed(
              account.fixedCash,
              account.indexUnits,
              series,
              index,
              account.restingLossLo,
              account.restingLossHi,
            )
          : 0n;
      return row(b.profile, b.address, data.expiry, account?.collateral ?? 0n, used, data.depositRoom);
    }
    const i = others.findIndex(o => o.profile.id === b.profile.id);
    if (i < 0 || !reads) return row(b.profile, b.address, expiryOf(b), 0n, 0n);
    const [acct, used, cap, totalHeld] = reads.slice(i * 4, i * 4 + 4).map(r => r.result);
    const deposited = (acct as { collateral: bigint } | undefined)?.collateral ?? 0n;
    const room =
      cap === undefined || totalHeld === undefined
        ? undefined
        : (cap as bigint) > (totalHeld as bigint)
          ? (cap as bigint) - (totalHeld as bigint)
          : 0n;
    return row(b.profile, b.address, expiryOf(b), deposited, (used as bigint | undefined) ?? 0n, room);
  });

  return { books: result, refetch: () => void refetch() };
};
