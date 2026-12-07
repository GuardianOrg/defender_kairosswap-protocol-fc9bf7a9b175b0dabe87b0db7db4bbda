/**
 * Which rounds a wallet has bet in, from the market's BetPlaced logs (filtered on the indexed user) since its deploy
 * block, so "My bets" never leaves off an unclaimed payout however old it is.
 *
 * Each search is remembered in this browser (rounds found, and the block searched through), so a return visit
 * searches only the blocks since: one bounded getLogs per day's worth of blocks. Found rounds are only ever added to,
 * so a later short answer can't drop one. The first visit, and one a week on (LOG_CACHE_MAX_AGE_MS), searches the
 * whole history again: one open-ended query (the RPC proxy allows one for a single contract, and providers index logs
 * by address), or, if the provider refuses that range, LOG_CHUNK-block pieces, LOG_PARALLEL at a time, remembering
 * progress after each batch so a retry carries on where the failure stopped instead of starting over.
 *
 * Pure (the log source and the storage are passed in), so `pnpm test:rate-updown` covers it under tsx.
 */
import { DAY, LOCK_OFFSET } from "./math";

/** The app's RPC proxy caps a bounded eth_getLogs range at 10,000 blocks (app/api/rpc/[chainId]/route.ts). */
export const LOG_CHUNK = 10_000n;
/** Pieces in flight at once when the search has to be split (QuikNode's per-second cap is account-wide). */
export const LOG_PARALLEL = 2;
/** Blocks searched again on each visit, so a reorg near the head can't leave a bet out of what is remembered. */
export const REORG_MARGIN = 64n;
/** How long a remembered search is trusted before the whole history is searched again (heals a provider that once
 *  answered short without an error). */
export const LOG_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export interface BetLogSource {
  getBlockNumber: () => Promise<bigint>;
  /** The rounds of the wallet's BetPlaced logs in blocks [from, to]. */
  search: (from: bigint, to: bigint | "latest") => Promise<number[]>;
}

/** The part of Storage this needs. */
export interface KeyValueStore {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
}

interface LogCache {
  /** The search's first block (the market's deploy block): a different one discards the cache. */
  from: string;
  /** Searched through this block. */
  to: string;
  /** When the whole history was last searched (ms). */
  fullAt: number;
  rounds: number[];
}

export const betLogCacheKey = (chainId: number, market: string, user: string) =>
  `kairos.rateUpDown.betRounds.v1:${chainId}:${market.toLowerCase()}:${user.toLowerCase()}`;

/** The browser's localStorage, or undefined where it is missing or blocked. */
export const browserStore = (): KeyValueStore | undefined => {
  try {
    return typeof window === "undefined" ? undefined : window.localStorage;
  } catch {
    return undefined;
  }
};

const isRound = (t: unknown): t is number => Number.isSafeInteger(t) && (t as number) % DAY === LOCK_OFFSET;

/** The remembered search, if it is well formed. Storage that is missing or throws reads as none. */
const readCache = (
  store: KeyValueStore | undefined,
  key: string,
  fromBlock: bigint,
): { to: bigint; fullAt: number; rounds: number[] } | undefined => {
  try {
    const raw = store?.getItem(key);
    if (!raw) return undefined;
    const c = JSON.parse(raw) as Partial<LogCache>;
    if (c.from !== fromBlock.toString() || typeof c.to !== "string" || !/^\d+$/.test(c.to)) return undefined;
    if (typeof c.fullAt !== "number" || !Number.isFinite(c.fullAt)) return undefined;
    if (!Array.isArray(c.rounds) || !c.rounds.every(isRound)) return undefined;
    return { to: BigInt(c.to), fullAt: c.fullAt, rounds: c.rounds };
  } catch {
    return undefined;
  }
};

const writeCache = (store: KeyValueStore | undefined, key: string, cache: LogCache) => {
  try {
    store?.setItem(key, JSON.stringify(cache));
  } catch {
    // A per-viewer convenience: without it the next visit searches the whole history again.
  }
};

/** Every round the wallet has bet in (unordered, no duplicates). Throws if the search fails part way. */
export const betRoundsOf = async ({
  source,
  store,
  key,
  fromBlock,
  nowMs = Date.now(),
}: {
  source: BetLogSource;
  store: KeyValueStore | undefined;
  key: string;
  /** The market's deploy block. */
  fromBlock: bigint;
  nowMs?: number;
}): Promise<number[]> => {
  const cached = readCache(store, key, fromBlock);
  const rounds = new Set(cached?.rounds ?? []);
  const latest = await source.getBlockNumber();
  // Carry on from what was searched, unless the whole history is due a fresh search, or the remembered search ends
  // beyond the chain's head (a restarted local chain): then search it all again (rounds found are kept).
  const resume = cached && nowMs - cached.fullAt < LOG_CACHE_MAX_AGE_MS && cached.to <= latest ? cached : undefined;
  const fullAt = resume?.fullAt ?? nowMs;
  const save = (to: bigint) =>
    writeCache(store, key, { from: fromBlock.toString(), to: to.toString(), fullAt, rounds: [...rounds] });
  const add = (found: number[]) => found.forEach(t => rounds.add(t));

  const start = resume && resume.to - REORG_MARGIN > fromBlock ? resume.to - REORG_MARGIN : fromBlock;
  if (start > latest) return [...rounds];
  if (latest - start < LOG_CHUNK) {
    add(await source.search(start, latest));
    save(latest);
    return [...rounds];
  }
  try {
    // "latest" is at least the block read above, so the search covers through it.
    add(await source.search(start, "latest"));
    save(latest);
    return [...rounds];
  } catch {
    // The provider refused the open-ended range: search it in pieces.
  }
  for (let from = start; from <= latest; ) {
    const pieces: Promise<number[]>[] = [];
    let to = from;
    for (let i = 0; i < LOG_PARALLEL && from <= latest; i++) {
      to = from + LOG_CHUNK - 1n < latest ? from + LOG_CHUNK - 1n : latest;
      pieces.push(source.search(from, to));
      from = to + 1n;
    }
    (await Promise.all(pieces)).forEach(add);
    save(to);
  }
  return [...rounds];
};
