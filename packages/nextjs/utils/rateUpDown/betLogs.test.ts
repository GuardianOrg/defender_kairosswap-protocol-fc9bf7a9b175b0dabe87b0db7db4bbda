/**
 * Run: pnpm test:rate-updown
 *
 * The wallet's bet-round search (betLogs.ts) against a fake log source and store: what it asks the RPC for on a first
 * visit, a return visit, a refused open-ended range, a failure part way, a week on, and with storage that is missing,
 * blocked or tampered with.
 */
import {
  BetLogSource,
  KeyValueStore,
  LOG_CACHE_MAX_AGE_MS,
  LOG_CHUNK,
  LOG_PARALLEL,
  REORG_MARGIN,
  betLogCacheKey,
  betRoundsOf,
} from "./betLogs";
import { DAY, LOCK_OFFSET } from "./math";

let failures = 0;
const show = (v: unknown) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? `${x}n` : x));
const eq = (label: string, got: unknown, want: unknown) => {
  const g = show(got);
  const w = show(want);
  if (g === w) console.log(`ok    ${label}`);
  else {
    failures++;
    console.error(`FAIL  ${label}\n      got  ${g}\n      want ${w}`);
  }
};

const DEPLOY = 20_000_000n;
const round = (n: number) => 1_767_225_600 + LOCK_OFFSET + n * DAY;
/** BetPlaced logs by block: the wallet's rounds. */
const LOGS: [bigint, number][] = [
  [DEPLOY + 5n, round(0)],
  [DEPLOY + 7_200n, round(1)],
  [DEPLOY + 45_000n, round(6)],
  [DEPLOY + 45_001n, round(6)],
  [DEPLOY + 99_990n, round(13)],
];

type Call = { from: bigint; to: bigint | "latest" };
const fakeSource = (opts: {
  head: bigint;
  refuseOpenEnded?: boolean;
  failAfter?: number;
  logs?: [bigint, number][];
}) => {
  const calls: Call[] = [];
  let bounded = 0;
  const source: BetLogSource = {
    getBlockNumber: async () => opts.head,
    search: async (from, to) => {
      calls.push({ from, to });
      if (to === "latest" && opts.refuseOpenEnded) throw new Error("range too large");
      if (to !== "latest") {
        if (to - from + 1n > LOG_CHUNK) throw new Error("bounded range over the proxy's cap");
        bounded++;
        if (opts.failAfter !== undefined && bounded > opts.failAfter) throw new Error("429");
      }
      const end = to === "latest" ? opts.head : to;
      return (opts.logs ?? LOGS).filter(([b]) => b >= from && b <= end).map(([, t]) => t);
    },
  };
  return { source, calls };
};
const memoryStore = (): KeyValueStore & { map: Map<string, string> } => {
  const map = new Map<string, string>();
  return { map, getItem: k => map.get(k) ?? null, setItem: (k, v) => void map.set(k, v) };
};
const KEY = betLogCacheKey(1, "0xMarket", "0xUser");
const sorted = (r: number[]) => [...r].sort((a, b) => a - b);
const ALL = [round(0), round(1), round(6), round(13)];
const NOW = 1_800_000_000_000;

const main = async () => {
  console.log("--- first visit ---");
  {
    const store = memoryStore();
    const { source, calls } = fakeSource({ head: DEPLOY + 100_000n });
    eq(
      "finds every round once",
      sorted(await betRoundsOf({ source, store, key: KEY, fromBlock: DEPLOY, nowMs: NOW })),
      ALL,
    );
    eq("one open-ended query", calls, [{ from: DEPLOY, to: "latest" }]);
    const saved = JSON.parse(store.map.get(KEY) ?? "{}");
    eq(
      "remembers how far it searched",
      [saved.from, saved.to, saved.fullAt],
      [`${DEPLOY}`, `${DEPLOY + 100_000n}`, NOW],
    );

    console.log("--- return visit a day later ---");
    const later = fakeSource({ head: DEPLOY + 107_200n, logs: [...LOGS, [DEPLOY + 103_000n, round(14)]] });
    const found = await betRoundsOf({
      source: later.source,
      store,
      key: KEY,
      fromBlock: DEPLOY,
      nowMs: NOW + DAY * 1000,
    });
    eq("keeps the old rounds and adds the new one", sorted(found), [...ALL, round(14)]);
    eq("one bounded query from just before where it stopped", later.calls, [
      { from: DEPLOY + 100_000n - REORG_MARGIN, to: DEPLOY + 107_200n },
    ]);

    console.log("--- nothing new ---");
    const same = fakeSource({ head: DEPLOY + 107_200n });
    await betRoundsOf({ source: same.source, store, key: KEY, fromBlock: DEPLOY, nowMs: NOW + DAY * 1000 });
    eq("only the reorg margin again", same.calls, [{ from: DEPLOY + 107_200n - REORG_MARGIN, to: DEPLOY + 107_200n }]);

    console.log("--- a week on: the whole history again, keeping what was found ---");
    const short = fakeSource({ head: DEPLOY + 150_000n, logs: [] }); // a provider answering short, no error
    const weekOn = await betRoundsOf({
      source: short.source,
      store,
      key: KEY,
      fromBlock: DEPLOY,
      nowMs: NOW + LOG_CACHE_MAX_AGE_MS,
    });
    eq("searched from the deploy block", short.calls[0], { from: DEPLOY, to: "latest" });
    eq("a short answer drops nothing", sorted(weekOn), [...ALL, round(14)]);
    eq("the full search is dated now", JSON.parse(store.map.get(KEY) ?? "{}").fullAt, NOW + LOG_CACHE_MAX_AGE_MS);
  }

  console.log("--- remembered search beyond the chain's head (a restarted local chain) ---");
  {
    const store = memoryStore();
    await betRoundsOf({
      source: fakeSource({ head: DEPLOY + 100_000n }).source,
      store,
      key: KEY,
      fromBlock: DEPLOY,
      nowMs: NOW,
    });
    const restarted = fakeSource({ head: DEPLOY + 40n, logs: [[DEPLOY + 30n, round(20)]] });
    const found = await betRoundsOf({
      source: restarted.source,
      store,
      key: KEY,
      fromBlock: DEPLOY,
      nowMs: NOW + 1000,
    });
    eq("searches again from the deploy block", restarted.calls[0], { from: DEPLOY, to: DEPLOY + 40n });
    eq("finds the new chain's round, keeps the old ones", sorted(found), sorted([...ALL, round(20)]));
    eq("remembers the new head", JSON.parse(store.map.get(KEY) ?? "{}").to, `${DEPLOY + 40n}`);
  }

  console.log("--- open-ended refused: bounded pieces, a few at a time ---");
  {
    const store = memoryStore();
    const { source, calls } = fakeSource({ head: DEPLOY + 45_000n, refuseOpenEnded: true });
    const found = await betRoundsOf({ source, store, key: KEY, fromBlock: DEPLOY, nowMs: NOW });
    eq("finds the rounds", sorted(found), [round(0), round(1), round(6)]);
    const pieces = calls.filter(c => c.to !== "latest") as { from: bigint; to: bigint }[];
    eq(
      "pieces cover every block once, in order",
      pieces.map(p => [p.from, p.to]),
      [
        [DEPLOY, DEPLOY + 9_999n],
        [DEPLOY + 10_000n, DEPLOY + 19_999n],
        [DEPLOY + 20_000n, DEPLOY + 29_999n],
        [DEPLOY + 30_000n, DEPLOY + 39_999n],
        [DEPLOY + 40_000n, DEPLOY + 45_000n],
      ],
    );
    eq("parallelism", LOG_PARALLEL, 2);
  }

  console.log("--- the bounded query's size limit ---");
  {
    const fits = fakeSource({ head: DEPLOY + LOG_CHUNK - 1n, refuseOpenEnded: true });
    await betRoundsOf({ source: fits.source, store: undefined, key: KEY, fromBlock: DEPLOY });
    eq("LOG_CHUNK blocks: one bounded query", fits.calls, [{ from: DEPLOY, to: DEPLOY + LOG_CHUNK - 1n }]);
    const over = fakeSource({ head: DEPLOY + LOG_CHUNK });
    await betRoundsOf({ source: over.source, store: undefined, key: KEY, fromBlock: DEPLOY });
    eq("one block more: open-ended", over.calls, [{ from: DEPLOY, to: "latest" }]);
  }

  console.log("--- a failure part way: the retry carries on ---");
  {
    const store = memoryStore();
    const first = fakeSource({ head: DEPLOY + 100_000n, refuseOpenEnded: true, failAfter: 5 });
    let threw = false;
    try {
      await betRoundsOf({ source: first.source, store, key: KEY, fromBlock: DEPLOY, nowMs: NOW });
    } catch {
      threw = true;
    }
    eq("a failed piece fails the search (never a silent short list)", threw, true);
    eq("progress kept through the last whole batch", JSON.parse(store.map.get(KEY) ?? "{}").to, `${DEPLOY + 39_999n}`);
    const retry = fakeSource({ head: DEPLOY + 100_000n, refuseOpenEnded: true });
    const found = await betRoundsOf({ source: retry.source, store, key: KEY, fromBlock: DEPLOY, nowMs: NOW + 60_000 });
    eq("the retry finds everything", sorted(found), ALL);
    const firstPiece = retry.calls.find(c => c.to !== "latest");
    eq("…starting where the failure stopped", firstPiece?.from, DEPLOY + 39_999n - REORG_MARGIN);
  }

  console.log("--- storage missing, blocked or tampered with ---");
  {
    const { source, calls } = fakeSource({ head: DEPLOY + 100_000n });
    eq(
      "no storage: still finds everything",
      sorted(await betRoundsOf({ source, store: undefined, key: KEY, fromBlock: DEPLOY })),
      ALL,
    );
    eq("…with one query", calls.length, 1);
    const throwing: KeyValueStore = {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };
    const blocked = fakeSource({ head: DEPLOY + 100_000n });
    eq(
      "storage that throws: still finds everything",
      sorted(await betRoundsOf({ source: blocked.source, store: throwing, key: KEY, fromBlock: DEPLOY })),
      ALL,
    );
    const bad = (value: string) => {
      const store = memoryStore();
      store.map.set(KEY, value);
      return store;
    };
    const fresh = { from: `${DEPLOY}`, to: `${DEPLOY + 100_000n}`, fullAt: NOW, rounds: [round(0)] };
    for (const [label, value] of [
      ["not JSON", "{"],
      ["another deploy block", JSON.stringify({ ...fresh, from: `${DEPLOY + 1n}` })],
      ["a non-round in the list", JSON.stringify({ ...fresh, rounds: [round(0) + 1] })],
      ["a bad block number", JSON.stringify({ ...fresh, to: "-5" })],
    ] as const) {
      const s = fakeSource({ head: DEPLOY + 100_000n });
      const found = await betRoundsOf({ source: s.source, store: bad(value), key: KEY, fromBlock: DEPLOY, nowMs: NOW });
      eq(
        `${label}: ignored, searched from the deploy block`,
        [s.calls[0], sorted(found)],
        [{ from: DEPLOY, to: "latest" }, ALL],
      );
    }
  }

  eq(
    "cache key is per chain, market and wallet (case-blind)",
    betLogCacheKey(1, "0xAB", "0xCD"),
    betLogCacheKey(1, "0xab", "0xcd"),
  );

  if (failures > 0) {
    console.error(`\n${failures} failure(s)`);
    process.exit(1);
  }
  console.log("\nall bet log search tests passed");
};

main().catch(error => {
  console.error(error);
  process.exit(1);
});
