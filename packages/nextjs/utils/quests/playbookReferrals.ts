import type { QuestTrade } from "./playbookProgress";
import { type PlaybookQuestConfig, boostFor } from "./playbookQuest";

/**
 * The Playbook Quest's referral boost, pure so the referral route and the final calc score it the same way.
 *
 * One boost: once a friend has traded $100 in total during the quest, the referrer's points are doubled (`boostFor`).
 * More friends or more volume add nothing. It boosts points only, never P/L. A friend is any wallet that ever joined with the referrer's
 * link, with no cutoff. Every wallet stands alone (Vince, 2026-11-09: "wallets are separate for prize purposes"): each
 * referrer wallet has its own boost, and each friend wallet's $100 is its own volume, never summed with another wallet's.
 * Referring your own wallet is a self-referral: it never counts toward the boost, and one whose friend traded during the
 * quest disqualifies every wallet involved (the published rules; the final calc finds them with `selfReferrals`).
 * Excluded wallets (team, market maker) neither refer nor count as friends.
 */

/** A wallet bound to a referrer (users.referred_by), as the API reports it. Addresses lowercased. */
export interface ReferralBinding {
  friend: string;
  /** The referrer's wallet. */
  referrer: string;
}

/** A quest trade plus what the final calc's review report reads (scoring ignores the extras). */
export interface ReferralTrade extends QuestTrade {
  /** Opposite sides of one group hedge each other: a swap market pair, or an order book series. */
  group: string;
  /** 0 or 1, as Position.side. */
  side: number;
  /** Order book trades: the maker and USD notional of each fill that opened it. Swaps have no maker. */
  openingFills?: readonly { maker: string; notionalUsd: number }[];
}

export interface FriendVolume {
  /** The friend's wallet. */
  wallet: string;
  volumeUsd: number;
}

export interface ReferrerBoost {
  /** The referrer's wallet. */
  referrer: string;
  /** Friends who traded at least `minFriendVolumeUsd` during the quest, most volume first. */
  friends: FriendVolume[];
  /** Their total volume, USD (the final calc's review report; the boost doesn't depend on it). */
  friendsVolumeUsd: number;
  /** What the referrer's points are multiplied by (`boostFor`). */
  boost: number;
}

const lc = (a: string) => a.toLowerCase();
const byId = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Far below a cent: only rounding error in a sum of fills, never a real shortfall. */
const FLOAT_SLACK_USD = 1e-6;

/**
 * The linked group a wallet belongs to (the final calc's `--linked`: wallets one person controls or funds), or the
 * wallet itself. It only finds self-referrals; it never combines wallets.
 */
export type OwnerOf = (wallet: string) => string;

const hasTraded = (config: PlaybookQuestConfig, volumeUsd: number) =>
  // A friend's $100 can be summed from fills that add up to 99.99999999999999 in floating point: allow for that.
  volumeUsd >= config.referrals.minFriendVolumeUsd - FLOAT_SLACK_USD;

/** A binding whose friend is the referrer's own wallet, or one linked to it. */
const isSelfReferral = (owner: OwnerOf, friend: string, referrer: string) =>
  friend === referrer || owner(friend) === owner(referrer);

/**
 * Every referrer with a friend who has traded `minFriendVolumeUsd` during the quest, keyed by referrer wallet. `volume`
 * holds each wallet's quest volume (`walletVolume`). Each friend wallet counts on its own volume. `owner` (identity
 * live) skips self-referrals, and `excluded` holds wallets that can't refer or be referred.
 */
export function scoreReferrals(
  config: PlaybookQuestConfig,
  input: {
    bindings: readonly ReferralBinding[];
    volume: ReadonlyMap<string, number>;
    owner?: OwnerOf;
    excluded?: ReadonlySet<string>;
  },
): Map<string, ReferrerBoost> {
  const owner = input.owner ?? lc;
  const excluded = input.excluded ?? new Set<string>();

  // Referrer → its friend wallets (each once): every wallet that joined with the link, ever.
  const families = new Map<string, Set<string>>();
  for (const b of input.bindings) {
    const [friend, referrer] = [lc(b.friend), lc(b.referrer)];
    if (isSelfReferral(owner, friend, referrer) || excluded.has(referrer) || excluded.has(friend)) continue;
    families.set(referrer, (families.get(referrer) ?? new Set<string>()).add(friend));
  }

  const out = new Map<string, ReferrerBoost>();
  for (const [referrer, friends] of families) {
    const traded: FriendVolume[] = [];
    for (const wallet of friends) {
      const volumeUsd = input.volume.get(wallet) ?? 0;
      if (hasTraded(config, volumeUsd)) traded.push({ wallet, volumeUsd });
    }
    if (traded.length === 0) continue;
    traded.sort((a, b) => b.volumeUsd - a.volumeUsd || byId(a.wallet, b.wallet));
    const friendsVolumeUsd = traded.reduce((sum, f) => sum + f.volumeUsd, 0);
    out.set(referrer, { referrer, friends: traded, friendsVolumeUsd, boost: boostFor(config, traded.length) });
  }
  return out;
}

/** A referral of your own wallet, or of one linked to it (`selfReferrals`). */
export interface SelfReferral {
  referrer: string;
  friend: string;
  /** The friend wallet's volume during the quest, USD. */
  volumeUsd: number;
  /** The friend traded `minFriendVolumeUsd`: had it counted, it would have doubled the referrer's points. */
  wouldBoost: boolean;
  /**
   * The friend traded during the quest, so the referral was used for the boost: the rules disqualify every wallet
   * involved. A wallet that hasn't traded (say, a link tried out long ago) is only listed for the review.
   */
  disqualifies: boolean;
}

/**
 * Every self-referral in `bindings`: a friend wallet that is the referrer's own, or linked to it by `owner`. Referring
 * your own wallet to earn the boost disqualifies every wallet involved (`disqualifies`); one whose friend never traded
 * during the quest is for the winners' review. Sorted by referrer, then friend.
 */
export function selfReferrals(
  config: PlaybookQuestConfig,
  input: { bindings: readonly ReferralBinding[]; volume: ReadonlyMap<string, number>; owner: OwnerOf },
): SelfReferral[] {
  const seen = new Map<string, SelfReferral>();
  for (const b of input.bindings) {
    const [friend, referrer] = [lc(b.friend), lc(b.referrer)];
    if (!isSelfReferral(input.owner, friend, referrer)) continue;
    const volumeUsd = input.volume.get(friend) ?? 0;
    seen.set(`${referrer} ${friend}`, {
      referrer,
      friend,
      volumeUsd,
      wouldBoost: hasTraded(config, volumeUsd),
      disqualifies: volumeUsd > 0,
    });
  }
  return [...seen.values()].sort((a, b) => byId(a.referrer, b.referrer) || byId(a.friend, b.friend));
}

/** One referrer's boost as the route publishes it: by code, never with their friends' wallets. */
export interface PublicReferrerBoost {
  /** The referrer's code (`generateReferralId`), which the dashboard matches against each wallet's. */
  code: string;
  /** Friends who traded at least `minFriendVolumeUsd` during the quest. */
  friends: number;
  boost: number;
}

/** The boosts the server publishes (app/api/quest/referrals): every referrer with a friend who has traded $100. */
export interface PublicReferralBoard {
  window: { startTs: number; endTs: number; scheduled: boolean };
  /** Unix seconds the volumes were scored to. */
  scoredTo: number;
  /** Most friends first. */
  referrers: PublicReferrerBoost[];
}
