import schema from "ponder:schema";
import { and, desc, eq, ne } from "ponder";
import { isWatchedMarket } from "../../../watchlist";
import { safeOn } from "../../lib/safeOn";
import { RULE_FLAGS } from "../config";
import { sendStressAlert } from "../notify";
import { addr, withErrorLogging } from "../helpers";

/** Resolve the current owner of a market by preferring the latest MarketOwnerChanged,
 *  falling back to the most recent MarketConfigured. Lowercased.
 *
 *  `excludeEventId` skips a specific row — needed when the detector runs after
 *  the primary handler has already inserted the current event, so that querying
 *  "latest" otherwise returns the just-written row instead of the prior state. */
async function currentMarketOwner(
  context: any,
  chain: string,
  marketId: string,
  excludeEventId?: string,
): Promise<string | null> {
  const db = context.db.sql;
  const ownerChangedConds = [
    eq(schema.marketOwnerChanged.chain, chain),
    eq(schema.marketOwnerChanged.marketId, marketId),
  ];
  if (excludeEventId) ownerChangedConds.push(ne(schema.marketOwnerChanged.id, excludeEventId));
  const [ownerChanged] = await db
    .select({
      newOwner: schema.marketOwnerChanged.newOwner,
      ts: schema.marketOwnerChanged.timestamp,
      id: schema.marketOwnerChanged.id,
    })
    .from(schema.marketOwnerChanged)
    .where(and(...ownerChangedConds))
    // Tiebreaker on `id` — block timestamps are shared by all events in a block,
    // so timestamp alone is non-deterministic. Ponder's `event.id` orders by
    // checkpoint (block + log index), preserving on-chain log order.
    .orderBy(desc(schema.marketOwnerChanged.timestamp), desc(schema.marketOwnerChanged.id))
    .limit(1);
  const configuredConds = [
    eq(schema.marketConfigured.chain, chain),
    eq(schema.marketConfigured.marketId, marketId),
  ];
  if (excludeEventId) configuredConds.push(ne(schema.marketConfigured.id, excludeEventId));
  const [configured] = await db
    .select({
      marketOwner: schema.marketConfigured.marketOwner,
      ts: schema.marketConfigured.timestamp,
      id: schema.marketConfigured.id,
    })
    .from(schema.marketConfigured)
    .where(and(...configuredConds))
    .orderBy(desc(schema.marketConfigured.timestamp), desc(schema.marketConfigured.id))
    .limit(1);
  const candidates = [
    ownerChanged
      ? { owner: addr(ownerChanged.newOwner), ts: ownerChanged.ts, id: ownerChanged.id }
      : null,
    configured
      ? { owner: addr(configured.marketOwner), ts: configured.ts, id: configured.id }
      : null,
  ].filter((x): x is { owner: string; ts: number; id: string } => x !== null);
  if (candidates.length === 0) return null;
  // Descending by (ts, id). Same-block rows share `ts`, so `id` (Ponder's
  // checkpoint-encoded event id — lexicographic order = on-chain log order) is
  // the cross-table tiebreaker. `b.x.localeCompare(a.x)` = descending by x.
  candidates.sort((a, b) => {
    if (a.ts !== b.ts) return b.ts - a.ts;
    return b.id.localeCompare(a.id);
  });
  return candidates[0]!.owner;
}

async function marketCreator(context: any, chain: string, marketId: string): Promise<string | null> {
  const [created] = await context.db.sql
    .select({ creator: schema.marketCreated.creator })
    .from(schema.marketCreated)
    .where(and(eq(schema.marketCreated.chain, chain), eq(schema.marketCreated.marketId, marketId)))
    .limit(1);
  return created?.creator ?? null;
}

/** Always alert on market-level setters of listed and retired markets (watchlist.ts), and on every new
 *  market: markets are created before they are listed, so creation is the one alert an unlisted market
 *  gets. createMarket is permissionless, so anyone can post that one, at the cost of a market. */
export function registerMarketSetters(contractName: string, chain: string) {
  if (!RULE_FLAGS.marketSetters) return;

  safeOn(
    `${contractName}:MarketOwnerChanged`,
    withErrorLogging(`stress:${contractName}:MarketOwnerChanged`, async ({ event, context }: any) => {
      const { marketId, newOwner } = event.args;
      if (!isWatchedMarket(chain, marketId)) return;
      // Exclude the just-written MarketOwnerChanged row so `prev` reflects the
      // true prior state, not the event we're reacting to.
      const prev = await currentMarketOwner(context, chain, marketId, event.id);
      const timestamp = Number(event.block.timestamp);
      const eventType = "marketOwnerChanged";
      const logIndex = event.log.logIndex ?? 0;
      await sendStressAlert(context, {
        chain,
        eventType,
        title: "Market Owner Changed",
        severity: "critical",
        marketId,
        facts: [
          ["Market", marketId],
          ["Previous", prev ?? "unknown"],
          ["New", addr(newOwner)],
        ],
        blockNumber: event.block.number,
        logIndex,
        timestamp,
        details: { marketId, previousOwner: prev, newOwner: addr(newOwner) },
      });
    }),
    "detector",
  );

  safeOn(
    `${contractName}:MarketOwnershipTransferStarted`,
    withErrorLogging(`stress:${contractName}:MarketOwnershipTransferStarted`, async ({ event, context }: any) => {
      const { marketId, currentOwner, newOwner } = event.args;
      if (!isWatchedMarket(chain, marketId)) return;
      const timestamp = Number(event.block.timestamp);
      const eventType = "marketOwnershipTransferStarted";
      const logIndex = event.log.logIndex ?? 0;
      await sendStressAlert(context, {
        chain,
        eventType,
        title: "Market Ownership Transfer Started",
        severity: "critical",
        marketId,
        facts: [
          ["Market", marketId],
          ["Current", addr(currentOwner)],
          ["New", addr(newOwner)],
        ],
        blockNumber: event.block.number,
        logIndex,
        timestamp,
        details: { marketId, currentOwner: addr(currentOwner), newOwner: addr(newOwner) },
      });
    }),
    "detector",
  );

  safeOn(
    `${contractName}:MarketLpWhitelistUpdated`,
    withErrorLogging(`stress:${contractName}:MarketLpWhitelistUpdated`, async ({ event, context }: any) => {
      const { marketId, lp, isWhitelisted } = event.args;
      if (!isWatchedMarket(chain, marketId)) return;
      const timestamp = Number(event.block.timestamp);
      const eventType = "marketLpWhitelistUpdated";
      const logIndex = event.log.logIndex ?? 0;
      await sendStressAlert(context, {
        chain,
        eventType,
        title: `Market LP Whitelist ${isWhitelisted ? "Added" : "Removed"}`,
        severity: "warn",
        marketId,
        facts: [
          ["Market", marketId],
          ["LP", addr(lp)],
          ["Whitelisted", String(isWhitelisted)],
        ],
        blockNumber: event.block.number,
        logIndex,
        timestamp,
        details: { marketId, lp: addr(lp), isWhitelisted },
      });
    }),
    "detector",
  );

  safeOn(
    `${contractName}:MarketConfigured`,
    withErrorLogging(`stress:${contractName}:MarketConfigured`, async ({ event, context }: any) => {
      const { marketId, marketOwner } = event.args;
      const timestamp = Number(event.block.timestamp);
      const logIndex = event.log.logIndex ?? 0;
      const creator = await marketCreator(context, chain, marketId);
      const listed = isWatchedMarket(chain, marketId);
      const eventType = "marketConfigured";
      await sendStressAlert(context, {
        chain,
        eventType,
        title: "New Market Created",
        severity: "info",
        marketId,
        facts: [
          ["Market", marketId],
          ["Creator", creator ?? "unknown"],
          ["Owner", addr(marketOwner)],
          ["Listed", String(listed)],
          ["Early Exit Fee", event.args.earlyExitFee.toString()],
          ["Liquidation Incentive", event.args.liquidationIncentive.toString()],
          ["Util Fee Slope", event.args.utilFeeSlopeWad.toString()],
          ["LP Whitelist Enabled", String(event.args.lpWhitelistEnabled)],
        ],
        blockNumber: event.block.number,
        logIndex,
        timestamp,
        details: {
          marketId,
          creator,
          listed,
          marketOwner: addr(marketOwner),
          earlyExitFee: event.args.earlyExitFee.toString(),
          liquidationIncentive: event.args.liquidationIncentive.toString(),
          utilFeeSlopeWad: event.args.utilFeeSlopeWad.toString(),
          lpWhitelistEnabled: event.args.lpWhitelistEnabled,
        },
      });
    }),
    "detector",
  );
}
