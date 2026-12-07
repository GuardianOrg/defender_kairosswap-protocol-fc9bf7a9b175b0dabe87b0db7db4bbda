import schema from "ponder:schema";
import { and, desc, eq, isNull } from "ponder";

export type Severity = "critical" | "warn" | "info";

export interface StressEventPayload {
  chain: string;
  eventType: string;
  marketId?: string;
  severity: Severity;
  details: Record<string, unknown>;
  blockNumber: bigint;
  logIndex: number;
  detectedAt: number;
}

/**
 * Returns true when we have not alerted for this (chain, eventType, marketId) within
 * `windowSeconds`. Ponder processes events sequentially per chain, so the check-then-
 * insert in the caller is race-free. Pass windowSeconds=0 to bypass dedup.
 */
export async function shouldAlert(
  context: any,
  chain: string,
  eventType: string,
  marketId: string | undefined,
  windowSeconds: number,
  now: number,
): Promise<boolean> {
  if (windowSeconds <= 0) return true;
  const marketIdCond = marketId === undefined
    ? isNull(schema.stressEventDetected.marketId)
    : eq(schema.stressEventDetected.marketId, marketId);
  const [latest] = await context.db.sql
    .select({ detectedAt: schema.stressEventDetected.detectedAt })
    .from(schema.stressEventDetected)
    .where(and(
      eq(schema.stressEventDetected.chain, chain),
      eq(schema.stressEventDetected.eventType, eventType),
      marketIdCond,
    ))
    .orderBy(desc(schema.stressEventDetected.detectedAt))
    .limit(1);
  if (!latest) return true;
  return now - latest.detectedAt >= windowSeconds;
}

/** Insert an audit row. Safe to call before or after Slack send. */
export async function recordStressEvent(context: any, p: StressEventPayload) {
  const id = `${p.chain}-${p.eventType}-${p.marketId ?? "protocol"}-${p.blockNumber}-${p.logIndex}`;
  await context.db
    .insert(schema.stressEventDetected)
    .values({
      id,
      chain: p.chain,
      eventType: p.eventType,
      marketId: p.marketId ?? null,
      severity: p.severity,
      details: p.details,
      blockNumber: p.blockNumber.toString(),
      detectedAt: p.detectedAt,
    })
    .onConflictDoNothing();
}
