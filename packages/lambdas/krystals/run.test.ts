import assert from "node:assert/strict";
import { test } from "node:test";
import {
  PERIOD_SECONDS,
  EARLY_TOTAL,
  SEASONS,
  type IndexedOrderBooks,
  type SeasonPlan,
  orderBookDepositPositions,
  orderBookPositions,
  windowWeights,
} from "../../nextjs/utils/krystals/season1";
import { buildSeason0 } from "../../nextjs/utils/krystals/season0";
import { LATEST_KEY, type Hex, type IndexedSwap, type RunChain, type RunConfig, type RunDeps, type RunStore, run, treeKey } from "./run";

const T0 = 1_792_540_800;
const DAY = 86_400;
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const ZERO_ROOT = `0x${"0".repeat(64)}` as Hex;

class MemoryStore implements RunStore {
  files = new Map<string, string>();
  writes = 0;
  async getJson<T>(key: string) {
    const v = this.files.get(key);
    return v === undefined ? null : (JSON.parse(v) as T);
  }
  async putJsonOnce(key: string, value: unknown) {
    if (this.files.has(key)) return false;
    this.files.set(key, JSON.stringify(value));
    this.writes++;
    return true;
  }
  async putJson(key: string, value: unknown) {
    this.files.set(key, JSON.stringify(value));
    this.writes++;
  }
  async listKeys(prefix: string) {
    return [...this.files.keys()].filter(k => k.startsWith(prefix));
  }
}

class FakeChain implements RunChain {
  chainId = 8453;
  distributor = "0x00000000000000000000000000000000000d1570" as Hex;
  root: Hex = ZERO_ROOT;
  total = 0n;
  max = 21_000_000_000n * 10n ** 18n;
  txs: { root: Hex; total: bigint }[] = [];
  async merkleRoot() {
    return this.root;
  }
  async totalCumulative() {
    return this.total;
  }
  async maxTotalCumulative() {
    return this.max;
  }
  async setRoot(root: Hex, total: bigint) {
    if (total < this.total) throw new Error("TotalDecreased");
    if (total > this.max) throw new Error("TotalAboveMax");
    this.root = root;
    this.total = total;
    this.txs.push({ root, total });
    return `0xtx${this.txs.length}`;
  }
}

const swap = (over: Partial<IndexedSwap>): IndexedSwap => ({
  originalBuyer: "0x000000000000000000000000000000000000a11c",
  token: USDC,
  notionalAmount: "100000000000", // $100k
  buyerCollateral: "1000000000", // $1k
  entryTimestamp: T0 - 2 * DAY,
  swapTerm: 30 * DAY,
  status: "open",
  closedTimestamp: null,
  rateType: 0,
  baseRate: "50000000000000000", // 5%
  floatingRate: null,
  netRecipient: null,
  amountSettled: null,
  ...over,
});

const NO_BOOKS: IndexedOrderBooks = { collateral: [], fills: [], series: [] };

// ── Order book fixtures, as the contract and the indexer record them ──
const USDC_BOOK = "0x97eafa02badb2af87dd549548b814ff853a52469";
const KUSD_BOOK = "0xbbd6285829d2a4d1d2aded70824cd006d890d31d";
const RAY = 10n ** 27n;
const WAD = 10n ** 18n;
const YEAR = 31_536_000n;
const wad = (rate: number) => BigInt(Math.round(rate * 1e18));
const grow = (index: bigint, rate: number, seconds: number) =>
  index + (index * wad(rate) * BigInt(seconds)) / (WAD * YEAR);
/** A day's series opening at `open` at index RAY, with the book's launch band (5% ± 1.5%), settled at 6% if `settled`. */
const bookSeries = (book: string, open: number, settled: boolean) => ({
  book,
  expiry: open + DAY,
  indexLo: String(grow(RAY, 0.035, DAY)),
  indexHi: String(grow(RAY, 0.065, DAY)),
  settlementIndex: settled ? String(grow(RAY, 0.06, DAY)) : null,
  finalizedAt: settled ? open + DAY + 600 : null,
});
let fillSeq = 0;
/** A fill in the series opened at `open`: `taker` pays fixed (Up) at 5% unless `makerSide` is 0, $`usd` notional. */
const bookFill = (o: {
  book?: string;
  open: number;
  at: number;
  maker: string;
  taker: string;
  usd: number;
  makerSide?: number;
}) => {
  const notional = BigInt(o.usd) * 10n ** 6n;
  const index = grow(RAY, 0.06, o.at - o.open);
  const expiry = o.open + DAY;
  return {
    id: `${o.at}-${fillSeq++}`,
    book: o.book ?? USDC_BOOK,
    expiry,
    maker: o.maker,
    taker: o.taker,
    makerSide: o.makerSide ?? 1,
    notional: String(notional),
    indexAtFill: String(index),
    fixedLeg: String(notional + (notional * wad(0.05) * BigInt(expiry - o.at)) / (WAD * YEAR)),
    indexUnits: String((notional * 10n ** 45n) / index),
    fee: "0",
    rebate: "0",
    timestamp: o.at,
    txHash: `0xtx${fillSeq}`,
  };
};
const deposit = (account: string, usd: number, expiry: number, book = USDC_BOOK) => ({
  book,
  expiry,
  account,
  kind: "deposit" as const,
  amount: String(Math.round(usd * 1e6)),
  timestamp: T0,
});
type Period = {
  scorer: string;
  weights: Record<string, number>;
  credits: Record<string, string>;
  catchUp?: Record<string, number>;
};
const periodKey = (p: number) => `state/periods/${String(p).padStart(6, "0")}.json`;

function setup(
  headTs: number,
  rows: IndexedSwap[] = [swap({})],
  opts: { baseTs?: number; contracts?: string[]; books?: IndexedOrderBooks } = {},
) {
  const store = new MemoryStore();
  const chain = new FakeChain();
  const checks: string[] = [];
  let head = headTs;
  let books = opts.books ?? NO_BOOKS;
  const ktk = new Map([
    ["0x000000000000000000000000000000000000bea7", 13_453n * 10n ** 18n],
    ["0x000000000000000000000000000000000000de00", 2_500n * 10n ** 18n],
  ]);
  const deps: RunDeps = {
    store,
    chain,
    log: () => {},
    mainnet: {
      isContract: async (a: string) => {
        checks.push(a.toLowerCase());
        return (opts.contracts ?? []).includes(a.toLowerCase());
      },
    },
    indexer: {
      head: async (chain: "mainnet" | "base") => ({ block: 1, timestamp: chain === "base" ? (opts.baseTs ?? head) : head }),
      swaps: async () => ({ rows, decimals: { [USDC]: 6 }, prices: { [USDC]: 1 }, s0Prices: { [USDC]: 0.9998 } }),
      orderBooks: async () => books,
      ktkBalancesAt: async () => ktk,
    },
  };
  const cfg: RunConfig = {
    t0: T0,
    insiders: new Set(["0x000000000000000000000000000000000000de00"]),
    writesEnabled: true,
    indexerLagSec: 600,
    maxPeriodsPerRun: 1000,
  };
  return {
    store,
    chain,
    deps,
    cfg,
    checks,
    opts,
    setHead: (ts: number) => (head = ts),
    setBooks: (b: IndexedOrderBooks) => (books = b),
  };
}

test("before T0 nothing happens", async () => {
  const { deps, cfg, store, chain } = setup(T0 - 10);
  const r = await run(deps, cfg, T0 - 10);
  assert.equal(r.action, "before-t0");
  assert.equal(store.files.size, 0);
  assert.equal(chain.txs.length, 0);
});

test("first run: head start, closed periods, root set; a second run changes nothing", async () => {
  const now = T0 + 2 * PERIOD_SECONDS + 3600;
  const { deps, cfg, store, chain } = setup(now);
  const first = await run(deps, cfg, now);
  assert.equal(first.action, "set-root");
  assert.deepEqual(first.closedPeriods, [1, 2]);
  assert.equal(chain.txs.length, 1);
  assert.ok(store.files.has(treeKey(first.root!)));
  assert.ok(store.files.has(LATEST_KEY));

  // $1k of collateral in a 30-day swap (2x) earns 1,000 × 2 × 0.25 day × 42 = 21,000 a period, no more.
  for (const p of ["000001", "000002"]) {
    const file = (await store.getJson<{ rate: number; credits: Record<string, string> }>(`state/periods/${p}.json`))!;
    assert.equal(file.rate, 42);
    assert.deepEqual(file.credits, { "0x000000000000000000000000000000000000a11c": (21_000n * 10n ** 18n).toString() });
  }
  assert.ok(BigInt(first.totalCumulative) <= EARLY_TOTAL + 42_000n * 10n ** 18n);

  const writes = store.writes;
  const second = await run(deps, cfg, now);
  assert.equal(second.action, "unchanged");
  assert.equal(second.root, first.root);
  assert.deepEqual(second.closedPeriods, []);
  assert.equal(chain.txs.length, 1, "no second transaction");
  assert.equal(store.writes, writes + 1, "only latest.json is rewritten");
});

test("insiders get nothing; early wallets get the head start", async () => {
  const now = T0 + PERIOD_SECONDS + 3600;
  const { deps, cfg, store } = setup(now);
  const r = await run(deps, cfg, now);
  const tree = (await store.getJson<{ claims: Record<string, { cumulative: string }> }>(treeKey(r.root!)))!;
  assert.equal(tree.claims["0x000000000000000000000000000000000000de00"], undefined);
  assert.ok(BigInt(tree.claims["0x000000000000000000000000000000000000bea7"].cumulative) > 0n);
});

test("periods close only once the indexer has passed them", async () => {
  const now = T0 + 3 * PERIOD_SECONDS + 3600;
  const { deps, cfg, setHead } = setup(T0 + PERIOD_SECONDS + 100); // indexer lags
  const r1 = await run(deps, cfg, now);
  assert.deepEqual(r1.closedPeriods, [], "period 1 ends inside the lag window");
  setHead(now);
  const r2 = await run(deps, cfg, now);
  assert.deepEqual(r2.closedPeriods, [1, 2, 3]);
});

test("later runs only add: every leaf and the total keep rising", async () => {
  const t1 = T0 + PERIOD_SECONDS + 3600;
  const { deps, cfg, chain, setHead } = setup(t1);
  await run(deps, cfg, t1);
  const firstTotal = chain.total;
  const t2 = T0 + 5 * PERIOD_SECONDS + 3600;
  setHead(t2);
  const r = await run(deps, cfg, t2);
  assert.equal(r.action, "set-root");
  assert.deepEqual(r.closedPeriods, [2, 3, 4, 5]);
  assert.ok(chain.total > firstTotal);
});

test("a crash after the tree upload is finished by the next run", async () => {
  const now = T0 + PERIOD_SECONDS + 3600;
  const { deps, cfg, chain } = setup(now);
  const failing = { ...deps, chain: Object.assign(Object.create(chain), { setRoot: async () => { throw new Error("rpc down"); } }) };
  await assert.rejects(run(failing, cfg, now), /rpc down/);
  assert.equal(chain.txs.length, 0);
  const r = await run(deps, cfg, now);
  assert.equal(r.action, "set-root");
  assert.equal(chain.txs.length, 1);
});

test("a period file written by a concurrent run is kept, not overwritten", async () => {
  const now = T0 + PERIOD_SECONDS + 3600;
  const { deps, cfg, store } = setup(now);
  await run(deps, cfg, now);
  const before = store.files.get("state/periods/000001.json");
  await run({ ...deps, indexer: { ...deps.indexer, swaps: async () => ({ rows: [], decimals: { [USDC]: 6 }, prices: { [USDC]: 1 }, s0Prices: { [USDC]: 1 } }) } }, cfg, now);
  assert.equal(store.files.get("state/periods/000001.json"), before);
});

test("writes disabled: state and tree are built, no transaction, latest.json untouched", async () => {
  const now = T0 + PERIOD_SECONDS + 3600;
  const { deps, cfg, store, chain } = setup(now);
  const r = await run(deps, { ...cfg, writesEnabled: false }, now);
  assert.equal(r.action, "dry-run");
  assert.equal(chain.txs.length, 0);
  assert.equal(store.files.has(LATEST_KEY), false);
});

test("refuses a total above the contract's max or below the published total", async () => {
  const now = T0 + PERIOD_SECONDS + 3600;
  const a = setup(now);
  a.chain.max = 1n;
  await assert.rejects(run(a.deps, a.cfg, now), /exceeds the distributor's max/);
  const b = setup(now);
  b.chain.total = 10n ** 40n;
  await assert.rejects(run(b.deps, b.cfg, now), /below the published/);
});

test("a loss counts 10x in the period it closes", async () => {
  const now = T0 + 2 * PERIOD_SECONDS + 3600;
  const win = swap({ originalBuyer: "0x00000000000000000000000000000000000000a1", entryTimestamp: T0, swapTerm: DAY, status: "expired", closedTimestamp: T0 + PERIOD_SECONDS, floatingRate: "60000000000000000", netRecipient: 1, amountSettled: "5", notionalAmount: "1000000000" });
  const loss = { ...win, originalBuyer: "0x00000000000000000000000000000000000000b2", floatingRate: "40000000000000000", netRecipient: 0 };
  // Both close at the end of period 1 (closedAt = start of period 2), so the boost lands in period 2.
  const { deps, cfg, store } = setup(now, [win, loss]);
  await run(deps, cfg, now);
  const p2 = (await store.getJson<{ credits: Record<string, string> }>("state/periods/000002.json"))!;
  assert.equal(p2.credits[win.originalBuyer], undefined, "the winner stopped accruing at its close");
  assert.ok(BigInt(p2.credits[loss.originalBuyer]) > 0n, "the loser's boost lands in period 2");
});

test("seasons can be added without touching closed periods", async () => {
  const now = T0 + 2 * PERIOD_SECONDS + 3600;
  const { deps, cfg, chain } = setup(now);
  await run(deps, cfg, now);
  const withSeason3: SeasonPlan[] = [...SEASONS, { ...SEASONS[1], season: 3, untilHolders: 50_000, ladder: [{ belowHolders: 50_000, rate: 1 }] }];
  const r = await run(deps, { ...cfg, seasons: withSeason3 }, now);
  assert.equal(r.action, "unchanged");
  assert.equal(chain.txs.length, 1);
});

test("editing a season that has closed periods stops the run", async () => {
  const now = T0 + 2 * PERIOD_SECONDS + 3600;
  const { deps, cfg, chain } = setup(now);
  await run(deps, cfg, now);
  const edited: SeasonPlan[] = [{ ...SEASONS[0], ladder: [{ belowHolders: 10_000, rate: 50 }] }, SEASONS[1]];
  await assert.rejects(run(deps, { ...cfg, seasons: edited }, now), /Changes must start at a future season/);
  const looser: SeasonPlan[] = [{ ...SEASONS[0], rules: { ...SEASONS[0].rules, lossMultiplier: 5 } }, SEASONS[1]];
  await assert.rejects(run(deps, { ...cfg, seasons: looser }, now), /Changes must start at a future season/);
  assert.equal(chain.txs.length, 1, "no new root");
});

test("order book takers earn like swap legs: margin to the close or expiry, losers 10x; makers, insiders, kUSD don't", async () => {
  const now = T0 + 6 * PERIOD_SECONDS + 3600;
  const maker = "0x00000000000000000000000000000000000000aa";
  const taker = "0x00000000000000000000000000000000000000bb";
  const insider = "0x000000000000000000000000000000000000de00";
  const at = T0 + PERIOD_SECONDS; // period 2 starts
  const books: IndexedOrderBooks = {
    // $1M Down (receiving 5% fixed) against a resting order; the rate runs at 6%, so the taker loses.
    fills: [
      bookFill({ open: T0, at, maker, taker, usd: 1_000_000, makerSide: 0 }),
      bookFill({ open: T0, at, maker, taker: insider, usd: 1_000_000, makerSide: 0 }),
      bookFill({ book: KUSD_BOOK, open: T0, at, maker, taker, usd: 1_000_000, makerSide: 0 }),
    ],
    series: [bookSeries(USDC_BOOK, T0, true), bookSeries(KUSD_BOOK, T0, true)],
    // Collateral deposited beyond the margin earns nothing, as on a swap.
    collateral: [deposit(maker, 1_000_000, T0 + DAY), deposit(taker, 1_000_000, T0 + DAY)],
  };
  const { deps, cfg, store } = setup(now, [], { books });
  const r = await run(deps, cfg, now);
  assert.deepEqual(r.closedPeriods, [1, 2, 3, 4, 5, 6]);
  const period = async (p: number) => (await store.getJson<Period>(periodKey(p)))!;
  assert.deepEqual((await period(1)).weights, {}, "nothing before the trade");
  assert.deepEqual((await period(1)).catchUp, {}, "a fresh start owes no catch-up, and records that it was paid");
  // Down at 5% with 18h left, 6h into the day: the book holds its loss at the band's top, $34.240947.
  const margin = 34.240947;
  assert.ok(Math.abs((await period(2)).weights[taker] - margin / 4) < 1e-6, "a quarter day at its margin");
  // The series settles in period 5 (T0 + 1 day + 600s): the loss adds 9x its 18h life then.
  assert.ok(Math.abs((await period(5)).weights[taker] - (9 * margin * 18) / 24) < 1e-5, "the loss boost lands then");
  const positions = orderBookPositions(books).filter(p => p.account !== insider);
  for (let p = 1; p <= 6; p++) {
    const file = await period(p);
    const expected = windowWeights(positions, T0 + (p - 1) * PERIOD_SECONDS, T0 + p * PERIOD_SECONDS).get(taker) ?? 0;
    assert.ok(Math.abs((file.weights[taker] ?? 0) - expected) < 1e-9, `period ${p}`);
    assert.equal(file.weights[maker], undefined, "makers earn nothing for now, like SwapCore LPs");
    assert.equal(file.weights[insider], undefined, "insiders earn nothing");
    if (p > 1) assert.equal(file.catchUp, undefined, "only the checkpoint carries a catch-up");
  }
});

test("the checkpoint pays every earlier order book trade once, less what season1-v3 credited; then normal", async () => {
  const maker = "0x00000000000000000000000000000000000000aa";
  const taker = "0x00000000000000000000000000000000000000bb";
  const open = T0 + PERIOD_SECONDS; // a day's series from period 2
  const at = open + 3600;
  const books: IndexedOrderBooks = {
    fills: [bookFill({ open, at, maker, taker, usd: 1_000_000 })],
    series: [bookSeries(USDC_BOOK, open, true)],
    // season1-v3 credited deposits: $10 for the taker (less than its ~$42 margin), $100k for the maker (more).
    collateral: [deposit(taker, 10, open + DAY), deposit(maker, 100_000, open + DAY)],
  };
  const P = (p: number) => T0 + (p - 1) * PERIOD_SECONDS;

  // Before: season1-v3 closed periods 1 and 2, crediting order book deposits from the first fill (period 2).
  const { deps, cfg, store, setHead, setBooks } = setup(P(3) + 3600, []);
  assert.deepEqual((await run(deps, cfg, P(3) + 3600)).closedPeriods, [1, 2]);
  const credited = windowWeights(orderBookDepositPositions(books), P(2), P(3));
  for (const p of [1, 2]) {
    const file = (await store.getJson<Period>(periodKey(p)))!;
    file.scorer = "season1-v3";
    delete file.catchUp;
    if (p === 2) {
      for (const [account, w] of credited) {
        file.weights[account] = w;
        file.credits[account] = String(BigInt(Math.floor(w * 42 * 1e6)) * 10n ** 12n);
      }
    }
    store.files.set(periodKey(p), JSON.stringify(file));
  }

  // The upgrade: the next run's first period is the checkpoint.
  setBooks(books);
  const positions = orderBookPositions(books);
  const owed = (account: string, from: number, to: number) => windowWeights(positions, from, to).get(account) ?? 0;
  setHead(P(4) + 3600);
  assert.deepEqual((await run(deps, cfg, P(4) + 3600)).closedPeriods, [3]);
  // The live estimate runs at the checkpoint's own accrual: the one-off catch-up isn't a rate.
  const latest = (await store.getJson<{ ratePerSecond: Record<string, string> }>(LATEST_KEY))!;
  const ownCredit = Math.floor(owed(taker, P(3), P(4)) * 42 * 1e6) * 1e12;
  const rate = Number(latest.ratePerSecond[taker]) * PERIOD_SECONDS;
  assert.ok(Math.abs(rate - ownCredit) / ownCredit < 1e-6, `live rate ${rate} vs own accrual ${ownCredit}`);

  setHead(P(9) + 3600);
  assert.deepEqual((await run(deps, cfg, P(9) + 3600)).closedPeriods, [4, 5, 6, 7, 8]);
  const period = async (p: number) => (await store.getJson<Period>(periodKey(p)))!;
  const checkpoint = await period(3);
  assert.ok(checkpoint.catchUp, "period 3 is the checkpoint");
  const takerOwed = owed(taker, P(1), P(3)) - (credited.get(taker) ?? 0);
  assert.ok(takerOwed > 0, "the taker was credited less than it is owed");
  assert.ok(Math.abs((checkpoint.catchUp[taker] ?? 0) - takerOwed) < 1e-9, "catch-up = owed less what v3 credited");
  assert.equal(checkpoint.catchUp[maker], undefined, "credited more than owed: nothing more, nothing clawed back");
  assert.ok(
    Math.abs(checkpoint.weights[taker] - (takerOwed + owed(taker, P(3), P(4)))) < 1e-9,
    "the checkpoint's weight is its own accrual plus the catch-up",
  );
  for (let p = 4; p <= 8; p++) assert.equal((await period(p)).catchUp, undefined, `period ${p} has no catch-up`);

  // Later runs accrue as normal and never pay the catch-up again; a rerun changes nothing.
  setHead(P(13) + 3600);
  assert.deepEqual((await run(deps, cfg, P(13) + 3600)).closedPeriods, [9, 10, 11, 12]);
  const periodFiles = () => [...store.files].filter(([k]) => k.startsWith("state/periods/"));
  const before = JSON.stringify(periodFiles());
  assert.deepEqual((await run(deps, cfg, P(13) + 3600)).closedPeriods, []);
  assert.equal(JSON.stringify(periodFiles()), before, "a rerun changes no period file");
  let total = 0;
  for (let p = 1; p <= 12; p++) {
    const file = await period(p);
    if (p >= 4) assert.equal(file.catchUp, undefined);
    total += file.weights[taker] ?? 0;
  }
  // No double counting: what v3 credited + the catch-up + every later period = the trade's whole weight, once.
  assert.ok(Math.abs(total - owed(taker, P(1), P(13))) < 1e-9, `credited ${total} vs owed ${owed(taker, P(1), P(13))}`);
});

test("Base order book earnings skip the mainnet contract check; a swap trader still gets it", async () => {
  const now = T0 + 2 * PERIOD_SECONDS + 3600;
  const safe = "0x0000000000000000000000000000000000005afe";
  const books: IndexedOrderBooks = {
    fills: [
      bookFill({ open: T0, at: T0, maker: "0x00000000000000000000000000000000000000bb", taker: safe, usd: 1_000_000 }),
    ],
    series: [bookSeries(USDC_BOOK, T0, false)],
    collateral: [],
  };
  // The Safe is a contract on mainnet (deployed on both chains), and so is the swap trader.
  const { deps, cfg, store, chain, checks } = setup(now, [swap({})], {
    books,
    contracts: [safe, "0x000000000000000000000000000000000000a11c"],
  });
  const r = await run(deps, cfg, now);
  assert.equal(r.action, "set-root");
  const tree = (await store.getJson<{ claims: Record<string, unknown> }>(treeKey(chain.root)))!;
  assert.ok(tree.claims[safe], "the Base-only wallet has its leaf");
  assert.ok(!checks.includes(safe), "and was never sent to the mainnet check");
  assert.deepEqual(r.held, ["0x000000000000000000000000000000000000a11c"]);
  const file = (await store.getJson<{ mainnetAccounts: string[] }>("state/periods/000001.json"))!;
  assert.deepEqual(file.mainnetAccounts, ["0x000000000000000000000000000000000000a11c"]);
});

test("a period waits for the Base indexer too", async () => {
  const now = T0 + 3 * PERIOD_SECONDS + 3600;
  const { deps, cfg } = setup(now, [swap({})], { baseTs: T0 + PERIOD_SECONDS + 100 });
  // The head start needs Base past T0 + lag, which it is; period 1 is still inside Base's lag.
  const r = await run(deps, cfg, now);
  assert.deepEqual(r.closedPeriods, []);
});

test("no activity mints nothing", async () => {
  const now = T0 + 3 * PERIOD_SECONDS + 3600;
  const { deps, cfg, store } = setup(now, []);
  const r = await run(deps, cfg, now);
  assert.deepEqual(r.closedPeriods, [1, 2, 3]);
  for (const p of ["000001", "000002", "000003"]) {
    assert.deepEqual((await store.getJson<{ credits: object }>(`state/periods/${p}.json`))!.credits, {});
  }
});

test("a whale is held to the week's cap; everyone in the period scales down together", async () => {
  const now = T0 + PERIOD_SECONDS + 3600;
  const whale = swap({ originalBuyer: "0x00000000000000000000000000000000000000f1", buyerCollateral: "100000000000000", swapTerm: 90 * DAY }); // $100M, 90d
  const small = swap({});
  const { deps, cfg, store } = setup(now, [whale, small]);
  await run(deps, cfg, now);
  const p1 = (await store.getJson<{ ceiling: string; credits: Record<string, string> }>("state/periods/000001.json"))!;
  const spent = Object.values(p1.credits).reduce((s, v) => s + BigInt(v), 0n);
  assert.equal(p1.ceiling, ((SEASONS[0].pot * 500n) / 10_000n).toString());
  assert.ok(spent <= BigInt(p1.ceiling));
  assert.ok(spent > (BigInt(p1.ceiling) * 999n) / 1000n, "the cap is used, not wasted");
  assert.ok(BigInt(p1.credits[small.originalBuyer]) < 21_000n * 10n ** 18n, "scaled below its unscaled 21,000");
});

test("a new holder past a milestone changes the rate from the next period", async () => {
  const now = T0 + 2 * PERIOD_SECONDS + 3600;
  const newcomer = swap({ originalBuyer: "0x0000000000000000000000000000000000000b0b", entryTimestamp: T0 });
  // Early holders: 0x…bea7 (beta KTK) and 0x…a11c (Season 0). The newcomer's 500 weighted $-days in
  // period 1 make it the third holder, which ends the 42 rung.
  const seasons: SeasonPlan[] = [{ ...SEASONS[0], untilHolders: 10, ladder: [{ belowHolders: 3, rate: 42 }, { belowHolders: 10, rate: 1 }] }];
  const { deps, cfg, store } = setup(now, [swap({}), newcomer]);
  const r = await run(deps, { ...cfg, seasons }, now);
  const p1 = (await store.getJson<{ rate: number; holdersAtStart: number }>("state/periods/000001.json"))!;
  const p2 = (await store.getJson<{ rate: number; holdersAtStart: number }>("state/periods/000002.json"))!;
  assert.deepEqual([p1.holdersAtStart, p1.rate], [2, 42]);
  assert.deepEqual([p2.holdersAtStart, p2.rate], [3, 1]);
  const latest = (await store.getJson<{ program: { holders: number; rate: number } }>(LATEST_KEY))!;
  assert.deepEqual([latest.program.holders, latest.program.rate], [3, 1]);
  assert.equal(r.action, "set-root");
});

test("a swap opened before T0 that loses after T0 gets the boost on its Season 1 days only", async () => {
  const now = T0 + 2 * PERIOD_SECONDS + 3600;
  // Opened 10 days before T0, 30-day term, closes at a loss at the end of period 1.
  const leg = swap({ entryTimestamp: T0 - 10 * DAY, status: "earlyExit", closedTimestamp: T0 + PERIOD_SECONDS, floatingRate: "40000000000000000", netRecipient: 0, amountSettled: "1" });
  const solo = setup(now, [leg]);
  await run(solo.deps, solo.cfg, now);
  const p2 = (await solo.store.getJson<{ rate: number; credits: Record<string, string> }>("state/periods/000002.json"))!;
  const { windowWeights, swapLegPosition } = await import("../../nextjs/utils/krystals/season1");
  const pos = { ...swapLegPosition(leg, 6, 1), start: T0 };
  const w = windowWeights([pos], T0 + PERIOD_SECONDS, T0 + 2 * PERIOD_SECONDS).get(leg.originalBuyer.toLowerCase())!;
  const quarterDay = PERIOD_SECONDS / DAY;
  assert.equal(Math.round(w), Math.round(1_000 * 2 * 9 * quarterDay), "9x on the 6 post-T0 hours, not the 10 pre-T0 days");
  // Alone in period 2, it earns its weight × the rate, never a whole budget.
  assert.equal(p2.credits[leg.originalBuyer.toLowerCase()], (BigInt(Math.round(w * p2.rate)) * 10n ** 18n).toString());
});

test("Season 0 is scored like the app's Points card: same scorer, indexer prices, as of T0", async () => {
  const now = T0 + PERIOD_SECONDS + 3600;
  const rows = [swap({})];
  const { deps, cfg, store } = setup(now, rows);
  await run(deps, cfg, now);
  const head = (await store.getJson<{ accounts: Record<string, { season0: string }> }>("state/head-start.json"))!;
  const expected = buildSeason0(
    rows.map(r => ({ ...r, trader: r.originalBuyer.toLowerCase(), token: r.token.toLowerCase() })),
    { decimals: () => 6, usdPrice: () => 0.9998 },
    { cutoffSec: T0 },
  );
  assert.equal(head.accounts[rows[0].originalBuyer.toLowerCase()].season0, expected.accounts[0].krystals.toString());
});

test("a head start built for another early share is refused, not reused", async () => {
  const now = T0 + PERIOD_SECONDS + 3600;
  const { deps, cfg, store, setHead } = setup(now);
  await run(deps, cfg, now);
  const key = "state/head-start.json";
  const file = (await store.getJson<Record<string, unknown>>(key))!;
  // As if left over from a run at 5% while the code now says 2%.
  store.files.set(key, JSON.stringify({ ...file, earlyTotal: ((EARLY_TOTAL * 5n) / 2n).toString() }));
  setHead(now + PERIOD_SECONDS);
  await assert.rejects(run(deps, cfg, now + PERIOD_SECONDS), /does not match/);
});

test("the head start waits for the Base indexer to pass T0", async () => {
  const now = T0 + PERIOD_SECONDS + 3600;
  const { deps, cfg, store } = setup(now, [swap({})], { baseTs: T0 + 60 });
  await assert.rejects(run(deps, cfg, now), /Base indexer .* has not passed T0/);
  assert.equal(store.files.has("state/head-start.json"), false, "nothing frozen");
});

test("missing token decimals stop the run before anything is written", async () => {
  const now = T0 + PERIOD_SECONDS + 3600;
  const { deps, cfg, store } = setup(now, [swap({ token: "0x1111111111111111111111111111111111111111" })]);
  await assert.rejects(run(deps, cfg, now), /no decimals/);
  assert.equal(store.files.size, 0);
});

test("a mainnet contract wallet is held until it has a Base recipient, then lands in full", async () => {
  const safe = "0x000000000000000000000000000000000000a11c";
  const now = T0 + 2 * PERIOD_SECONDS + 3600;
  const { deps, cfg, store, chain } = setup(now, [swap({})], { contracts: [safe] });
  const r1 = await run(deps, cfg, now);
  assert.deepEqual(r1.held, [safe]);
  const tree1 = (await store.getJson<{ claims: Record<string, unknown> }>(treeKey(r1.root!)))!;
  assert.equal(tree1.claims[safe], undefined, "no leaf at the unreachable address");

  const onBase = "0x0000000000000000000000000000000000000ba5";
  await store.putJson("config/recipients.json", { [safe]: onBase });
  const r2 = await run(deps, cfg, now);
  assert.deepEqual(r2.held, []);
  const tree2 = (await store.getJson<{ claims: Record<string, { cumulative: string }> }>(treeKey(r2.root!)))!;
  assert.ok(BigInt(tree2.claims[onBase].cumulative) > 0n, "everything earned while held lands at the recipient");
  assert.equal(chain.txs.length, 2);
});

test("remapping a wallet that already has a leaf is refused", async () => {
  const now = T0 + PERIOD_SECONDS + 3600;
  const { deps, cfg, store, chain } = setup(now);
  await run(deps, cfg, now);
  await store.putJson("config/recipients.json", { "0x000000000000000000000000000000000000a11c": "0x0000000000000000000000000000000000000ba5" });
  await assert.rejects(run(deps, cfg, now), /would fall/);
  assert.equal(chain.txs.length, 1);
});

test("routing never changes: a leafed account that later reads as a contract keeps its leaf", async () => {
  const buyer = "0x000000000000000000000000000000000000a11c";
  const t1 = T0 + PERIOD_SECONDS + 3600;
  const { deps, cfg, chain, opts, setHead } = setup(t1);
  await run(deps, cfg, t1);
  opts.contracts = [buyer]; // e.g. a counterfactual smart account deployed after its first leaf
  const t2 = T0 + 3 * PERIOD_SECONDS + 3600;
  setHead(t2);
  const r = await run(deps, cfg, t2);
  assert.equal(r.action, "set-root");
  assert.deepEqual(r.held, []);
  assert.equal(chain.txs.length, 2);
});

test("each account's contract check is asked once and recorded", async () => {
  const t1 = T0 + PERIOD_SECONDS + 3600;
  const { deps, cfg, checks, store, setHead } = setup(t1);
  await run(deps, cfg, t1);
  const first = checks.length;
  assert.ok(first > 0);
  assert.ok((await store.listKeys("state/accounts/")).length > 0);
  setHead(T0 + 4 * PERIOD_SECONDS + 3600);
  await run(deps, cfg, T0 + 4 * PERIOD_SECONDS + 3600);
  assert.equal(checks.length, first, "no repeat checks");
});

test("KTK on Base doesn't skip the check: a mainnet contract wallet that also holds beta KTK is held", async () => {
  // 0x…bea7 holds beta KTK in the fixture; give it mainnet Points too and make it a contract on mainnet.
  const both = "0x000000000000000000000000000000000000bea7";
  const now = T0 + PERIOD_SECONDS + 3600;
  const { deps, cfg, store } = setup(now, [swap({ originalBuyer: both })], { contracts: [both] });
  const r = await run(deps, cfg, now);
  assert.deepEqual(r.held, [both]);
  await store.putJson("config/recipients.json", { [both]: both }); // it does control the address on Base
  const r2 = await run(deps, cfg, now);
  assert.deepEqual(r2.held, []);
  const tree = (await store.getJson<{ claims: Record<string, { cumulative: string }> }>(treeKey(r2.root!)))!;
  assert.ok(BigInt(tree.claims[both].cumulative) > 0n);
});

test("beta-only wallets are never sent to the mainnet check", async () => {
  const now = T0 + PERIOD_SECONDS + 3600;
  const { deps, cfg, checks } = setup(now);
  await run(deps, cfg, now);
  assert.equal(checks.includes("0x000000000000000000000000000000000000bea7"), false);
});
