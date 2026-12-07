import { safeOn } from "../../lib/safeOn";
import { MIN_SHARE_PRICE_WAD, RULE_FLAGS } from "../config";
import { sendStressAlert } from "../notify";
import { withErrorLogging } from "../helpers";

/** Share price has hit the configured min floor — pool has taken heavy losses.
 *  Hooks into both CollateralSupplied and CollateralTokenWithdrawn since both emit sharePrice. */
export function registerSharePriceFloor(contractName: string, chain: string) {
  if (!RULE_FLAGS.sharePriceFloor) return;

  const check = async (eventSrc: string, event: any, context: any) => {
    // Older SwapCore ABIs (e.g. Base) emit CollateralSupplied / CollateralTokenWithdrawn
    // without a sharePrice field. The event name matches the ABI so safeOn registers,
    // but args.sharePrice is undefined — bail before BigInt panics.
    if (event.args.sharePrice === undefined) return;
    const sharePrice = BigInt(event.args.sharePrice);
    if (sharePrice > MIN_SHARE_PRICE_WAD) return;
    const marketId = event.args.marketId;
    const timestamp = Number(event.block.timestamp);
    const eventType = "sharePriceFloor";
    await sendStressAlert(context, {
      chain,
      eventType,
      title: "Share Price Hit Floor",
      severity: "critical",
      marketId,
      facts: [
        ["Market", marketId],
        ["Share Price", `${sharePrice} (floor ${MIN_SHARE_PRICE_WAD})`],
        ["Observed On", eventSrc],
      ],
      blockNumber: event.block.number,
      logIndex: event.log.logIndex ?? 0,
      timestamp,
      details: { sharePrice: sharePrice.toString(), source: eventSrc },
    });
  };

  safeOn(
    `${contractName}:CollateralSupplied`,
    withErrorLogging(`stress:${contractName}:CollateralSupplied:sharePriceFloor`, async ({ event, context }: any) => {
      await check("CollateralSupplied", event, context);
    }),
    "detector",
  );

  safeOn(
    `${contractName}:CollateralTokenWithdrawn`,
    withErrorLogging(`stress:${contractName}:CollateralTokenWithdrawn:sharePriceFloor`, async ({ event, context }: any) => {
      await check("CollateralTokenWithdrawn", event, context);
    }),
    "detector",
  );
}
