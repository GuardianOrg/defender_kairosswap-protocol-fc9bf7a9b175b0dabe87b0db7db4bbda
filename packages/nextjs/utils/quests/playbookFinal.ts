import { type Position, type Standing, rankStandings, splitPlaces } from "../competition";
import { type PlaybookQuestConfig, type RankedPrize, bandPrizeUsd, paidPlaces, totalPotUsd } from "./playbookQuest";
import {
  type OwnerOf,
  type ReferralBinding,
  type ReferralTrade,
  type ReferrerBoost,
  type SelfReferral,
  scoreReferrals,
  selfReferrals,
} from "./playbookReferrals";

/**
 * The Playbook Quest's payout: standings in, awards out. Pure, so the final-calc script (scripts/playbookFinal.ts) and
 * its tests allocate alike; every amount comes from PLAYBOOK_QUEST. Every wallet is scored on its own, never combined
 * with another (Vince, 2026-11-09: "wallets are separate for prize purposes"); addresses are lowercased throughout.
 *
 * - Points board (points with the referral boost) and P/L board: ties share places and split the prizes of the places
 *   they cover equally (the Horizon Quest's rule, `splitPlaces`). Excluded wallets drop out and pass their places
 *   down; a wallet with no points, or not in profit, never places.
 * - Clubs (all five quests; a prediction every day): every member gets `usdEach`, scaled down to `ceilingUsd / members`
 *   once more qualify than the ceiling covers.
 * Awards are rounded down to whole cents, so they never add up to more than the pot; the cents left over, club money
 * nobody qualifies for and places nobody fills are reported as unallocated.
 */

export type PlaybookCategory = "points" | "pnl" | "playbook-club" | "streak-club";

/** Allocation and display order. */
export const PLAYBOOK_CATEGORIES: readonly PlaybookCategory[] = ["points", "pnl", "playbook-club", "streak-club"];

export interface PlaybookAward {
  category: PlaybookCategory;
  trader: string;
  /** Place on a board (the first place a tie covers); null for the clubs. */
  rank: number | null;
  usd: number;
}

export interface PlaybookExclusions {
  /** Out of every prize: team, market maker, disqualified. */
  all?: ReadonlySet<string>;
  /** Out of one category only. */
  byCategory?: Partial<Record<PlaybookCategory, ReadonlySet<string>>>;
}

/** What exclude.json lists (`--exclude`). */
export interface PlaybookListedExclusions extends PlaybookExclusions {
  /**
   * Disqualified for gaming: out of every prize, like `all`, but the wallet still counts as an uninvolved inviter's
   * friend, because every wallet stands alone. `all` (team, market maker) also stops a wallet referring or being
   * referred.
   */
  disqualified?: ReadonlySet<string>;
}

/** What the payout reads of a wallet at the quest's end. */
export interface PlaybookWalletResult {
  /** Points with the referral boost (`boostedPoints`). */
  points: number;
  /** P/L, USD, of every trade opened during the quest (`walletPnl`). */
  pnlUsd: number;
  /** Quests done (`summarizeProgress`). */
  ticked: number;
  streak: number;
}

export interface PlaybookFinalInput {
  /** Wallet → its result. */
  wallets: ReadonlyMap<string, PlaybookWalletResult>;
  exclusions?: PlaybookExclusions;
}

export interface PlaybookFinalResult {
  /** Every prize, in category order, each > $0. */
  awards: PlaybookAward[];
  /** The pot less every award. */
  unallocatedUsd: number;
  /** The eligible wallets of each board, best first, ranked among themselves. */
  standings: { points: Standing[]; pnl: Standing[] };
  /** Each club's members, sorted. */
  clubs: { playbook: string[]; streak: string[] };
}

/** Down to whole cents (a hair of slack so 25 × 100 stays 2500). */
const cents = (usd: number) => Math.floor(usd * 100 + 1e-6) / 100;
const round2 = (usd: number) => Math.round(usd * 100) / 100;
const byId = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** A ranked table as USD by place, first place first (0 for a gap between bands). */
export const placePrizes = (ranked: readonly RankedPrize[]): number[] =>
  Array.from({ length: paidPlaces(ranked) }, (_, i) => bandPrizeUsd(ranked, i + 1));

export function allocatePlaybookPrizes(config: PlaybookQuestConfig, input: PlaybookFinalInput): PlaybookFinalResult {
  const exclusions = input.exclusions ?? {};
  const excludedFrom = (category: PlaybookCategory, wallet: string) =>
    exclusions.all?.has(wallet) === true || exclusions.byCategory?.[category]?.has(wallet) === true;
  const wallets = [...input.wallets];
  const awards: PlaybookAward[] = [];

  /** A board: its eligible wallets ranked by `value` (cents), only those above zero, paid by `ranked`. */
  const board = (
    category: PlaybookCategory,
    value: (r: PlaybookWalletResult) => number,
    ranked: readonly RankedPrize[],
  ) => {
    const standings = rankStandings(
      wallets.filter(([w]) => !excludedFrom(category, w)).map(([trader, r]) => ({ trader, value: value(r) })),
    ).filter(s => s.value > 0);
    for (const w of splitPlaces(standings, placePrizes(ranked)))
      awards.push({ category, trader: w.trader, rank: w.rank, usd: cents(w.usd) });
    return standings;
  };
  const points = board("points", r => r.points, config.prizes.points);
  const pnl = board("pnl", r => r.pnlUsd, config.prizes.pnl);

  const club = (
    category: PlaybookCategory,
    qualifies: (r: PlaybookWalletResult) => boolean,
    { usdEach, ceilingUsd }: { usdEach: number; ceilingUsd: number },
  ): string[] => {
    const members = wallets
      .filter(([w, r]) => qualifies(r) && !excludedFrom(category, w))
      .map(([w]) => w)
      .sort(byId);
    const each = members.length > 0 ? cents(Math.min(usdEach, ceilingUsd / members.length)) : 0;
    for (const trader of members) awards.push({ category, trader, rank: null, usd: each });
    return members;
  };
  const { playbook, streak } = config.prizes.clubs;
  const clubs = {
    playbook: club("playbook-club", r => r.ticked === config.tasks.length, playbook),
    streak: club("streak-club", r => r.streak >= streak.minStreakDays, streak),
  };

  const paid = awards.filter(a => a.usd > 0);
  const total = paid.reduce((sum, a) => sum + a.usd, 0);
  return {
    awards: paid,
    unallocatedUsd: Math.max(0, round2(totalPotUsd(config) - total)),
    standings: { points, pnl },
    clubs,
  };
}

/**
 * `--linked` as a lookup: each wallet's linked group (its group's first wallet), or the wallet itself. Groups are
 * wallets one person controls or funds. Detection only: it finds self-referrals and fills against your own wallets,
 * and nothing is ever scored as one wallet. Throws when a wallet is in two groups, which would join them silently.
 */
export function linkedOwner(groups: readonly (readonly string[])[]): OwnerOf {
  const owners = new Map<string, string>();
  const groupOf = new Map<string, number>();
  groups.forEach((group, i) => {
    const wallets = group.map(w => w.toLowerCase());
    for (const w of wallets) {
      if (groupOf.has(w) && groupOf.get(w) !== i)
        throw new Error(`--linked: ${w} is in two groups; merge them into one`);
      groupOf.set(w, i);
      owners.set(w, wallets[0]);
    }
  });
  return (wallet: string) => owners.get(wallet.toLowerCase()) ?? wallet.toLowerCase();
}

/**
 * The final calc's referral step: the boosts, the self-referrals, and the exclusions the payout applies. Both wallets
 * of a self-referral that disqualifies (`SelfReferral.disqualifies`) join the listed `disqualified` wallets: out of
 * every prize, with no boost of their own. They still count as an uninvolved inviter's friend: one wallet's
 * disqualification never costs another wallet its boost. Listed `all` wallets (team, market maker) neither refer nor
 * count as friends.
 */
export function resolvePlaybookReferrals(
  config: PlaybookQuestConfig,
  input: {
    bindings: readonly ReferralBinding[];
    volume: ReadonlyMap<string, number>;
    owner: OwnerOf;
    listed: PlaybookListedExclusions;
  },
): {
  boosts: Map<string, ReferrerBoost>;
  selfReferrals: SelfReferral[];
  /** Every wallet out for gaming: listed, plus both wallets of each self-referral that disqualifies. */
  disqualified: Set<string>;
  /** For `allocatePlaybookPrizes`: the listed exclusions, with every disqualified wallet out of every prize. */
  exclusions: PlaybookExclusions;
} {
  const { bindings, volume, owner, listed } = input;
  const self = selfReferrals(config, { bindings, volume, owner });
  const disqualified = new Set([
    ...(listed.disqualified ?? []),
    ...self.filter(r => r.disqualifies).flatMap(r => [r.referrer, r.friend]),
  ]);
  const boosts = scoreReferrals(config, { bindings, volume, owner, excluded: listed.all });
  for (const wallet of disqualified) boosts.delete(wallet);
  return {
    boosts,
    selfReferrals: self,
    disqualified,
    exclusions: { byCategory: listed.byCategory, all: new Set([...(listed.all ?? []), ...disqualified]) },
  };
}

/**
 * Awards to linked wallets that win more than once between them: two or more wallets of one group with a prize, for
 * the review to check for farming the clubs (one person collecting more than one club payout) and trading against
 * yourself. Two linked wallets that each win a board place on their own trades are within the rules. Grouped by linked
 * group, in award order.
 */
export function linkedWinners(
  awards: readonly PlaybookAward[],
  owner: OwnerOf,
): { group: string; award: PlaybookAward }[] {
  const byGroup = new Map<string, PlaybookAward[]>();
  for (const a of awards) byGroup.set(owner(a.trader), [...(byGroup.get(owner(a.trader)) ?? []), a]);
  return [...byGroup]
    .filter(([, list]) => new Set(list.map(a => a.trader)).size > 1)
    .flatMap(([group, list]) => list.map(award => ({ group, award })));
}

/** One row of the winners' review (checks.csv): what the data shows about a boosted winner's friends. */
export interface ReferrerCheck {
  referrer: string;
  friends: number;
  /** USD of the friends' order book opening fills, every maker. */
  friendFillUsd: number;
  /** The maker (not a market maker) behind the largest share of those fills; null with no such fills. */
  topMaker: string | null;
  /** Its share of the friends' fills, 0 to 1. */
  topMakerShare: number;
  /** Share of the friends' fills whose maker is the referrer, another of their friends, or a wallet linked to one, 0 to 1. */
  inGroupShare: number;
}

/**
 * The review report for one referrer: who the friends traded against. `friendTrades` is keyed by the standing's friend
 * wallets; `owner` maps a wallet to its linked group (`--linked`; detection only), and `marketMakers` holds the market
 * maker's wallets.
 */
export function referrerCheck(o: {
  standing: Pick<ReferrerBoost, "referrer" | "friends">;
  friendTrades: ReadonlyMap<string, readonly ReferralTrade[]>;
  owner: OwnerOf;
  marketMakers: ReadonlySet<string>;
}): ReferrerCheck {
  const { standing, owner } = o;
  const group = new Set([standing.referrer, ...standing.friends.map(f => f.wallet)].map(owner));
  const byMaker = new Map<string, number>();
  let fillUsd = 0;
  let inGroup = 0;
  for (const f of standing.friends) {
    for (const trade of o.friendTrades.get(f.wallet) ?? []) {
      for (const fill of trade.openingFills ?? []) {
        const maker = fill.maker.toLowerCase();
        fillUsd += fill.notionalUsd;
        if (group.has(owner(maker))) inGroup += fill.notionalUsd;
        if (!o.marketMakers.has(maker)) byMaker.set(maker, (byMaker.get(maker) ?? 0) + fill.notionalUsd);
      }
    }
  }
  const top = [...byMaker].sort((a, b) => b[1] - a[1] || byId(a[0], b[0]))[0];

  return {
    referrer: standing.referrer,
    friends: standing.friends.length,
    friendFillUsd: fillUsd,
    topMaker: top?.[0] ?? null,
    topMakerShare: top && fillUsd > 0 ? top[1] / fillUsd : 0,
    inGroupShare: fillUsd > 0 ? inGroup / fillUsd : 0,
  };
}

/** One row of the winners' review (winner-checks.csv): where a winner's P/L came from, and whom it traded with. */
export interface PnlCheck {
  /** The winner's P/L from swaps and from Predict, USD (a trade that can't be valued counts $0, as on the board). */
  swapPnlUsd: number;
  bookPnlUsd: number;
  /** USD of the winner's Predict opening fills, every maker. */
  bookFillUsd: number;
  /** The maker (not a market maker) behind the largest share of those fills; null with no such fills. */
  topMaker: string | null;
  /** Its share of the winner's fills, 0 to 1. */
  topMakerShare: number;
  /** Share of the winner's fills whose maker is the winner itself or a wallet linked to it, 0 to 1. */
  selfMakerShare: number;
}

/**
 * The review report for one winner, from every position (`playbookPositions`, as scored: the winner's own wallet
 * only). Makers earn nothing (`bookTradePositions` scores takers only), so a profit taken from your own second wallet's
 * resting order shows here as one outside maker behind most of the fills, or, once that wallet is linked (`owner`,
 * `--linked`), as fills against yourself: trading against yourself, which disqualifies. `marketMakers` holds the market
 * maker's wallets.
 */
export function pnlCheck(o: {
  trader: string;
  positions: readonly Pick<Position, "trader" | "source" | "pnlUsd" | "openingFills">[];
  owner: OwnerOf;
  marketMakers: ReadonlySet<string>;
}): PnlCheck {
  const { trader, owner } = o;
  const byMaker = new Map<string, number>();
  let swapPnlUsd = 0;
  let bookPnlUsd = 0;
  let fillUsd = 0;
  let self = 0;
  for (const p of o.positions) {
    if (p.trader.toLowerCase() !== trader) continue;
    if (p.source === "swap") swapPnlUsd += p.pnlUsd ?? 0;
    else bookPnlUsd += p.pnlUsd ?? 0;
    for (const fill of p.openingFills ?? []) {
      const maker = fill.maker.toLowerCase();
      fillUsd += fill.notionalUsd;
      if (owner(maker) === owner(trader)) self += fill.notionalUsd;
      if (!o.marketMakers.has(maker)) byMaker.set(maker, (byMaker.get(maker) ?? 0) + fill.notionalUsd);
    }
  }
  const top = [...byMaker].sort((a, b) => b[1] - a[1] || byId(a[0], b[0]))[0];
  return {
    swapPnlUsd,
    bookPnlUsd,
    bookFillUsd: fillUsd,
    topMaker: top?.[0] ?? null,
    topMakerShare: top && fillUsd > 0 ? top[1] / fillUsd : 0,
    selfMakerShare: fillUsd > 0 ? self / fillUsd : 0,
  };
}
