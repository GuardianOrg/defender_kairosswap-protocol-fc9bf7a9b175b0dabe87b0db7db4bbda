/**
 * One Krystals run: close every finished 6-hour period, rebuild the cumulative tree, publish it,
 * and set the root on the distributor. Safe to run any number of times, at any time:
 *
 *   - Nothing is cached locally. Each run reads its state from S3 (the head start and every closed
 *     period) and from the chain (the current root).
 *   - The head start and each closed period are written once, with a conditional put (S3
 *     If-None-Match), and never recomputed. A second run, or two runs at once, cannot change them.
 *   - A period closes only once the indexer has passed its end (plus a lag), so late events
 *     are not missed.
 *   - The tree is a pure function of those files. Its file is uploaded before the root is set, so a
 *     root on-chain always has its proofs published.
 *   - The root is set only when it differs from the chain's, after re-reading the chain. The new
 *     tree must keep every leaf at or above the previous published tree, keep the total at or
 *     above the chain's, and stay under the contract's immutable maxTotalCumulative.
 *
 * All IO goes through `RunDeps`, so `run.test.ts` drives this with in-memory fakes.
 */
import { krystalsOrderBookChains, krystalsSwapChains } from "../../nextjs/krystals_config";
import { auditKrystalsTree, buildKrystalsTree, type KrystalsTreeFile } from "../../nextjs/utils/krystals/merkle";
import { buildSeason0 } from "../../nextjs/utils/krystals/season0";
import {
  EARLY_TOTAL,
  HOLDER_MIN_WEIGHT,
  PERIOD_SECONDS,
  SEASONS,
  type IndexedOrderBooks,
  type IndexedSwapLeg,
  type PeriodTerms,
  type ProgramStatus,
  type SeasonPlan,
  type SeasonRules,
  advance,
  bookCatchUp,
  headStartTopUps,
  initialProgress,
  orderBookDepositPositions,
  orderBookPositions,
  payPeriod,
  periodTerms,
  programStatus,
  swapLegPosition,
  windowWeights,
} from "../../nextjs/utils/krystals/season1";
import type { LeaderboardPricing, LeaderboardSwap } from "../../nextjs/utils/leaderboard";

export const SCORER_VERSION = "season1-v4";

export type Hex = `0x${string}`;

export interface RunStore {
  getJson<T>(key: string): Promise<T | null>;
  /** Writes only if the key does not exist yet. Returns false when it already existed. */
  putJsonOnce(key: string, value: unknown, publicRead?: boolean): Promise<boolean>;
  /** Overwrites. Used only for `latest.json`, which is derived and safe to rewrite. */
  putJson(key: string, value: unknown, publicRead?: boolean): Promise<void>;
  listKeys(prefix: string): Promise<string[]>;
}

/** A swap leg with the extra fields Season 0 scoring needs. */
export interface IndexedSwap extends IndexedSwapLeg {
  buyerCollateral: string;
}

export interface RunIndexer {
  /** The newest block the indexer has processed on `chain` (its indexer key: "mainnet", "base"). */
  head(chain: string): Promise<{ block: number; timestamp: number }>;
  /**
   * Every swap leg in the Points markets, with per-token decimals. `prices` (stablecoins at par) score
   * Season 1; `s0Prices` are the indexer's prices the app's Points use, for the Season 0 head start.
   */
  swaps(): Promise<{
    rows: IndexedSwap[];
    decimals: Record<string, number>;
    prices: Record<string, number>;
    s0Prices: Record<string, number>;
  }>;
  /** Every order book's fills, series and collateral flows (all books; krystals_config.ts picks who earns). */
  orderBooks(): Promise<IndexedOrderBooks>;
  /** KTK balances on Base as of `cutoffSec` (from transfer history), lowercased address → 18-decimal units. */
  ktkBalancesAt(cutoffSec: number): Promise<Map<string, bigint>>;
}

/** Mainnet account facts the publisher needs (a contract wallet may not exist at its address on Base). */
export interface RunMainnet {
  /** True for a contract (an EIP-7702-delegated EOA is not one). */
  isContract(address: string): Promise<boolean>;
}

export interface RunChain {
  chainId: number;
  distributor: Hex;
  merkleRoot(): Promise<Hex>;
  totalCumulative(): Promise<bigint>;
  maxTotalCumulative(): Promise<bigint>;
  /** Sends setRoot and waits for it to be mined; returns the tx hash. */
  setRoot(root: Hex, total: bigint): Promise<string>;
}

export interface RunConfig {
  /** Season 1 start, unix seconds. Period 1 is [t0, t0 + 6h). */
  t0: number;
  /** Lowercased wallets that earn nothing (team, treasury, deployer). */
  insiders: ReadonlySet<string>;
  writesEnabled: boolean;
  /** A period closes only when the indexer head is at least this far past its end. */
  indexerLagSec: number;
  /** Bounds one run's work; a backlog is finished by the next runs. */
  maxPeriodsPerRun: number;
  /** The seasons; defaults to SEASONS (tests pass their own). */
  seasons?: readonly SeasonPlan[];
}

export interface RunDeps {
  store: RunStore;
  indexer: RunIndexer;
  chain: RunChain;
  mainnet: RunMainnet;
  log: (message: string) => void;
}

interface HeadStartFile {
  version: 2;
  t0: number;
  /** EARLY_TOTAL the top-ups were scaled to; a file for another share is refused, never reused. */
  earlyTotal: string;
  indexerBlock: number;
  /** account → { held on Base at T0, Season 0 Krystals, top-up minted by the distributor } */
  accounts: Record<string, { ktk: string; season0: string; topUp: string }>;
}

interface PeriodFile {
  version: 2;
  scorer: string;
  period: number;
  from: number;
  to: number;
  /** The terms this period was scored with; replaying SEASONS must give the same on every run. */
  season: number;
  rate: number;
  ceiling: string;
  holdersAtStart: number;
  /** Null once every season has ended (weights still count toward holders). */
  rules: SeasonRules | null;
  /** account → weighted $-days in the period; decides who becomes a holder. */
  weights: Record<string, number>;
  /** account → Krystals credited for the period (18-decimal units). */
  credits: Record<string, string>;
  /**
   * Accounts with swap (mainnet) weight in the period; the rest earned on Base order books only.
   * Absent before season1-v3, when every credit came from a mainnet swap.
   */
  mainnetAccounts?: string[];
  /**
   * The checkpoint, the first period scored by season1-v4: account → order book weight owed for every earlier period
   * (`bookCatchUp`), already included in `weights`. Present on that one period only; its presence marks it paid.
   */
  catchUp?: Record<string, number>;
}

export interface LatestFile {
  root: Hex;
  totalCumulative: string;
  /** Last closed period and when it ended; the UI ticks forward from here. */
  period: number;
  periodEnd: number;
  /** account → Krystals per second over the last closed period, for the live estimate. */
  ratePerSecond: Record<string, string>;
  /** Season, holders, current rate and next cliff, as of the next period. */
  program: ProgramStatus;
  chainId: number;
  distributor: Hex;
}

export interface RunResult {
  closedPeriods: number[];
  /** Mainnet contract wallets with Krystals but no Base recipient in config/recipients.json: kept out of the tree. */
  held?: string[];
  lastPeriod: number;
  root: Hex | null;
  totalCumulative: string;
  action: "before-t0" | "no-leaves" | "unchanged" | "set-root" | "dry-run";
  txHash?: string;
}

const HEAD_START_KEY = "state/head-start.json";
const periodKey = (p: number) => `state/periods/${String(p).padStart(6, "0")}.json`;
export const treeKey = (root: string) => `trees/${root.toLowerCase()}.json`;
export const LATEST_KEY = "latest.json";
/** Operator-maintained: mainnet contract wallet → Base recipient. Add entries; never change one. */
export const RECIPIENTS_KEY = "config/recipients.json";
/** Write-once contract-wallet decisions, one file per mainnet account. */
const ACCOUNTS_PREFIX = "state/accounts/";

/** Key-sorted JSON, so equal rules compare equal whatever order their keys were written in. */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_k, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)))
      : v,
  );

const toBig = (record: Record<string, string>) => new Map(Object.entries(record).map(([k, v]) => [k, BigInt(v)]));
const toStrings = (map: ReadonlyMap<string, bigint>) =>
  Object.fromEntries([...map].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => [k, v.toString()]));

const pricingOf = (decimals: Record<string, number>, prices: Record<string, number>): LeaderboardPricing => ({
  decimals: token => decimals[token],
  usdPrice: token => prices[token] ?? 1,
});

function toLeaderboardSwap(row: IndexedSwap): LeaderboardSwap {
  return {
    trader: row.originalBuyer.toLowerCase(),
    token: row.token.toLowerCase(),
    notionalAmount: row.notionalAmount,
    buyerCollateral: row.buyerCollateral,
    entryTimestamp: row.entryTimestamp,
    swapTerm: row.swapTerm,
    status: row.status,
    closedTimestamp: row.closedTimestamp,
  };
}

/** A stored head start is only reused for the same T0 and the same early share it was built with. */
function checkHeadStart(file: HeadStartFile, cfg: RunConfig): HeadStartFile {
  if (file.version !== 2 || file.t0 !== cfg.t0 || file.earlyTotal !== EARLY_TOTAL.toString()) {
    throw new Error(
      `${HEAD_START_KEY} (version ${file.version}, t0 ${file.t0}, earlyTotal ${file.earlyTotal}) does not match ` +
        `T0 ${cfg.t0} and EARLY_TOTAL ${EARLY_TOTAL}; archive the old state before running`,
    );
  }
  return file;
}

/**
 * A closed period must replay: the same season, rate and ceiling SEASONS gives today from the
 * periods before it, the same rules, and credits within its ceiling. Anything else means the table
 * was edited for a season that has started, which would silently change what was already paid.
 */
/** A checkpoint's credits less its catch-up: each account's credit × the share of its weight it accrued itself. */
function withoutCatchUp(credits: Map<string, bigint>, weights: Record<string, number>, catchUp: Record<string, number>) {
  const SCALE = 1_000_000_000;
  return new Map(
    [...credits].map(([account, credit]) => {
      const weight = weights[account] ?? 0;
      const own = Math.max(0, weight - (catchUp[account] ?? 0));
      return [account, weight > 0 ? (credit * BigInt(Math.round((own / weight) * SCALE))) / BigInt(SCALE) : 0n];
    }),
  );
}

function checkPeriod(file: PeriodFile, p: number, terms: PeriodTerms, holdersAtStart: number) {
  if (file.version !== 2) throw new Error(`period ${p} is a version ${file.version} file; archive the old state before running`);
  const recorded = canonical({ season: file.season, rate: file.rate, ceiling: file.ceiling, holders: file.holdersAtStart, rules: file.rules });
  const expected = canonical({ season: terms.season, rate: terms.rate, ceiling: terms.ceiling.toString(), holders: holdersAtStart, rules: terms.rules });
  if (recorded !== expected) {
    throw new Error(
      `period ${p} was scored with ${recorded} but SEASONS now gives ${expected}. Changes must start at a future ` +
        `season; restore the table.`,
    );
  }
  const spent = Object.values(file.credits).reduce((sum, v) => sum + BigInt(v), 0n);
  if (spent > BigInt(file.ceiling)) throw new Error(`period ${p} credits ${spent} exceed its ceiling ${file.ceiling}`);
}

/** Head start: beta KTK on Base + Season 0 Points at T0, scaled to EARLY_SHARE_BPS of the cap. Written once. */
async function ensureHeadStart(deps: RunDeps, cfg: RunConfig, swaps: Awaited<ReturnType<RunIndexer["swaps"]>>, headBlock: number) {
  const existing = await deps.store.getJson<HeadStartFile>(HEAD_START_KEY);
  if (existing) return checkHeadStart(existing, cfg);

  // Base balances exactly as of T0, and only once Base is indexed past it: a lagging Base indexer
  // must not freeze an incomplete beta cohort into a file that is never recomputed.
  const base = await deps.indexer.head("base");
  if (base.timestamp < cfg.t0 + cfg.indexerLagSec) {
    throw new Error(`Base indexer at ${base.timestamp} has not passed T0 ${cfg.t0} + ${cfg.indexerLagSec}s; head start not written`);
  }
  const ktk = await deps.indexer.ktkBalancesAt(cfg.t0);
  // The same scorer and prices as the app's Points card, as of T0.
  const season0 = buildSeason0(swaps.rows.map(toLeaderboardSwap), pricingOf(swaps.decimals, swaps.s0Prices), {
    cutoffSec: cfg.t0,
    exclude: cfg.insiders,
  });
  const early = new Map<string, bigint>();
  const held = new Map<string, bigint>();
  for (const [account, balance] of ktk) {
    if (cfg.insiders.has(account) || balance === 0n) continue;
    held.set(account, balance);
    early.set(account, balance);
  }
  const s0 = new Map(season0.accounts.map(a => [a.account, a.krystals]));
  for (const [account, krystals] of s0) early.set(account, (early.get(account) ?? 0n) + krystals);
  const topUps = headStartTopUps(early, held);

  const file: HeadStartFile = {
    version: 2,
    t0: cfg.t0,
    earlyTotal: EARLY_TOTAL.toString(),
    indexerBlock: headBlock,
    accounts: Object.fromEntries(
      [...early.keys()].sort().map(account => [
        account,
        {
          ktk: (held.get(account) ?? 0n).toString(),
          season0: (s0.get(account) ?? 0n).toString(),
          topUp: (topUps.get(account) ?? 0n).toString(),
        },
      ]),
    ),
  };
  if (await deps.store.putJsonOnce(HEAD_START_KEY, file)) {
    deps.log(`head start written: ${early.size} early wallets`);
    return file;
  }
  // Another run wrote it first; use theirs so every run builds on the same file.
  const winner = await deps.store.getJson<HeadStartFile>(HEAD_START_KEY);
  if (!winner) throw new Error("head start vanished after a conflicting write");
  checkHeadStart(winner, cfg);
  return winner;
}

export async function run(deps: RunDeps, cfg: RunConfig, nowSec: number): Promise<RunResult> {
  const { store, indexer, chain, log } = deps;
  if (nowSec < cfg.t0) {
    return { closedPeriods: [], lastPeriod: 0, root: null, totalCumulative: "0", action: "before-t0" };
  }

  // The swap chains' heads (krystals_config.ts): the head start is built from their swaps.
  const swapHeads = await Promise.all(krystalsSwapChains().map(c => indexer.head(c.indexer)));
  if (swapHeads.length === 0) throw new Error("krystals_config.ts lists no swap chain");
  const head = swapHeads.reduce((a, b) => (b.timestamp < a.timestamp ? b : a));
  if (head.timestamp < cfg.t0) throw new Error(`indexer at ${head.timestamp} has not reached T0 ${cfg.t0}`);
  const swaps = await indexer.swaps();
  // Validate inputs before anything is written: the scorer silently skips swaps it can't price,
  // which would freeze a short head start or period.
  const missing = [...new Set(swaps.rows.map(r => r.token.toLowerCase()))].filter(t => swaps.decimals[t] === undefined);
  if (missing.length) throw new Error(`no decimals for swap token(s) ${missing.join(", ")}; nothing written`);
  const headStart = await ensureHeadStart(deps, cfg, swaps, head.block);

  // ── Inputs ───────────────────────────────────────────────────────────────────────────────────
  // A period closes once every chain that earns (krystals_config.ts) is indexed past it.
  const bookHeads = await Promise.all(krystalsOrderBookChains().map(c => indexer.head(c.indexer)));
  const indexedTo = Math.min(head.timestamp, ...bookHeads.map(h => h.timestamp)) - cfg.indexerLagSec;
  const closable = Math.floor((Math.min(nowSec, indexedTo) - cfg.t0) / PERIOD_SECONDS);
  const have = new Set(
    (await store.listKeys("state/periods/"))
      .map(key => Number(key.match(/(\d{6})\.json$/)?.[1]))
      .filter(Number.isInteger),
  );
  const pricing = pricingOf(swaps.decimals, swaps.prices);
  const swapPositions = swaps.rows
    .filter(row => !cfg.insiders.has(row.originalBuyer.toLowerCase()))
    .map(row => {
      const token = row.token.toLowerCase();
      const decimals = pricing.decimals(token);
      if (decimals === undefined) throw new Error(`no decimals for swap token ${token}`);
      const position = swapLegPosition(row, decimals, pricing.usdPrice(token));
      // Days before T0 belong to Season 0 (the head start); Season 1, loss boost included, starts at T0.
      return { ...position, start: Math.max(position.start, cfg.t0) };
    });
  const books = await indexer.orderBooks();
  const season1 = <P extends { account: string; start: number }>(ps: P[]) =>
    ps.filter(p => !cfg.insiders.has(p.account)).map(p => ({ ...p, start: Math.max(p.start, cfg.t0) }));
  const bookPositions = season1(orderBookPositions(books));
  const positions = [...swapPositions, ...bookPositions];
  const table = cfg.seasons ?? SEASONS;
  const fallbackRules = table[table.length - 1].rules;
  // Order book trades before the checkpoint, and what season1-v3 periods already credited for them (bookCatchUp).
  const closedSoFar: { scorer: string; from: number; to: number; rules: SeasonRules | null }[] = [];
  let caughtUp = false;

  // ── Walk every period in order: replay the closed ones, close the next ones ──────────────────
  // Holders and the season's spend come from the files alone, so each period's terms are a pure
  // function of the ones before it. A closed period whose terms no longer replay stops the run.
  const cumulative = new Map<string, bigint>();
  for (const [account, entry] of Object.entries(headStart.accounts)) {
    if (BigInt(entry.topUp) > 0n) cumulative.set(account, BigInt(entry.topUp));
  }
  // Accounts with Krystals earned on mainnet (Season 0 Points or a swap credit). Only these can be
  // a mainnet wallet that doesn't exist at the same address on Base; beta-only Krystals came from Base.
  const mainnetOrigin = new Set(
    Object.entries(headStart.accounts)
      .filter(([, e]) => BigInt(e.season0) > 0n)
      .map(([a]) => a),
  );
  // Every early wallet is a holder from the start; others once their lifetime weight reaches the minimum.
  const holders = new Set(Object.keys(headStart.accounts));
  const lifetime = new Map<string, number>();
  let progress = initialProgress(holders.size, table);
  let lastCredits = new Map<string, bigint>();
  const closedPeriods: number[] = [];
  let lastPeriod = 0;
  // Every closed period is replayed on every run: read them in parallel, not one GET at a time.
  const stored = new Map<number, PeriodFile | null>();
  const listed = [...have].sort((a, b) => a - b);
  for (let i = 0; i < listed.length; i += 32) {
    const batch = listed.slice(i, i + 32);
    const files = await Promise.all(batch.map(p => store.getJson<PeriodFile>(periodKey(p))));
    batch.forEach((p, j) => stored.set(p, files[j]));
  }
  for (let p = 1; ; p++) {
    const from = cfg.t0 + (p - 1) * PERIOD_SECONDS;
    const to = from + PERIOD_SECONDS;
    const terms = periodTerms(progress, p, table);
    let file: PeriodFile | null = null;
    if (have.has(p)) {
      file = stored.get(p) ?? null;
      if (!file) throw new Error(`period ${p} listed but unreadable`);
    } else if (p <= closable && closedPeriods.length < cfg.maxPeriodsPerRun) {
      const weights = windowWeights(positions, from, to, terms.rules ?? fallbackRules);
      // The checkpoint: the first period this scorer closes also pays every earlier order book trade, once.
      const catchUp = caughtUp
        ? null
        : bookCatchUp(bookPositions, season1(orderBookDepositPositions(books)), closedSoFar, fallbackRules);
      for (const [account, w] of catchUp ?? []) weights.set(account, (weights.get(account) ?? 0) + w);
      const credits = payPeriod(weights, terms.rate, terms.ceiling);
      const mainnetAccounts = [...windowWeights(swapPositions, from, to, terms.rules ?? fallbackRules).keys()].sort();
      const fresh: PeriodFile = {
        version: 2,
        scorer: SCORER_VERSION,
        period: p,
        from,
        to,
        season: terms.season,
        rate: terms.rate,
        ceiling: terms.ceiling.toString(),
        holdersAtStart: progress.holders,
        rules: terms.rules,
        weights: Object.fromEntries([...weights].sort(([a], [b]) => (a < b ? -1 : 1))),
        credits: toStrings(credits),
        mainnetAccounts,
        ...(catchUp ? { catchUp: Object.fromEntries([...catchUp].sort(([a], [b]) => (a < b ? -1 : 1))) } : {}),
      };
      if (await store.putJsonOnce(periodKey(p), fresh)) {
        closedPeriods.push(p);
        file = fresh;
      } else {
        // Another run closed it first; build on theirs.
        file = await store.getJson<PeriodFile>(periodKey(p));
        if (!file) throw new Error(`period ${p} vanished after a conflicting write`);
      }
      have.add(p);
    } else {
      break;
    }
    checkPeriod(file, p, terms, progress.holders);
    closedSoFar.push({ scorer: file.scorer, from: file.from, to: file.to, rules: file.rules });
    if (file.catchUp) caughtUp = true;

    const credits = toBig(file.credits);
    const fromMainnet = file.mainnetAccounts ? new Set(file.mainnetAccounts) : null;
    let minted = 0n;
    for (const [account, amount] of credits) {
      cumulative.set(account, (cumulative.get(account) ?? 0n) + amount);
      // Base order book earnings come from an address the wallet controls on Base: no mainnet check.
      if (!fromMainnet || fromMainnet.has(account)) mainnetOrigin.add(account);
      minted += amount;
    }
    for (const [account, w] of Object.entries(file.weights)) {
      const total = (lifetime.get(account) ?? 0) + w;
      lifetime.set(account, total);
      if (total >= HOLDER_MIN_WEIGHT) holders.add(account);
    }
    progress = advance(progress, p, minted, holders.size, table);
    // The live rate is the period's own accrual: a checkpoint's catch-up is paid once, not per second.
    lastCredits = file.catchUp ? withoutCatchUp(credits, file.weights, file.catchUp) : credits;
    lastPeriod = p;
  }
  if (closedPeriods.length) log(`closed periods ${closedPeriods[0]}..${closedPeriods[closedPeriods.length - 1]}`);
  const stray = [...have].filter(p => p > lastPeriod);
  if (stray.length) throw new Error(`period files are not contiguous: ${stray.join(",")} after ${lastPeriod}`);
  if (cumulative.size === 0) {
    return { closedPeriods, lastPeriod, root: null, totalCumulative: "0", action: "no-leaves" };
  }

  // ── Base recipients: a mainnet contract wallet (e.g. a Safe) may not exist at its address on Base ─
  // config/recipients.json maps such a wallet to a Base address (or to itself, when it does control
  // that address on Base); add a mapping before the wallet
  // ever has a leaf (changing one later would lower a published leaf, which the check below refuses).
  // A mainnet contract wallet without a mapping is held out of the tree; its credits keep
  // accumulating in the period files and land in full once it is mapped.
  const recipients = Object.fromEntries(
    Object.entries((await store.getJson<Record<string, string>>(RECIPIENTS_KEY)) ?? {}).map(([from, to]) => {
      if (!/^0x[0-9a-fA-F]{40}$/.test(to)) throw new Error(`recipients.json: ${from} maps to an invalid address ${to}`);
      return [from.toLowerCase(), to.toLowerCase()];
    }),
  );
  // Routing must never change once decided, or a published leaf could fall (blocking every root) or
  // land at an unreachable address for good. So: an account already in the published tree keeps
  // routing to itself, and each contract check is recorded once (state/accounts/) and never re-asked.
  const onchainRootForRouting = await chain.merkleRoot();
  const published = /^0x0+$/.test(onchainRootForRouting)
    ? null
    : await store.getJson<KrystalsTreeFile>(treeKey(onchainRootForRouting));
  const decided = new Map<string, boolean>();
  for (const key of await store.listKeys(ACCOUNTS_PREFIX)) {
    const file = await store.getJson<{ contract: boolean }>(key);
    if (file) decided.set(key.slice(ACCOUNTS_PREFIX.length, -".json".length), file.contract);
  }
  const isContract = async (account: string): Promise<boolean> => {
    if (!decided.has(account)) {
      const contract = await deps.mainnet.isContract(account);
      // Write-once: a concurrent run's earlier answer wins.
      if (!(await store.putJsonOnce(`${ACCOUNTS_PREFIX}${account}.json`, { contract }))) {
        decided.set(account, (await store.getJson<{ contract: boolean }>(`${ACCOUNTS_PREFIX}${account}.json`))!.contract);
      } else {
        decided.set(account, contract);
      }
    }
    return decided.get(account)!;
  };
  const destination = async (account: string): Promise<string | null> => {
    if (recipients[account]) return recipients[account];
    if (published?.claims[account]) return account; // already has a leaf: never re-route it
    // Beta-only Krystals were earned on Base at this address. Anything earned on mainnet needs the
    // check, even when the address also holds KTK: KTK can be minted to an address nobody controls on Base.
    if (!mainnetOrigin.has(account)) return account;
    return (await isContract(account)) ? null : account;
  };
  const leaves = new Map<string, bigint>();
  const held: string[] = [];
  for (const [account, amount] of cumulative) {
    const to = await destination(account);
    if (to === null) held.push(account);
    else leaves.set(to, (leaves.get(to) ?? 0n) + amount);
  }
  if (held.length) log(`holding ${held.length} mainnet contract wallet(s) without a Base recipient: ${held.join(", ")}`);
  if (leaves.size === 0) {
    return { closedPeriods, lastPeriod, root: null, totalCumulative: "0", action: "no-leaves", held };
  }
  const rates = new Map<string, bigint>();
  for (const [account, amount] of lastCredits) {
    const to = await destination(account);
    if (to !== null) rates.set(to, (rates.get(to) ?? 0n) + amount / BigInt(PERIOD_SECONDS));
  }

  const tree = buildKrystalsTree(
    { chainId: chain.chainId, distributor: chain.distributor },
    [...leaves].map(([account, amount]) => ({ account: account as Hex, cumulative: amount })),
  );
  const problems = auditKrystalsTree(tree);
  if (problems.length) throw new Error(`tree failed its audit: ${problems.join("; ")}`);
  const total = BigInt(tree.totalCumulative);

  // ── Invariants against what is already published ─────────────────────────────────────────────
  const [onchainRoot, onchainTotal, maxTotal] = await Promise.all([
    chain.merkleRoot(),
    chain.totalCumulative(),
    chain.maxTotalCumulative(),
  ]);
  if (total > maxTotal) throw new Error(`total ${total} exceeds the distributor's max ${maxTotal}`);
  if (total < onchainTotal) throw new Error(`total ${total} is below the published ${onchainTotal}`);
  if (/^0x0+$/.test(onchainRoot) === false) {
    const previous = await store.getJson<KrystalsTreeFile>(treeKey(onchainRoot));
    if (!previous) throw new Error(`published root ${onchainRoot} has no tree file in the store`);
    for (const [account, claim] of Object.entries(previous.claims)) {
      const now = BigInt(tree.claims[account]?.cumulative ?? "0");
      if (now < BigInt(claim.cumulative)) {
        throw new Error(
          `leaf ${account} would fall from ${claim.cumulative} to ${now}. A published leaf can't move: if ` +
            `${RECIPIENTS_KEY} maps it elsewhere, remove that entry.`,
        );
      }
    }
  }

  // ── Publish: tree first, then the root, then latest.json ─────────────────────────────────────
  await store.putJsonOnce(treeKey(tree.root), tree, true);
  const latest: LatestFile = {
    root: tree.root,
    totalCumulative: tree.totalCumulative,
    period: lastPeriod,
    periodEnd: cfg.t0 + lastPeriod * PERIOD_SECONDS,
    ratePerSecond: toStrings(rates),
    program: programStatus(progress, table),
    chainId: chain.chainId,
    distributor: chain.distributor,
  };
  const result = { closedPeriods, lastPeriod, root: tree.root, totalCumulative: tree.totalCumulative, held };

  if (onchainRoot.toLowerCase() === tree.root.toLowerCase()) {
    await store.putJson(LATEST_KEY, latest, true);
    return { ...result, action: "unchanged" };
  }
  if (!cfg.writesEnabled) {
    log(`dry run: would setRoot(${tree.root}, ${tree.totalCumulative})`);
    return { ...result, action: "dry-run" };
  }
  // Re-read right before sending: another run may have set this root since the reads above.
  if ((await chain.merkleRoot()).toLowerCase() === tree.root.toLowerCase()) {
    await store.putJson(LATEST_KEY, latest, true);
    return { ...result, action: "unchanged" };
  }
  const txHash = await chain.setRoot(tree.root, total);
  await store.putJson(LATEST_KEY, latest, true);
  log(`setRoot ${tree.root} total ${tree.totalCumulative} (tx ${txHash})`);
  return { ...result, action: "set-root", txHash };
}
