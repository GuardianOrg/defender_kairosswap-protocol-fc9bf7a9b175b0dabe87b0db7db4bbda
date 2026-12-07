import { bookSide, useBookWrite } from "./useBookWrite";
import { OrderBookData } from "./useOrderBook";
import { Side, formatLocalTime, formatRate, formatUsdc } from "~~/utils/rateOrderBook";

export const OpenOrdersCard = ({ data }: { data: OrderBookData }) => {
  const { send, pending } = useBookWrite(data.book, data.chainId, data.refetch, {
    product: "orderbook",
    market: data.profile.title,
  });
  const orders = data.myOrders;
  if (!data.connected || orders.length === 0) return null;

  return (
    <div className="card bg-base-200 border border-base-content/10">
      <div className="card-body p-5 gap-3">
        <div className="flex items-center justify-between">
          <h2 className="text-xl m-0">Your orders</h2>
          <button
            type="button"
            className="btn btn-xs btn-outline max-lg:min-h-11!"
            disabled={!!pending}
            onClick={() => send("cancel-all", "cancel", [orders.map(o => o.id)], { action: "cancel_order" })}
          >
            Cancel all
          </button>
        </div>
        <div className="overflow-x-auto">
          <table className="table table-sm tabular-nums">
            <thead>
              <tr className="text-[11px] uppercase tracking-wider text-base-content/50">
                <th>Side</th>
                <th>Rate</th>
                <th className="text-right">Remaining</th>
                <th className="text-right">Worst case</th>
                <th className="text-right">Expires</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {orders.map(o => (
                <tr key={o.id.toString()}>
                  <td className="font-sans">{o.side === Side.PAY_FIXED ? "Pay fixed" : "Receive fixed"}</td>
                  <td>{data.math ? formatRate(data.math.tickRate(o.tick)) : "—"}</td>
                  <td className="text-right">{formatUsdc(o.remaining, 0)}</td>
                  {/* The order alone, filled: what it adds to your margin can be less (see the ticket). */}
                  <td className="text-right">{formatUsdc(o.lossLo > o.lossHi ? o.lossLo : o.lossHi)}</td>
                  <td className="text-right">
                    {o.goodTill === 0n
                      ? "Series end"
                      : BigInt(data.now) > o.goodTill
                        ? "Expired"
                        : formatLocalTime(Number(o.goodTill))}
                  </td>
                  <td className="text-right">
                    <button
                      type="button"
                      className="btn btn-ghost btn-xs"
                      disabled={!!pending}
                      onClick={() =>
                        send(`cancel-${o.id}`, "cancel", [[o.id]], { action: "cancel_order", side: bookSide(o.side) })
                      }
                    >
                      {pending === `cancel-${o.id}` ? (
                        <span className="loading loading-spinner loading-xs" />
                      ) : (
                        "Cancel"
                      )}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
