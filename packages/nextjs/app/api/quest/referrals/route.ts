import { NextResponse } from "next/server";
import { snapshotCache } from "../../predict/books/snapshotCache";
import { type Client, createPublicClient, http } from "viem";
import { base, mainnet } from "viem/chains";
import { API_BASE, INDEXER_URL } from "~~/utils/apiBase";
import {
  type PlaybookReadCache,
  fetchPlaybookSnapshot,
  playbookWindow,
  readParDecimals,
} from "~~/utils/quests/playbookData";
import { PLAYBOOK_QUEST } from "~~/utils/quests/playbookQuest";
import { type PublicReferralBoard, type ReferralBinding, scoreReferrals } from "~~/utils/quests/playbookReferrals";
import { playbookOpenOn } from "~~/utils/quests/playbookSchedule";
import { playbookPositions, walletVolume } from "~~/utils/quests/playbookTrades";
import { generateReferralId } from "~~/utils/referralId";
import { indexerChainName } from "~~/utils/scaffold-eth/networks";

/**
 * The Playbook Quest's referral boosts: for every referrer with a friend who has traded $100 during the quest, by
 * referral code, how many such friends and the boost (one boost, however many). The dashboard applies each wallet's boost by its code when
 * ranking points. Scored here, not in the browser, because it needs who referred whom, which the API serves only to
 * this server (`/internal/referral-bindings`, KAIROS_API_INTERNAL_KEY): it publishes codes and totals, never a
 * referrer's friends. Reads the same trades as the dashboard (utils/quests/playbookData.ts).
 *
 * Server-only env, read at first use since Amplify injects env vars lazily: KAIROS_API_INTERNAL_KEY, RPC_URL_MAINNET,
 * RPC_URL_BASE (unset RPCs fall back to viem's public ones).
 */

/** Boosts this young are served as they are; the dashboard rereads every minute. */
const FRESH_MS = 120_000;
/** Older ones are served while a new read runs, up to this age. */
const STALE_MS = 30 * 60_000;
const REFRESH_WAIT_MS = 500;
/** A read still running after this long is abandoned for a new one. */
const STUCK_MS = 5 * 60_000;
const RPC_TIMEOUT_MS = 15_000;

/** Each window's immutable reads (the books' spacing, the quest's end blocks), kept between board reads. */
const readCaches = new Map<number, PlaybookReadCache>();
const readCacheFor = (endTs: number) => {
  let cache = readCaches.get(endTs);
  if (!cache) readCaches.set(endTs, (cache = {}));
  return cache;
};

type BindingRow = { friend: string; referrer: string | null };

const clients = new Map<number, Client>();
const clientFor = (chainId: number): Client => {
  let client = clients.get(chainId);
  if (!client) {
    const chain = chainId === base.id ? base : mainnet;
    const url = chainId === base.id ? process.env.RPC_URL_BASE : process.env.RPC_URL_MAINNET;
    client = createPublicClient({
      chain,
      transport: http(url, { batch: true, timeout: RPC_TIMEOUT_MS, retryCount: 1 }),
    });
    clients.set(chainId, client);
  }
  return client;
};

/** Who referred whom, from the API's internal endpoint. Throws when it can't be read. */
const fetchBindings = async (before: number): Promise<ReferralBinding[]> => {
  const key = process.env.KAIROS_API_INTERNAL_KEY;
  if (!key) throw new Error("KAIROS_API_INTERNAL_KEY is not set");
  const res = await fetch(`${API_BASE}/internal/referral-bindings?before=${before}`, {
    headers: { Authorization: `Bearer ${key}` },
    cache: "no-store",
    // A hung API fails here in 10s (as the indexer and RPC reads have their own budgets), not after fetch's minutes.
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`referral bindings: HTTP ${res.status}`);
  const body = (await res.json()) as { bindings: BindingRow[] };
  return body.bindings.flatMap(b =>
    b.referrer ? [{ friend: b.friend.toLowerCase(), referrer: b.referrer.toLowerCase() }] : [],
  );
};

const readBoard = async (): Promise<PublicReferralBoard> => {
  const config = PLAYBOOK_QUEST;
  const now = Math.floor(Date.now() / 1000);
  const window = playbookWindow(config, now);
  const t = Math.max(window.startTs, Math.min(now, window.endTs));
  // Who referred whom first, even before the start: a missing key or a down API fails here (a 503 the launch smoke
  // test can see before the quest opens), before any indexer or chain read.
  const bindings = await fetchBindings(window.endTs);
  if (now < window.startTs) return { window, scoredTo: t, referrers: [] };

  const chain = indexerChainName({ id: config.chainId, name: "" });
  const client = clientFor(config.chainId);
  const snapshot = await fetchPlaybookSnapshot({
    config,
    indexerUrl: INDEXER_URL,
    chain,
    // No swaps' client: the boost reads traded volume only (a swap's notional when opened), so the open swaps aren't
    // valued on-chain here, which would cost an RPC read per open swap on every refresh.
    client: undefined,
    bookClient: clientFor(config.orderBookChainId),
    window,
    t: now,
    cache: readCacheFor(window.endTs),
  });
  const decimals = await readParDecimals(
    client,
    snapshot.swaps.map(s => s.token),
  );
  const pricing = { decimals: (token: string) => decimals.get(token), usdPrice: () => 1 };
  const volume = walletVolume(playbookPositions(snapshot, pricing, window.startTs, t).volume);
  const referrers = [...scoreReferrals(config, { bindings, volume }).values()]
    .map(s => ({ code: generateReferralId(s.referrer), friends: s.friends.length, boost: s.boost }))
    .sort((a, b) => b.friends - a.friends || a.code.localeCompare(b.code));
  return { window, scoredTo: t, referrers };
};

const cached = snapshotCache<PublicReferralBoard>({
  freshMs: FRESH_MS,
  staleMs: STALE_MS,
  waitMs: REFRESH_WAIT_MS,
  stuckMs: STUCK_MS,
});

export async function GET(request: Request) {
  // Hidden where /quest is (QuestGate): before the quest has dates, only preview hosts serve it.
  const host = (request.headers.get("x-forwarded-host") ?? request.headers.get("host") ?? "")
    .split(",")[0]
    .split(":")[0];
  if (!playbookOpenOn(host.trim()))
    return NextResponse.json({ error: "Not found" }, { status: 404, headers: { "Cache-Control": "no-store" } });
  try {
    const board = await cached("board", readBoard);
    return NextResponse.json(board, {
      headers: { "Cache-Control": "public, max-age=0, s-maxage=60, stale-while-revalidate=300" },
    });
  } catch (error) {
    console.error("quest referrals: unavailable", error);
    return NextResponse.json(
      { error: "Referral boosts unavailable" },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
}
