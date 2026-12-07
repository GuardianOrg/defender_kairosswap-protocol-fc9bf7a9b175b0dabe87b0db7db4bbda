import { RateUpDownMarketData, UserBet } from "~~/hooks/useRateUpDownMarket";
import { BetStatus, OUTCOME, betStatus, checkpointRecordableNow, settledPayout } from "~~/utils/rateUpDown/math";

/** One of the wallet's bets as the bet page and the Portfolio present it. */
export interface BetRow {
  bet: UserBet;
  status: BetStatus;
  /** Whether to offer Claim (claim() settles the round first if needed). */
  canClaim: boolean;
  /** What claim() pays, when known. */
  toClaim?: bigint;
}

/** Still in play or with something to claim: shown as a card. Anything else is finished history. */
export const isActiveRow = (r: BetRow): boolean =>
  r.canClaim || ["open", "measuring", "awaiting", "settling"].includes(r.status);

export const bothSides = (bet: UserBet): boolean => bet.up > 0n && bet.down > 0n;

/**
 * The wallet's bets in one market, newest first, each with its status and what claiming pays. Claiming a finished
 * round settles it in the same transaction, so a round waiting to settle is claimable too, once it has its closing
 * hourly reading (a claim inside a checkpoint window records that reading first). Empty until the market has loaded.
 */
export const betRows = (data: RateUpDownMarketData): BetRow[] => {
  const { settings, user, now } = data;
  if (!settings || !user || now === undefined) return [];
  return user.bets.map(bet => {
    const round = bet.round;
    if (round && round.outcome === OUTCOME.Pending && !bet.claimed && bet.claimPreview !== undefined) {
      // Waiting to settle: the simulated claim says how it ends for this stake.
      const paid = bet.claimPreview;
      const status: BetStatus = paid === 0n || (bothSides(bet) && paid < bet.up + bet.down) ? "lost" : "settling";
      return { bet, status, canClaim: paid > 0n, toClaim: paid };
    }
    const status = betStatus({
      t: bet.t,
      openT: settings.openT,
      nowSec: now,
      lastHour: settings.lastHour,
      // A claim settles a round awaiting its closing reading only if it records it: not in the window's last minute.
      checkpointDue: checkpointRecordableNow(now, settings.checkpointDue),
      outcome: round?.outcome ?? OUTCOME.Pending,
      stake: bet,
      payout: round ? settledPayout(bet, round) : undefined,
    });
    if (bet.claimable !== undefined) return { bet, status, canClaim: bet.claimable > 0n, toClaim: bet.claimable };
    // Waiting to settle and the claim couldn't be simulated: offer it anyway (it settles and pays whatever is due).
    return { bet, status, canClaim: status === "settling" && user.claimPreviewFailed(bet.t) };
  });
};
