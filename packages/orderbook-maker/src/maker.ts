import fs from "fs";
import path from "path";
import readline from "readline";
import { Contract, MaxUint256, type Provider, type Signer, formatEther, getAddress } from "ethers";
import { BOOKS, type BookDeployment, type BookName, revertReason } from "./books";
import { type Notifier, noNotifier } from "./notify";
import { type IndexReader, blockAtOrBefore, indexReader } from "./rates";
import { type SheetControls, fetchSheet } from "./sheet";
import {
  type Band,
  type ForecastInput,
  type FundedLevel,
  PAY_FIXED,
  RECEIVE_FIXED,
  type Side,
  type SizedLevel,
  type Strategy,
  TWAR_WINDOWS,
  allocate,
  capPastForecast,
  expectedSettlement,
  fitToRoom,
  forecastFrom,
  loadStrategy,
  planLadder,
  rateRange,
  reachable,
  sigmaAt,
  strategyFrom,
} from "./strategy";

/**
 * A market maker for the rate order books. Every `interval` seconds, for each book: opens the series if
 * it can, rolls the last series' collateral into it, tops up its own collateral, and keeps a two-sided
 * ladder around its forecast. Each pass that changes anything is one multicall.
 *
 * The strategy (strategy.ts, a JSON file of overrides, or a Google Sheet of them) sets:
 *   - the forecast of the rate a fill settles on: weights over the spot rate and trailing TWARs, scored
 *     by orderbook-backtest;
 *   - σ, how far the realized rate typically lands from the forecast, by time left in the series;
 *   - the collateral budget: the margin its position and quotes may use in a series. Each side's quotes
 *     share what the position leaves at that side's end of the band, by the ladder's weights, and the
 *     book's previewLock turns each level's share into notional. The bot keeps it in use, re-quoting
 *     after fills, and keeps the budget plus a buffer deposited;
 *   - the ladder: each level's edge in σ (0 is the nearest tick) and its weight;
 *   - the lean: as the position grows the ladder slides toward the side that brings it back, so the
 *     levels past the forecast (the unprofitable ones) are only ever on that side;
 *   - maxPosition, up to which the side adding to the position is quoted;
 *   - maxDailyLoss: once the series' position, marked at the forecast, has lost this much, only the side
 *     that reduces it is quoted.
 * The ladder is re-quoted when its centre moves requoteTicks, a quote fills, or every requoteMinutes (block
 * time), and each quote lapses quoteLifetimeMinutes after it is placed, so a bot that stops leaves nothing
 * fillable for long. A strategy file is re-read when it changes: the new strategy applies on the next
 * pass, and one that fails to load or validate is logged and ignored.
 *
 * A sheet (sheet.ts) is read every SHEET_POLL_MS instead, with a halt switch: halting, or the sheet going
 * unreadable for its staleMinutes, cancels the bot's quotes and pauses it (the taker too) until the sheet
 * clears it. Each fill of its quotes is logged to <fillsDir>/<book>-fills.jsonl with its edge when quoted
 * and when filled: the gap between them is what being picked off costs.
 *
 * For testing (packages/hardhat's orderbook-make on a fork or the kUSD books) it can also fill chosen
 * accounts' resting orders within fillWithinBp of the forecast, and a second account, the taker, trades
 * so the books see flow: about every takeEvery seconds it takes a random size on a random side at the best
 * price only. Past takerMaxPosition it only trades back towards flat. Production (main.ts) does neither.
 */
const HOUR = 3600;
const YEAR = 365 * 24 * HOUR;
const BP = 10n ** 14n; // one basis point, WAD
const MAX_FILLS = 32;
const MAX_MINT = 1_000_000n * 10n ** 6n; // MockERC20.mint's per-call limit
const UNIT_SCALE = 10n ** 45n;
const WAD = 10n ** 18n;
/** Funding indices are RAY, a billion times a WAD rate's scale. */
const FUNDING_SCALE = 10n ** 9n;
/** Random take sizes are whole multiples of this. */
const SIZE_STEP = 10_000n * 10n ** 6n;
/** The notional previewLock is asked about; a level's lock scales linearly from it. */
const PROBE_NOTIONAL = 1_000_000n * 10n ** 6n;
const MAX_UINT128 = 2n ** 128n - 1n;
/** Past index reads are cached per window in steps of this, so a TWAR moves at most this far. */
const PAST_STEP = 300;
/**
 * Failed passes in a row after which the bot cancels its quotes, so a bot that can't re-quote (a reverting
 * re-quote, an RPC that keeps failing) doesn't leave them resting at stale prices until they lapse.
 */
const CANCEL_AFTER_FAILURES = 3;
/**
 * How often --sheet is read, on its own timer: a halt or a new setting wakes the bot at once instead of
 * waiting out --interval, so it lands within this plus whatever pass is in flight.
 */
const SHEET_POLL_MS = 2_000;
/** How far back the bot claims ended series: past the book's 7-day oracle-failure grace. */
const ROLL_LOOKBACK = 8 * 24 * HOUR;
/** How long a book may go without quoting for want of an input (the feed, the forecast) before it is alerted. */
const IDLE_ALERT_MS = 30 * 60_000;
/** Hours after its end that a series still unable to finalize is alerted: its collateral can't roll. */
const FINALIZE_ALERT_HOURS = 4;
/** The share of maxPosition at which the position is alerted, and below which the alert clears. */
const POSITION_ALERT = 0.8;
const POSITION_CLEAR = 0.7;
/** How often the fills since the last digest are summarized to Slack. */
const FILL_DIGEST_MS = 60 * 60_000;
/** When (UTC hour) each book's daily summary goes to Slack. */
const DAILY_SUMMARY_UTC_HOUR = 13;
/** The test taker's deposit, kUSD or forked USDC: it only generates flow. */
const TAKER_DEPOSIT = 50_000n * 10n ** 6n;

export type Block = { number: number; timestamp: number };
export type Order = { id: bigint; owner: string; side: number; tick: number; remaining: bigint; goodTill: bigint };
/** An account the bot trades as, and the book connected to its signer. */
export type Actor = { address: string; book: any };

export type Opts = {
  fillWithinBp: number;
  maxTake: bigint;
  fillFrom: Set<string> | "any";
  takeEvery: number;
  takeMin: bigint;
  takeMax: bigint;
  takerMaxPosition: bigint;
  dryRun: boolean;
};

/** Fork-only actions a local test run supplies (packages/hardhat's orderbook-make on localhost). */
export type Hooks = {
  /** Before each pass: an idle fork mines a block so its clock keeps up with goodTill and the re-quote timer. */
  beforePass?: () => Promise<void>;
  /**
   * Funds a wallet short of collateral. Without it the bot mints the book's token (kUSD); a token that
   * can't be minted (real USDC) leaves it depositing what the wallet holds.
   */
  fund?: (actor: Actor, token: Contract, amount: bigint) => Promise<void>;
};

/** What loadMaker needs: where to read, where the fill log goes, any fork hooks, and where alerts go. */
type Env = { provider: Provider; fillsDir: string; hooks?: Hooks; notify?: Notifier };

export type MakerConfig = Env & {
  books: BookDeployment[];
  /** The maker's address, and its signer unless this is a dry run. */
  account: string;
  signer?: Signer;
  /** The taker's signer, for random takes (testing only). */
  taker?: Signer;
  opts: Opts;
  /** Seconds between passes. */
  interval: number;
  once?: boolean;
  /** A JSON file of strategy overrides (strategy.ts), re-read when it changes; or */
  strategyFile?: string;
  /** a Google Sheet of them with a halt switch (sheet.ts). */
  sheetUrl?: string;
  /** Whether a key that owns a book may trade on it: only on a local fork. */
  allowOwner?: boolean;
};

/** Runs the maker until stopped (or for one pass with `once`). */
export async function runMaker(c: MakerConfig) {
  const { opts } = c;
  const notify = c.notify ?? noNotifier;
  const bot = c.account.toLowerCase();
  const taker = c.taker && opts.takeEvery > 0 && !opts.dryRun ? (await c.taker.getAddress()).toLowerCase() : undefined;

  if (c.sheetUrl && c.strategyFile) throw new Error("A sheet and a strategy file are alternatives: pass one");
  const sheet: Sheet | undefined = c.sheetUrl
    ? {
        url: c.sheetUrl,
        controls: await fetchSheet(c.sheetUrl).catch((error: Error) => {
          throw new Error(`sheet: cannot read it (${error.message})`);
        }),
        readAt: Date.now(),
        error: undefined,
        strategies: new Map(),
        invalid: new Map(),
        wake: undefined,
        changed: false,
      }
    : undefined;

  const makers: Maker[] = [];
  for (const d of c.books) {
    const contract = new Contract(d.address, d.abi, c.provider);
    // The owner can pause the book and move its caps and treasury: never a key that trades on it.
    if (c.signer && !c.allowOwner && String(await contract.owner()).toLowerCase() === bot)
      throw new Error(`${getAddress(bot)} owns ${d.address}: trade from another key`);
    const maker: Actor = { address: bot, book: contract.connect(c.signer ?? c.provider) };
    const takerActor: Actor | undefined = taker ? { address: taker, book: contract.connect(c.taker!) } : undefined;
    let strategy: Strategy;
    if (sheet) {
      const read = sheetStrategy(d.name, sheet.controls.overrides);
      // A book the sheet sets invalid settings for starts on its built-in ones, halted until the sheet is fixed.
      if (read.error !== undefined) sheet.invalid.set(d.name, read.error);
      strategy = read.strategy ?? loadStrategy(d.name);
    } else strategy = loadStrategy(d.name, c.strategyFile);
    const m = await loadMaker(c, d.name, maker, takerActor, strategy);
    if (c.strategyFile) m.strategyMtime = fs.statSync(c.strategyFile).mtimeMs;
    makers.push(m);
  }
  if (makers.length === 0) throw new Error("No order books to make");
  const deployedAt = new Map(c.books.map(d => [d.name, d.deployedAt]));

  console.log(`Making ${makers.map(m => m.name).join(", ")} as ${getAddress(bot)}${opts.dryRun ? " (dry run)" : ""}`);
  for (const m of makers) {
    const invalid = sheet?.invalid.get(m.name);
    console.log(
      invalid !== undefined
        ? `  ${m.name}: halted, its strategy in the sheet is invalid (${invalid})`
        : `  ${m.name}: ${describe(m.strategy)}`,
    );
  }
  console.log(
    opts.fillFrom !== "any" && opts.fillFrom.size === 0
      ? "  filling no one's resting orders"
      : `  filling ${
          opts.fillFrom === "any" ? "anyone's" : [...opts.fillFrom].map(a => getAddress(a)).join(", ") + "'s"
        } orders within ${opts.fillWithinBp} bp of the forecast`,
  );
  console.log(
    taker
      ? `  taker ${getAddress(taker)}: ${usd(opts.takeMin)}–${usd(opts.takeMax)} at the best price about every ${opts.takeEvery}s per book`
      : "  no taker",
  );

  if (sheet) {
    console.log(
      `  live controls from the sheet every ${SHEET_POLL_MS / 1000}s, halting after ${sheet.controls.staleMinutes} min unread`,
    );
    void (async () => {
      for (;;) {
        await pollSheet(sheet, makers, notify);
        await new Promise(resolve => setTimeout(resolve, SHEET_POLL_MS).unref());
      }
    })();
  }

  let nextDigestAt = Date.now() + FILL_DIGEST_MS;
  let nextSummaryAt = nextUtcHour(DAILY_SUMMARY_UTC_HOUR);
  for (;;) {
    if (sheet) sheet.changed = false;
    // Only for a run that alerts (main.ts).
    if (c.notify && Date.now() >= nextDigestAt) {
      nextDigestAt = Date.now() + FILL_DIGEST_MS;
      fillDigest(makers, notify);
    }
    if (c.notify && Date.now() >= nextSummaryAt) {
      nextSummaryAt = nextUtcHour(DAILY_SUMMARY_UTC_HOUR);
      // In the background, on copies of the books' read caches: it reads days of logs, which must hold up
      // neither the passes nor a halt, and its order and index reads must not race theirs.
      void dailySummary(
        makers.map(m => ({ ...m, orders: undefined, past: new Map(), said: new Map() })),
        deployedAt,
        notify,
      ).catch((error: unknown) => console.log(`daily summary: ${revertReason(error)}`));
    }
    for (const m of makers) {
      if (c.strategyFile) reloadStrategy(m, c.strategyFile);
      if (sheet) {
        applySheet(sheet, m, notify);
        if (await halted(m, sheet, opts)) continue;
      }
      try {
        const expiry = await pass(m, opts);
        m.failures = 0;
        notify.resolve(`${m.name}:pass`, `${m.name}: passing again`);
        if (expiry !== undefined) await randomTake(m, opts, expiry);
      } catch (error) {
        const reason = revertReason(error);
        console.log(`${m.name}: ${reason}`);
        // Once cancelled nothing rests, so later failures only re-check; a failed cancel is retried. A single
        // failed pass (an RPC blip) is not alerted: the next one usually goes through.
        if (!opts.dryRun && ++m.failures >= CANCEL_AFTER_FAILURES) {
          notify.alert(`${m.name}:pass`, "error", `${m.name}: ${m.failures} passes failed in a row: ${reason}`);
          await cancelOwn(m);
        }
      }
    }
    if (c.once) return;
    // The sheet's poller cuts the wait short when a halt or setting changes, and a change that came in
    // during the passes skips it.
    if (sheet?.changed) continue;
    await new Promise<void>(resolve => {
      const timer = setTimeout(resolve, c.interval * 1000);
      if (sheet)
        sheet.wake = () => {
          clearTimeout(timer);
          resolve();
        };
    });
    if (sheet) sheet.wake = undefined;
  }
}

export type ReportConfig = Env & {
  books: BookDeployment[];
  /** The bot's address. */
  account: string;
  /** The bot's strategy file, so the forecast matches its own. */
  strategyFile?: string;
  /** How far back to read past series, in days. */
  days: number;
  /** Print again every `interval` seconds. */
  watch?: boolean;
  interval: number;
};

/** The maker's exposure, orders and P&L on each book (reads only). */
export async function runReport(c: ReportConfig) {
  const account = c.account.toLowerCase();
  const books: { m: Maker; deployedAt: number }[] = [];
  for (const d of c.books) {
    const contract = new Contract(d.address, d.abi, c.provider);
    const strategy = loadStrategy(d.name, c.strategyFile);
    books.push({
      m: await loadMaker(c, d.name, { address: account, book: contract }, undefined, strategy),
      deployedAt: d.deployedAt,
    });
  }
  if (books.length === 0) throw new Error("No order books to report on");

  for (;;) {
    const block = (await c.provider.getBlock("latest"))!;
    const latest: Block = { number: block.number, timestamp: block.timestamp };
    console.log(`\n${getAddress(account)} at ${when(latest.timestamp)} (block ${latest.number})`);
    for (const { m, deployedAt } of books) {
      try {
        for (const line of await report(m, latest, deployedAt, c.days)) console.log(line);
      } catch (error) {
        console.log(`${m.name}: ${revertReason(error)}`);
      }
    }
    if (!c.watch) return;
    await new Promise(resolve => setTimeout(resolve, c.interval * 1000));
  }
}

type Maker = Awaited<ReturnType<typeof loadMaker>>;

/**
 * The --sheet controls: the last good read, when it was, each book's strategy from it, and the error
 * since, if any. `wake` ends the main loop's wait; `changed` records a change since the passes began.
 */
type Sheet = {
  url: string;
  controls: SheetControls;
  readAt: number;
  error: string | undefined;
  strategies: Map<BookName, Strategy>;
  /**
   * Books whose strategy from the last good read fails validation, with why: each is halted on its own (halted()),
   * so one book's bad settings never hold back the others' or stop the bot.
   */
  invalid: Map<BookName, string>;
  wake: (() => void) | undefined;
  changed: boolean;
};

async function loadMaker(env: Env, name: BookName, maker: Actor, taker: Actor | undefined, strategy: Strategy) {
  const { provider } = env;
  const book = maker.book;
  const profile = BOOKS[name];
  const funding = profile.kind === "funding";
  const [tickSize, maxTick, spacing, length, offset, cutoff, minNotional, token, source] = await Promise.all([
    book.tickSize(),
    book.maxTick(),
    book.seriesSpacing(),
    book.seriesLength(),
    book.expiryOffset(),
    book.cutoff(),
    book.minOrderNotional(),
    book.collateralToken(),
    book.indexSource(),
  ]);
  return {
    provider,
    hooks: env.hooks ?? {},
    notify: env.notify ?? noNotifier,
    name,
    book,
    bot: maker.address,
    maker,
    taker,
    strategy,
    /** Reads the lending market's index and rate at a block (cumulative books). */
    reader: (profile.kind === "funding" ? undefined : await indexReader(provider, profile.source)) as
      | IndexReader
      | undefined,
    /** Past index reads for the TWARs, by window and PAST_STEP. */
    past: new Map<string, { index: bigint; t: number }>(),
    /** What the ladder was last quoted at; undefined until the bot quotes. */
    quoted: undefined as
      | {
          expiry: number;
          centreTick: number;
          forecast: number;
          reduceOnly: boolean;
          at: number;
          placed: Map<string, bigint>;
        }
      | undefined,
    /** The last block whose fills have been logged. */
    loggedTo: undefined as number | undefined,
    /** Ended series, by account, with nothing left to claim: rollAll skips them. */
    settled: new Set<string>(),
    /** Passes failed in a row; at CANCEL_AFTER_FAILURES its quotes are cancelled (cancelOwn). */
    failures: 0,
    /** The ids resting in the open series, everyone's, from its order events: seriesOrders keeps it. */
    orders: undefined as { expiry: number; ids: Set<bigint>; readTo: number } | undefined,
    fillsFile: path.join(env.fillsDir, `${name}-fills.jsonl`),
    /** When the taker next trades this book (wall-clock ms). */
    nextTakeAt: 0,
    funding,
    tickSize: tickSize as bigint,
    maxTick: Number(maxTick),
    spacing: Number(spacing),
    /** How long before its expiry a series opens. */
    length: Number(length),
    offset: Number(offset),
    cutoff: Number(cutoff),
    minNotional: minNotional as bigint,
    minRate: (funding ? await book.minRate() : 0n) as bigint,
    source: source as string,
    token: new Contract(
      token as string,
      [
        "function balanceOf(address) view returns (uint256)",
        "function allowance(address, address) view returns (uint256)",
        "function approve(address, uint256) returns (bool)",
        "function transfer(address, uint256) returns (bool)",
        "function mint(address, uint256)",
      ],
      provider,
    ),
    /** The last message per kind, so a quiet pass prints nothing. */
    said: new Map<string, string>(),
    /** The --strategy file's modification time when last read. */
    strategyMtime: 0,
    /** Why the sheet has the bot halted, while it does. */
    haltedFor: undefined as string | undefined,
    /** Since when (wall-clock ms) its passes have ended without quoting for want of an input. */
    idleSince: undefined as number | undefined,
    /** Its fills since the last digest: count, bids, volume (USDC) and edge as quoted × notional. */
    digest: { count: 0, bids: 0, volume: 0, edgeVolume: 0 },
  };
}

/** Prints `message` unless it repeats the last one under `key`. */
function say(m: Maker, key: string, message: string) {
  if (m.said.get(key) === message) return;
  m.said.set(key, message);
  console.log(`${m.name}: ${message}`);
}

/** One maker pass. Returns the series' expiry when it can trade, for the taker. */
async function pass(m: Maker, opts: Opts): Promise<number | undefined> {
  if (m.hooks.beforePass && !opts.dryRun) await m.hooks.beforePass();
  const latestBlock = (await m.provider.getBlock("latest"))!;
  const latest: Block = { number: latestBlock.number, timestamp: latestBlock.timestamp };
  const now = latest.timestamp;
  const expiry = m.offset + (Math.floor((now - m.offset) / m.spacing) + 1) * m.spacing;
  if (expiry - now <= m.cutoff) return void say(m, "state", "trading closed until the next series opens");

  let series = await m.book.getSeries(expiry);
  if (series.openedAt === 0n) {
    await m.book.openSeries.staticCall(expiry).catch((error: unknown) => {
      throw new Error(`series ${when(expiry)} cannot open yet (${revertReason(error)})`);
    });
    if (opts.dryRun) return void say(m, "state", `series ${when(expiry)} is not open (a live run would open it)`);
    await (await m.book.openSeries(expiry)).wait();
    console.log(`${m.name}: opened series ${when(expiry)}`);
    series = await m.book.getSeries(expiry);
  }
  if (!opts.dryRun) for (const actor of [m.maker, m.taker]) if (actor) await rollAll(m, actor, expiry);
  if (m.funding) {
    const [, reported] = await m.book.indexAt(Math.floor(now / HOUR));
    if (!reported) return void idle(m, "waiting for the feed to report this hour");
  }
  const budget = usdc(m.strategy.collateralBudget);
  const deposit = (budget * BigInt(10_000 + bufferBp(m))) / 10_000n;
  // A top-up that fails (the book's deposit cap is full, a wallet out of funds) leaves the budget at what is
  // deposited (sideBudgets shrinks to it) rather than stopping the pass.
  if (!opts.dryRun)
    await topUp(m, m.maker, expiry, deposit, false).then(
      () => {
        m.said.delete("topup");
        m.notify.resolve(`${m.name}:topup`, `${m.name}: top-up working again`);
      },
      (error: unknown) => {
        const message = `top-up failed (${revertReason(error)}); quoting on what is deposited`;
        say(m, "topup", message);
        m.notify.alert(`${m.name}:topup`, "warn", `${m.name}: ${message}`);
      },
    );

  const { forecast, missing } = await forecastNow(m, latest);
  if (forecast === undefined) return void idle(m, "no forecast input could be read");
  if (m.idleSince !== undefined) {
    m.idleSince = undefined;
    m.notify.resolve(`${m.name}:idle`, `${m.name}: inputs read again, quoting`);
  }
  say(
    m,
    "inputs",
    missing.length > 0
      ? `forecasting without ${missing.join(", ")} (unreadable here), the other inputs reweighted`
      : "forecast inputs all read",
  );
  const sigma = sigmaAt(m.strategy, expiry - now);
  const index = await indexNow(m, now);
  const band = reachable(m.funding, series, index);
  // What a fill settles on, on average, once the band caps the index. The ladder, the marks and the fill
  // log all work from this.
  const range = rateRange(m.funding, band, index, expiry, now);
  const fair = expectedSettlement(forecast, sigma, range);
  await logFills(m, latest.number, fair, sigma, expiry, now);

  const tickSize = Number(m.tickSize) / 1e18;
  const minRate = Number(m.minRate) / 1e18;
  const fairTick = clampTick(m, Math.round((fair - minRate) / tickSize));
  const ticksOf = (bp: number) => Math.max(0, Math.round((bp * Number(BP)) / Number(m.tickSize)));
  const orders = await seriesOrders(m, expiry, latest);
  const live = (o: Order) => o.goodTill === 0n || BigInt(now) <= o.goodTill;
  // Its own orders, expired ones included (they keep their margin until cancelled), and the others' live
  // ones to keep clear of.
  const mine = orders.filter(o => o.owner === m.bot);
  const others = orders.filter(o => o.owner !== m.bot && live(o));

  // 1. Take the targeted accounts' resting orders that sit within reach of the forecast, with whatever
  //    rests ahead of them. A resting bid is filled by receiving fixed, a resting ask by paying it.
  const within = ticksOf(opts.fillWithinBp);
  const takes: { side: number; limit: number; notional: bigint }[] = [];
  const consumed = new Set<bigint>();
  for (const [resting, taker, reaches] of [
    [PAY_FIXED, RECEIVE_FIXED, (t: number) => t >= fairTick - within],
    [RECEIVE_FIXED, PAY_FIXED, (t: number) => t <= fairTick + within],
  ] as const) {
    const targets = others.filter(o => o.side === resting && reaches(o.tick) && fills(opts, o.owner));
    if (targets.length === 0) continue;
    // The deepest target sets the limit; everything at or better than it fills first.
    const limit = resting === PAY_FIXED ? Math.min(...targets.map(o => o.tick)) : Math.max(...targets.map(o => o.tick));
    const ahead = others.filter(o => o.side === resting && (resting === PAY_FIXED ? o.tick >= limit : o.tick <= limit));
    const notional = ahead.reduce((sum, o) => sum + o.remaining, 0n);
    if (notional > opts.maxTake) {
      say(m, `take-${resting}`, `skipping a ${usd(notional)} take (over --max-take)`);
      continue;
    }
    takes.push({ side: taker, limit, notional });
    ahead.forEach(o => consumed.add(o.id));
  }

  // 2. The ladder, around the forecast and leaning against the position, kept clear of what still rests
  //    from others after the takes.
  const account = await m.book.getAccount(expiry, m.bot);
  const units: bigint = account.indexUnits;
  const position = (units < 0n ? -1 : 1) * (Number(notionalOf(m, units, index)) / 1e6);
  const dailyPnl = markAtForecast(m, account, index, band, fair, expiry, now);
  const left = others.filter(o => !consumed.has(o.id));
  const restingBids = left.filter(o => o.side === PAY_FIXED).map(o => o.tick);
  const restingAsks = left.filter(o => o.side === RECEIVE_FIXED).map(o => o.tick);
  const plan = planLadder({
    strategy: m.strategy,
    forecast: fair,
    sigma,
    position,
    dailyPnl,
    tickSize,
    minRate,
    maxTick: m.maxTick,
    bestBid: restingBids.length > 0 ? Math.max(...restingBids) : undefined,
    bestAsk: restingAsks.length > 0 ? Math.min(...restingAsks) : undefined,
    range,
  });
  if (plan.reduceOnly)
    m.notify.alert(
      `${m.name}:reduce`,
      "warn",
      `${m.name}: the series' position has lost $${Math.abs(dailyPnl).toFixed(2)} at the forecast, past maxDailyLoss ` +
        `(${m.strategy.maxDailyLoss} USDC): quoting only the side that reduces it`,
    );
  else m.notify.resolve(`${m.name}:reduce`, `${m.name}: back within maxDailyLoss, quoting both sides`);
  const used = Math.abs(position) / m.strategy.maxPosition;
  if (used >= POSITION_ALERT)
    m.notify.alert(
      `${m.name}:position`,
      "warn",
      `${m.name}: ${position > 0 ? "pays" : "receives"} fixed on ${usdOf(Math.abs(position))}, ` +
        `${Math.round(used * 100)}% of maxPosition (${usdOf(m.strategy.maxPosition)}); past it, the side adding to it is not quoted`,
    );
  else if (used < POSITION_CLEAR)
    m.notify.resolve(`${m.name}:position`, `${m.name}: position back under ${POSITION_CLEAR * 100}% of maxPosition`);
  const room = {
    [PAY_FIXED]: usdc(plan.room[PAY_FIXED]),
    [RECEIVE_FIXED]: usdc(plan.room[RECEIVE_FIXED]),
  } as Record<Side, bigint>;
  // A dry run deposits nothing, so it plans as if the top-up had been made.
  const collateral: bigint = opts.dryRun && account.collateral < deposit ? deposit : account.collateral;
  const sides = sideBudgets(m, { ...account.toObject(), collateral }, band, budget);
  const quotes: SizedLevel[] = capPastForecast(
    fitToRoom(await sizeLevels(m, expiry, allocate(plan.levels, sides)), room, m.minNotional, series.maxOpenInterest),
    fair,
    notionalOf(m, units, index) * (units < 0n ? -1n : 1n),
    tick => minRate + tick * tickSize,
    m.minNotional,
  );

  const key = (q: { side: number; tick: number }) => `${q.side}:${q.tick}`;
  const centreTick = Math.round((plan.centre - minRate) / tickSize);
  const current = new Map(mine.map(o => [key(o), o.remaining]));
  const q = m.quoted;
  const moved =
    !q ||
    q.expiry !== expiry ||
    q.reduceOnly !== plan.reduceOnly ||
    Math.abs(centreTick - q.centreTick) >= m.strategy.requoteTicks ||
    now - q.at >= m.strategy.requoteMinutes * 60;
  const touched = !q || q.placed.size !== current.size || [...q.placed].some(([k, n]) => current.get(k) !== n);
  const stale = moved || touched || mine.some(o => !live(o));

  const summary =
    `forecast ${pctOf(forecast)}${pctOf(fair) === pctOf(forecast) ? "" : `, ${pctOf(fair)} on average inside the band`} ` +
    `(σ ${(sigma * 1e4).toFixed(1)} bp), centre ${pctOf(plan.centre)}; ` +
    `position ${Math.abs(position) < 1 ? "flat" : `${position > 0 ? "pays" : "receives"} fixed on ${usdOf(Math.abs(position))}`}` +
    `, today ${dailyPnl >= 0 ? "+" : "−"}$${Math.abs(dailyPnl).toFixed(2)}${plan.reduceOnly ? " (past maxDailyLoss: reducing only)" : ""}` +
    `; budget for bids ${usd(sides[PAY_FIXED])}, asks ${usd(sides[RECEIVE_FIXED])}`;
  if (opts.dryRun) {
    console.log(`${m.name}: ${summary}`);
    for (const t of takes)
      console.log(`  would take ${usd(t.notional)} ${t.side === PAY_FIXED ? "paying" : "receiving"} fixed`);
    for (const quote of quotes) {
      const rate = minRate + quote.tick * tickSize;
      const edge = (quote.side === PAY_FIXED ? fair - rate : rate - fair) * 1e4;
      console.log(
        `  ${quote.side === PAY_FIXED ? "bid" : "ask"} ${pctOf(rate)}  edge ${edge >= 0 ? "+" : ""}${edge.toFixed(2)} bp  ` +
          `up to ${(Number(quote.collateral) / 1e6).toFixed(2)} USDC at risk  ${usd(quote.notional)}`,
      );
    }
    return undefined;
  }
  if (takes.length === 0 && !stale) {
    say(m, "state", `quoting around ${pctOf(plan.centre)}`);
    return expiry;
  }

  const goodTill = now + m.strategy.quoteLifetimeMinutes * 60;
  const iface = m.book.interface;
  const calls: string[] = [];
  if (mine.length > 0) calls.push(iface.encodeFunctionData("cancel", [mine.map(o => o.id)]));
  for (const t of takes)
    calls.push(iface.encodeFunctionData("take", [expiry, t.side, t.limit, t.notional, 0, MAX_FILLS]));
  for (const quote of quotes)
    calls.push(iface.encodeFunctionData("place", [expiry, quote.side, quote.tick, quote.notional, false, goodTill]));
  if (calls.length === 0) return expiry;
  await m.book.multicall.staticCall(calls);
  const receipt = await (await m.book.multicall(calls)).wait();
  m.quoted = {
    expiry,
    centreTick,
    forecast: fair,
    reduceOnly: plan.reduceOnly,
    at: now,
    placed: new Map(quotes.map(quote => [key(quote), quote.notional])),
  };

  const filled = filledNotional(m, receipt, m.bot);
  const rate = (tick: number) => pctOf(minRate + tick * tickSize);
  const bids = quotes.filter(quote => quote.side === PAY_FIXED);
  const asks = quotes.filter(quote => quote.side === RECEIVE_FIXED);
  console.log(
    `${m.name}: ${summary}` +
      (filled > 0n ? `; took ${usd(filled)}` : "") +
      `; bids ${bids.length ? `${rate(bids[0].tick)}–${rate(bids[bids.length - 1].tick)}` : "none"}` +
      `, asks ${asks.length ? `${rate(asks[0].tick)}–${rate(asks[asks.length - 1].tick)}` : "none"}`,
  );
  m.said.delete("state");
  return expiry;
}

/**
 * The strategy's forecast now, and the inputs it could not read (dropped, the rest reweighted). A
 * cumulative book reads its lending market, now and at past blocks; a funding book its own hourly index.
 */
async function forecastNow(m: Maker, latest: Block) {
  const inputs: Partial<Record<ForecastInput, number>> = {};
  const wanted = Object.keys(m.strategy.forecast) as ForecastInput[];
  const hoursOf = (input: ForecastInput) => (input === "spot" ? 1 : TWAR_WINDOWS[input]);
  const now = latest.timestamp;
  if (m.funding) {
    // Spot is the last reported hour.
    const hour = Math.floor(now / HOUR);
    const [current, ok]: [bigint, boolean] = await m.book.indexAt(hour);
    if (ok)
      for (const input of wanted) {
        const hours = hoursOf(input);
        const [past, reported]: [bigint, boolean] = await m.book.indexAt(hour - hours);
        if (reported) inputs[input] = (Number(current - past) / 1e27) * (YEAR / (hours * HOUR));
      }
  } else {
    const read = await m.reader!(latest);
    for (const input of wanted) {
      if (input === "spot") {
        inputs.spot = read.spot;
        continue;
      }
      const past = await pastIndex(m, input, now - TWAR_WINDOWS[input] * HOUR, latest).catch(() => undefined);
      if (past && past.t < now)
        inputs[input] = (Number(((read.index - past.index) * WAD) / past.index) / 1e18) * (YEAR / (now - past.t));
    }
  }
  return {
    forecast: forecastFrom(m.strategy.forecast, inputs, true),
    missing: wanted.filter(input => inputs[input] === undefined),
  };
}

/** The lending market's index at about `t` (a PAST_STEP before it at most), from the block then. */
async function pastIndex(m: Maker, input: ForecastInput, t: number, latest: Block) {
  const step = Math.floor(t / PAST_STEP) * PAST_STEP;
  const key = `${input}:${step}`;
  const cached = m.past.get(key);
  if (cached) return cached;
  const block = await blockAtOrBefore(m.provider, step, latest);
  const read = { index: (await m.reader!(block)).index, t: block.timestamp };
  for (const k of [...m.past.keys()]) if (k.startsWith(`${input}:`)) m.past.delete(k);
  m.past.set(key, read);
  return read;
}

/**
 * What each side's quotes may lock: the budget, less what the position loses at that side's end of the
 * reachable band (a bid loses at the low end, an ask at the high end), or plus what it gains there. The
 * budget shrinks to the collateral deposited less the buffer, when that is less.
 */
function sideBudgets(
  m: Maker,
  account: { collateral: bigint; fixedCash: bigint; indexUnits: bigint },
  band: Band,
  budget: bigint,
): Record<Side, bigint> {
  const funded = (account.collateral * 10_000n) / BigInt(10_000 + bufferBp(m));
  const cap = funded < budget ? funded : budget;
  const payoffAt = (i: bigint) => account.fixedCash + (account.indexUnits * i) / UNIT_SCALE;
  const at = (i: bigint) => {
    const left = cap + payoffAt(i);
    return left > 0n ? left : 0n;
  };
  return { [PAY_FIXED]: at(band.lo), [RECEIVE_FIXED]: at(band.hi) } as Record<Side, bigint>;
}

/**
 * Each level's notional: its collateral over what previewLock says the probe size would lock (linear in
 * size). previewLock is the larger of the order's losses at the two ends, which for a quote inside the
 * band is the loss at its own side's end.
 */
async function sizeLevels(m: Maker, expiry: number, levels: FundedLevel[]): Promise<SizedLevel[]> {
  const locks: bigint[] = await Promise.all(
    levels.map(l => m.book.previewLock(expiry, l.side, l.tick, PROBE_NOTIONAL)),
  );
  return levels.map((l, i) => {
    const lock = BigInt(locks[i]);
    // A level that cannot lose locks nothing; fitToRoom sizes it instead.
    return { ...l, notional: lock === 0n ? MAX_UINT128 : (l.collateral * PROBE_NOTIONAL) / lock };
  });
}

const bufferBp = (m: Maker) => Math.round(m.strategy.depositBuffer * 10_000);

/**
 * The series' position valued at expiry if the floating rate runs at the forecast from here, USDC: what
 * its fills so far have made or lost on today's forecast. The index it projects is held to `band`, where
 * the book will settle it.
 */
function markAtForecast(
  m: Maker,
  account: { fixedCash: bigint; indexUnits: bigint },
  index: bigint,
  band: Band,
  forecast: number,
  expiry: number,
  now: number,
): number {
  const rate = BigInt(Math.round(forecast * 1e18));
  const projected = m.funding
    ? index + (rate * BigInt(expiry - Math.floor(now / HOUR) * HOUR) * FUNDING_SCALE) / BigInt(YEAR)
    : index + (index * rate * BigInt(expiry - now)) / (WAD * BigInt(YEAR));
  const atExpiry = projected < band.lo ? band.lo : projected > band.hi ? band.hi : projected;
  return Number(account.fixedCash + (account.indexUnits * atExpiry) / UNIT_SCALE) / 1e6;
}

/**
 * Logs the maker's fills since the last pass, with their edge against the forecast they were quoted on
 * and against the forecast now. The first pass only marks where to start.
 */
async function logFills(m: Maker, toBlock: number, forecast: number, sigma: number, expiry: number, now: number) {
  if (m.loggedTo === undefined || toBlock < m.loggedTo) {
    m.loggedTo = toBlock;
    return;
  }
  // In LOG_CHUNK ranges, each logged before the cursor moves past it: passes that stop early (the cutoff,
  // a failed read) leave a gap behind, which public RPCs refuse to read in one query.
  for (let lo = m.loggedTo + 1; lo <= toBlock; lo += LOG_CHUNK) {
    const hi = Math.min(lo + LOG_CHUNK - 1, toBlock);
    const events = await m.book.queryFilter(m.book.filters.Filled(null, null, m.bot), lo, hi);
    writeFills(m, events, forecast, sigma, expiry, now);
    m.loggedTo = hi;
  }
}

/** Appends the fills `events` record to the fill log, with their edges. */
function writeFills(m: Maker, events: any[], forecast: number, sigma: number, expiry: number, now: number) {
  if (events.length === 0) return;
  fs.mkdirSync(path.dirname(m.fillsFile), { recursive: true });
  const quotedOn = m.quoted?.forecast ?? forecast;
  for (const e of events) {
    const bid = Number(e.args.makerSide) === PAY_FIXED;
    const rate = (Number(m.minRate) + Number(e.args.tick) * Number(m.tickSize)) / 1e18;
    const edge = (f: number) => (bid ? f - rate : rate - f) * 1e4;
    const entry = {
      time: now,
      block: e.blockNumber,
      tx: e.transactionHash,
      expiry: Number(e.args.expiry),
      hoursLeft: (expiry - now) / HOUR,
      side: bid ? "pay fixed" : "receive fixed",
      rate,
      notional: Number(e.args.notional) / 1e6,
      sigmaBp: sigma * 1e4,
      forecastQuoted: quotedOn,
      forecastNow: forecast,
      edgeQuotedBp: edge(quotedOn),
      edgeNowBp: edge(forecast),
    };
    fs.appendFileSync(m.fillsFile, JSON.stringify(entry) + "\n");
    m.digest.count++;
    if (bid) m.digest.bids++;
    m.digest.volume += entry.notional;
    m.digest.edgeVolume += entry.edgeQuotedBp * entry.notional;
    console.log(
      `${m.name}: filled ${entry.side} on ${usd(e.args.notional)} at ${pctOf(rate)}: ` +
        `edge ${entry.edgeQuotedBp.toFixed(2)} bp as quoted, ${entry.edgeNowBp.toFixed(2)} bp now`,
    );
  }
}

/**
 * The taker's random trade, when one is due: a random size on a random side, at the best price only
 * (never walking to a worse one). Past --taker-max-position it only trades towards flat.
 */
async function randomTake(m: Maker, opts: Opts, expiry: number) {
  const t = m.taker;
  if (!t || Date.now() < m.nextTakeAt) return;
  m.nextTakeAt = Date.now() + opts.takeEvery * 1000 * (0.5 + Math.random());
  await topUp(m, t, expiry, TAKER_DEPOSIT, true);

  const latestBlock = (await m.provider.getBlock("latest"))!;
  const now = latestBlock.timestamp;
  const resting = (await seriesOrders(m, expiry, { number: latestBlock.number, timestamp: now })).filter(
    o => o.owner !== t.address && (o.goodTill === 0n || BigInt(now) <= o.goodTill),
  );
  const units: bigint = (await t.book.getAccount(expiry, t.address)).indexUnits;
  const position = notionalOf(m, units, await indexNow(m, now));
  // Paying fixed fills resting asks (RECEIVE_FIXED); receiving fixed fills resting bids.
  const side =
    position > opts.takerMaxPosition
      ? units > 0n
        ? RECEIVE_FIXED
        : PAY_FIXED
      : Math.random() < 0.5
        ? PAY_FIXED
        : RECEIVE_FIXED;
  const against = resting.filter(o => o.side !== side);
  if (against.length === 0) return say(m, "taker", "taker: nothing resting to take");
  const best = side === PAY_FIXED ? Math.min(...against.map(o => o.tick)) : Math.max(...against.map(o => o.tick));
  const atBest = against.filter(o => o.tick === best).reduce((sum, o) => sum + o.remaining, 0n);
  const span = (opts.takeMax - opts.takeMin) / SIZE_STEP;
  const size = opts.takeMin + BigInt(Math.floor(Math.random() * Number(span + 1n))) * SIZE_STEP;
  const notional = size < atBest ? size : atBest;

  const args = [expiry, side, best, notional, 0, MAX_FILLS];
  await t.book.take.staticCall(...args);
  const receipt = await (await t.book.take(...args)).wait();
  const filled = filledNotional(m, receipt, t.address);
  const rate = pct(m.minRate + BigInt(best) * m.tickSize);
  console.log(`${m.name}: taker ${side === PAY_FIXED ? "paid" : "received"} fixed on ${usd(filled)} at ${rate}`);
  m.said.delete("taker");
}

/** The index a fill would use now: the adapter's live index, or the funding total at this hour. */
async function indexNow(m: Maker, now: number): Promise<bigint> {
  if (m.funding) return (await m.book.indexAt(Math.floor(now / HOUR)))[0];
  const source = new Contract(m.source, ["function getCumulativeIndex() view returns (uint256, bool)"], m.provider);
  return (await source.getCumulativeIndex())[0];
}

/** Notional of `units` at `index`, unsigned. */
function notionalOf(m: Maker, units: bigint, index: bigint): bigint {
  const abs = units < 0n ? -units : units;
  return m.funding ? abs / WAD : (abs * index) / UNIT_SCALE;
}

const fills = (opts: Opts, owner: string) => opts.fillFrom === "any" || opts.fillFrom.has(owner);

/**
 * Claims `actor`'s ended series into the open one, finalizing each first when it can. It looks back past
 * the book's oracle-failure grace, so a series that couldn't finalize for days, or that ended while the bot
 * was stopped, is still claimed once it can be.
 */
async function rollAll(m: Maker, actor: Actor, into: number) {
  const count = Math.ceil(ROLL_LOOKBACK / m.spacing);
  for (let i = count; i >= 1; i--) {
    const prev = into - i * m.spacing;
    const key = `${actor.address}:${prev}`;
    if (m.settled.has(key)) continue;
    // One series that can't be claimed (paused into-series, a reverting finalize) doesn't stop the others,
    // or the pass.
    try {
      if (await roll(m, actor, prev, into)) {
        m.settled.add(key);
        m.notify.resolve(`${m.name}:roll-${key}`, `${m.name}: ${who(m, actor)} rolled series ${when(prev)}`);
      }
    } catch (error) {
      const message = `${who(m, actor)}: series ${when(prev)} not rolled (${revertReason(error)})`;
      say(m, `roll-${prev}`, message);
      m.notify.alert(`${m.name}:roll-${key}`, "warn", `${m.name}: ${message}`);
    }
  }
}

/** Claims one ended series into `into`. True once nothing is left to claim there. */
async function roll(m: Maker, actor: Actor, prev: number, into: number): Promise<boolean> {
  const a = await m.book.getAccount(prev, actor.address);
  // An account traded back to flat keeps its result in fixedCash.
  if (a.claimed || (a.collateral === 0n && a.indexUnits === 0n && a.fixedCash === 0n)) return true;
  const s = await m.book.getSeries(prev);
  if (s.openedAt === 0n) return true;
  if (!s.finalized) {
    const ok = await m.book.finalize.staticCall(prev).then(
      () => true,
      () => false,
    );
    if (!ok) {
      say(m, `roll-${prev}`, `series ${when(prev)} is waiting to finalize`);
      const hours = (Date.now() / 1000 - prev) / HOUR;
      if (hours >= FINALIZE_ALERT_HOURS)
        m.notify.alert(
          `${m.name}:finalize-${prev}`,
          "warn",
          `${m.name}: series ${when(prev)} ended ${Math.floor(hours)}h ago and cannot finalize yet (its oracle?): its collateral can't roll`,
        );
      return false;
    }
    await (await m.book.finalize(prev)).wait();
  }
  m.notify.resolve(`${m.name}:finalize-${prev}`, `${m.name}: series ${when(prev)} finalized`);
  const amount = await actor.book.claimInto.staticCall(prev, into);
  await (await actor.book.claimInto(prev, into)).wait();
  console.log(`${m.name}: ${who(m, actor)} rolled ${usd(amount)} from series ${when(prev)}`);
  return true;
}

/**
 * Keeps about `target` deposited (fees alone don't trigger a top-up). With `refill`, adds it again when
 * fills have used most of it. A wallet that cannot be funded (real USDC) deposits what it holds.
 */
async function topUp(m: Maker, actor: Actor, expiry: number, target: bigint, refill: boolean) {
  const a = await m.book.getAccount(expiry, actor.address);
  const [, free]: bigint[] = await m.book.requiredCollateral(expiry, actor.address);
  let amount = a.collateral < (target * 9n) / 10n ? target - a.collateral : refill && free < target / 4n ? target : 0n;
  if (amount === 0n) return;

  const balance: bigint = await m.token.balanceOf(actor.address);
  if (balance < amount) {
    try {
      await fundWallet(m, actor, amount - balance);
    } catch (error) {
      say(m, `fund-${who(m, actor)}`, `${who(m, actor)}: ${revertReason(error)}; depositing what the wallet holds`);
      amount = balance;
      if (amount === 0n) return;
    }
  }
  const spender = await m.book.getAddress();
  if ((await m.token.allowance(actor.address, spender)) < amount) {
    await (await (m.token.connect(actor.book.runner) as any).approve(spender, MaxUint256)).wait();
  }
  await (await actor.book.deposit(expiry, amount)).wait();
  console.log(`${m.name}: ${who(m, actor)} deposited ${usd(amount)}`);
}

/** By the run's fund hook (a fork), else by minting the book's test token (kUSD). */
async function fundWallet(m: Maker, actor: Actor, amount: bigint) {
  if (m.hooks.fund) return m.hooks.fund(actor, m.token, amount);
  const runner = m.token.connect(actor.book.runner) as any;
  for (let left = amount; left > 0n; ) {
    const chunk = left > MAX_MINT ? MAX_MINT : left;
    await (await runner.mint(actor.address, chunk)).wait().catch((error: unknown) => {
      throw new Error(`fund ${actor.address} with the book's collateral token (mint failed: ${revertReason(error)})`);
    });
    left -= chunk;
  }
}

/** Cancels every order the bot still has resting (cancel is never paused), after passes keep failing. */
async function cancelOwn(m: Maker) {
  const ids = [...(m.orders?.ids ?? [])];
  try {
    const raw = await Promise.all(ids.map(id => m.book.getOrder(id)));
    const resting = ids.filter((_, i) => String(raw[i].owner).toLowerCase() === m.bot && raw[i].remaining > 0n);
    if (resting.length === 0) return;
    await m.maker.book.cancel.staticCall(resting);
    await (await m.maker.book.cancel(resting)).wait();
    m.quoted = undefined;
    console.log(`${m.name}: cancelled ${resting.length} quotes after ${CANCEL_AFTER_FAILURES} failed passes`);
    m.notify.resolve(`${m.name}:cancel`, `${m.name}: cancelled its ${resting.length} quotes`);
  } catch (error) {
    const message = `could not cancel its quotes (${revertReason(error)})`;
    console.log(`${m.name}: ${message}`);
    m.notify.alert(`${m.name}:cancel`, "error", `${m.name}: ${message}; they rest until they lapse`);
  }
}

/**
 * Every order resting in the series ending `expiry`, the bot's and others', expired ones included. The ids
 * come from the series' OrderPlaced and OrderCancelled events, read from its opening on the first call (so a
 * restart finds what rests) and incrementally after, so each pass reads only the orders that rest: however
 * many the series has seen, none is missed and none costs a read once cancelled. Filled ones drop out here.
 */
async function seriesOrders(m: Maker, expiry: number, latest: Block): Promise<Order[]> {
  if (m.orders?.expiry !== expiry) {
    const openedAt = Number((await m.book.getSeries(expiry)).openedAt);
    const from = (await blockAtOrBefore(m.provider, openedAt, latest)).number;
    m.orders = { expiry, ids: new Set(), readTo: from - 1 };
  }
  const tracked = m.orders;
  const f = m.book.filters;
  // From RESCAN_BLOCKS back, for logs a node behind the head left out last time. An order placed and
  // cancelled within a range is never added, so reading it again changes nothing.
  for (let lo = Math.max(0, tracked.readTo + 1 - RESCAN_BLOCKS); lo <= latest.number; lo += LOG_CHUNK) {
    const hi = Math.min(lo + LOG_CHUNK - 1, latest.number);
    const [placed, cancelled] = await Promise.all([
      m.book.queryFilter(f.OrderPlaced(null, expiry), lo, hi),
      m.book.queryFilter(f.OrderCancelled(null, expiry), lo, hi),
    ]);
    const idOf = (e: any) => BigInt(e.args.orderId);
    const dropped = new Set<bigint>(cancelled.map(idOf));
    for (const e of placed) if (!dropped.has(idOf(e))) tracked.ids.add(idOf(e));
    for (const id of dropped) tracked.ids.delete(id);
    tracked.readTo = hi;
  }
  const ids = [...tracked.ids];
  const raw = await Promise.all(ids.map(id => m.book.getOrder(id)));
  const orders: Order[] = [];
  raw.forEach((o: any, i) => {
    if ((o.remaining as bigint) === 0n) tracked.ids.delete(ids[i]);
    else
      orders.push({
        id: ids[i],
        owner: String(o.owner).toLowerCase(),
        side: Number(o.side),
        tick: Number(o.tick),
        remaining: o.remaining as bigint,
        goodTill: o.goodTill as bigint,
      });
  });
  return orders;
}

/** The bot's resting orders in the series ending `expiry`, expired ones included. */
async function ownOrders(m: Maker, expiry: number, latest: Block): Promise<Order[]> {
  return (await seriesOrders(m, expiry, latest)).filter(o => o.owner === m.bot);
}

/** Notional `taker` filled in `receipt`. */
function filledNotional(m: Maker, receipt: any, taker: string): bigint {
  let total = 0n;
  for (const log of receipt.logs) {
    try {
      const parsed = m.book.interface.parseLog(log);
      if (parsed?.name === "Filled" && String(parsed.args.taker).toLowerCase() === taker) total += parsed.args.notional;
    } catch {
      // not the book's event
    }
  }
  return total;
}

/**
 * Re-reads the --strategy file when it has changed since it was last read. A strategy that fails to load
 * or validate is logged and ignored, and the last good one stays; a new one forces a re-quote.
 */
function reloadStrategy(m: Maker, file: string) {
  let mtime: number;
  try {
    mtime = fs.statSync(file).mtimeMs;
  } catch (error) {
    return say(m, "strategy", `cannot read ${file} (${(error as Error).message}); keeping the current strategy`);
  }
  if (mtime === m.strategyMtime) return;
  m.strategyMtime = mtime;
  try {
    m.strategy = loadStrategy(m.name, file);
  } catch (error) {
    console.log(`${m.name}: ${file} not applied (${(error as Error).message}); keeping the current strategy`);
    return;
  }
  m.said.delete("strategy");
  m.quoted = undefined;
  console.log(`${m.name}: strategy reloaded: ${describe(m.strategy)}`);
}

/**
 * Re-reads the --sheet (every SHEET_POLL_MS). A good read replaces the controls and each book's strategy,
 * and wakes the bot when the halts or a strategy changed. A book whose settings don't validate keeps no strategy from
 * it and is halted on its own (`invalid`). A sheet that cannot be read or fails to parse is logged and ignored: the
 * last good controls stay, until halted() finds them stale.
 */
async function pollSheet(sheet: Sheet, makers: Maker[], notify: Notifier) {
  try {
    const controls = await fetchSheet(sheet.url);
    const strategies = new Map<BookName, Strategy>();
    const invalid = new Map<BookName, string>();
    for (const m of makers) {
      const read = sheetStrategy(m.name, controls.overrides);
      if (read.strategy) strategies.set(m.name, read.strategy);
      else invalid.set(m.name, read.error!);
    }
    const changed =
      [...controls.halted].sort().join() !== [...sheet.controls.halted].sort().join() ||
      JSON.stringify([...strategies]) !== JSON.stringify([...sheet.strategies]) ||
      JSON.stringify([...invalid]) !== JSON.stringify([...sheet.invalid]);
    // Only the bot's own books: the halts every other known book gets for having no row are noise.
    const running = new Set(["default", ...makers.map(m => m.name)]);
    const set = [...controls.halted].filter(h => running.has(h) && !sheet.controls.halted.has(h));
    const cleared = [...sheet.controls.halted].filter(h => running.has(h) && !controls.halted.has(h));
    if (set.length > 0)
      notify.notice(
        `sheet: halt set for ${set.join(", ")}${set.includes("default") ? " (every book)" : ""}: cancelling quotes and pausing`,
      );
    if (cleared.length > 0) notify.notice(`sheet: halt cleared for ${cleared.join(", ")}`);
    sheet.controls = controls;
    sheet.strategies = strategies;
    sheet.invalid = invalid;
    sheet.readAt = Date.now();
    if (sheet.error) console.log("sheet: readable again");
    sheet.error = undefined;
    notify.resolve("sheet:read", "sheet: readable again");
    notify.resolve("sheet:stale", "sheet: read again, so the halt for staleness lifts");
    if (changed) {
      sheet.changed = true;
      sheet.wake?.();
    }
  } catch (error) {
    const message = (error as Error).message;
    if (message !== sheet.error) console.log(`sheet: not applied (${message}); keeping the last good read`);
    sheet.error = message;
    notify.alert("sheet:read", "warn", `sheet: not applied (${message}); keeping the last good read`);
  }
}

/** A book's strategy from the sheet's overrides, or why they don't validate for it. */
function sheetStrategy(name: BookName, overrides: SheetControls["overrides"]): { strategy?: Strategy; error?: string } {
  try {
    return { strategy: strategyFrom(name, overrides) };
  } catch (error) {
    return { error: (error as Error).message };
  }
}

/**
 * Applies the sheet's latest strategy to one book; one whose strategy changed re-quotes. Called right before the
 * book's halted() check, with nothing awaited between them, so a pass always runs on the strategy the sheet has
 * now: never on a startup placeholder, or on one from before the book's settings went invalid.
 */
function applySheet(sheet: Sheet, m: Maker, notify: Notifier) {
  const strategy = sheet.strategies.get(m.name);
  if (!strategy || JSON.stringify(strategy) === JSON.stringify(m.strategy)) return;
  m.strategy = strategy;
  m.quoted = undefined;
  console.log(`${m.name}: strategy from the sheet: ${describe(m.strategy)}`);
  notify.notice(`${m.name}: strategy from the sheet: ${describe(m.strategy)}`);
}

/**
 * Whether the sheet halts this book: halt set for it or for default, or no good read for staleMinutes.
 * While halted it cancels the bot's resting quotes (retrying each pass until none are left) and the pass is
 * skipped; when the halt clears it re-quotes.
 */
async function halted(m: Maker, sheet: Sheet, opts: Opts): Promise<boolean> {
  const { halted: entries, unlisted, tabErrors, staleMinutes } = sheet.controls;
  const unread = (Date.now() - sheet.readAt) / 60_000;
  const stale = unread > staleMinutes;
  const tabError = tabErrors.get(m.name);
  const defaultError = tabErrors.get("default");
  const reason = defaultError !== undefined
    ? `the sheet's default tab doesn't read (${defaultError})`
    : entries.has("default")
      ? "halted in the sheet"
      : tabError !== undefined
      ? `its tab in the sheet doesn't read (${tabError})`
      : unlisted.has(m.name)
        ? `no halt row for it in the sheet (add one set to FALSE to trade it)`
        : entries.has(m.name)
          ? "halted in the sheet"
          : sheet.invalid.has(m.name)
            ? `its strategy in the sheet is invalid (${sheet.invalid.get(m.name)})`
            : stale
              ? `sheet unread for ${Math.floor(unread)} min (staleMinutes ${staleMinutes})`
              : undefined;
  // A broken tab always alerts: the default tab's once for every book. Bad settings alert only for a book the sheet
  // means to run: a halted one's (e.g. budget 0) are moot.
  if (defaultError !== undefined)
    m.notify.alert("sheet:tab:default", "error", `${reason}: every book halted, cancelling quotes`);
  else m.notify.resolve("sheet:tab:default", "the sheet's default tab reads again");
  const tabKey = `sheet:tab:${m.name}`;
  if (tabError !== undefined && !entries.has("default"))
    m.notify.alert(tabKey, "error", `${m.name}: ${reason}: halted, the other books carry on`);
  else if (tabError === undefined) m.notify.resolve(tabKey, `${m.name}: its tab in the sheet reads again`);
  const invalidKey = `sheet:strategy:${m.name}`;
  if (reason?.startsWith("its strategy in the sheet is invalid"))
    m.notify.alert(invalidKey, "error", `${m.name}: ${reason}: halted, the other books carry on`);
  else if (!sheet.invalid.has(m.name)) m.notify.resolve(invalidKey, `${m.name}: strategy in the sheet is valid again`);
  if (!reason) {
    if (m.haltedFor) console.log(`${m.name}: resumed (${m.haltedFor} no longer)`);
    m.haltedFor = undefined;
    return false;
  }
  if (m.haltedFor !== reason) console.log(`${m.name}: ${reason}: cancelling its quotes and pausing`);
  if (stale && !entries.has("default") && !entries.has(m.name))
    m.notify.alert(
      "sheet:stale",
      "error",
      `sheet unread for over ${staleMinutes} min (staleMinutes): every book halted, cancelling quotes`,
    );
  m.haltedFor = reason;
  m.quoted = undefined;
  try {
    const latestBlock = (await m.provider.getBlock("latest"))!;
    const latest: Block = { number: latestBlock.number, timestamp: latestBlock.timestamp };
    const expiry = m.offset + (Math.floor((latest.timestamp - m.offset) / m.spacing) + 1) * m.spacing;
    const series = await m.book.getSeries(expiry);
    if (series.openedAt === 0n) return true;
    const resting = (await ownOrders(m, expiry, latest)).map(o => o.id);
    if (resting.length === 0) return true;
    if (opts.dryRun) {
      say(m, "halt", `would cancel ${resting.length} quotes`);
      return true;
    }
    await m.maker.book.cancel.staticCall(resting);
    await (await m.maker.book.cancel(resting)).wait();
    console.log(`${m.name}: cancelled ${resting.length} quotes (${reason})`);
    m.notify.resolve(`${m.name}:cancel`, `${m.name}: cancelled its ${resting.length} quotes`);
  } catch (error) {
    const message = `could not cancel its quotes (${revertReason(error)}); retrying next pass`;
    console.log(`${m.name}: ${message}`);
    m.notify.alert(`${m.name}:cancel`, "error", `${m.name}: ${message} (${reason})`);
  }
  return true;
}

/** A pass that ends without quoting for want of an input: past IDLE_ALERT_MS it is alerted. */
function idle(m: Maker, why: string) {
  say(m, "state", why);
  m.idleSince ??= Date.now();
  const idleFor = Date.now() - m.idleSince;
  if (idleFor >= IDLE_ALERT_MS)
    m.notify.alert(`${m.name}:idle`, "warn", `${m.name}: not quoting for ${Math.floor(idleFor / 60_000)} min: ${why}`);
}

/** Each book's fills since the last digest, as one notice (none when nothing filled), then resets them. */
function fillDigest(makers: Maker[], notify: Notifier) {
  const lines = makers
    .filter(m => m.digest.count > 0)
    .map(m => {
      const d = m.digest;
      return (
        `${m.name}: ${d.count} (${d.bids} bids, ${d.count - d.bids} asks), ${usdOf(d.volume)}, ` +
        `edge ${(d.edgeVolume / d.volume).toFixed(2)} bp as quoted`
      );
    });
  if (lines.length > 0) notify.notice(`fills in the last ${FILL_DIGEST_MS / 60_000} min:\n${lines.join("\n")}`);
  for (const m of makers) m.digest = { count: 0, bids: 0, volume: 0, edgeVolume: 0 };
}

/**
 * The wallet's balances, then each book's report (open series and the last day's) as its own notice, under
 * Slack's length limit.
 */
async function dailySummary(makers: Maker[], deployedAt: Map<BookName, number>, notify: Notifier) {
  const { provider, bot, token } = makers[0];
  let latest: Block;
  try {
    const block = (await provider.getBlock("latest"))!;
    latest = { number: block.number, timestamp: block.timestamp };
    const [eth, collateral]: bigint[] = await Promise.all([provider.getBalance(bot), token.balanceOf(bot)]);
    notify.notice(
      `daily summary for ${getAddress(bot)}: wallet ${Number(formatEther(eth)).toFixed(4)} ETH, ${usd(collateral)}`,
    );
  } catch (error) {
    return notify.notice(`daily summary: not read (${revertReason(error)})`);
  }
  for (const m of makers) {
    try {
      const lines = await report(m, latest, deployedAt.get(m.name) ?? 0, 1);
      notify.notice(`\`\`\`${lines.join("\n")}\`\`\``);
    } catch (error) {
      notify.notice(`${m.name}: daily summary not read (${revertReason(error)})`);
    }
  }
}

/** The next time (wall-clock ms) it is `hour`:00 UTC. */
function nextUtcHour(hour: number) {
  const next = new Date();
  next.setUTCHours(hour, 0, 0, 0);
  if (next.getTime() <= Date.now()) next.setUTCDate(next.getUTCDate() + 1);
  return next.getTime();
}

/** One line of the strategy, for the start-up log. */
function describe(s: Strategy) {
  const forecast = Object.entries(s.forecast)
    .map(([input, w]) => `${w === 1 ? "" : `${w}×`}${input}`)
    .join(" + ");
  const ladder = s.ladder.map(l => `${l.sigma}σ×${l.weight}`).join(", ");
  return (
    `forecast ${forecast}; budget ${s.collateralBudget} USDC (deposit +${s.depositBuffer * 100}%), ladder ${ladder}; ` +
    `max position ${usdOf(s.maxPosition)}, lean ${s.lean}σ, max daily loss ${s.maxDailyLoss} USDC, ` +
    `quotes good for ${s.quoteLifetimeMinutes} min`
  );
}

const clampTick = (m: Maker, tick: number) => Math.min(m.maxTick, Math.max(0, tick));
const who = (m: Maker, actor: Actor) => (actor === m.taker ? "taker" : "maker");
const when = (t: number) => new Date(t * 1000).toISOString();
const pct = (wad: bigint) => `${(Number(wad) / 1e16).toFixed(3)}%`;
const pctOf = (rate: number) => `${(rate * 100).toFixed(3)}%`;
const usd = (amount: bigint) => `${(Number(amount) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 0 })} USDC`;
const usdOf = (amount: number) => `${amount.toLocaleString("en-US", { maximumFractionDigits: 0 })} USDC`;
/** Whole USDC to the token's 6 decimals. */
const usdc = (amount: number) => BigInt(Math.floor(amount * 1e6));
const dollars = (amount: number) => `${amount < 0 ? "−" : "+"}$${Math.abs(amount).toFixed(2)}`;

/** Blocks per event query, under public RPCs' log-range limits. */
const LOG_CHUNK = 10_000;
/** Blocks seriesOrders reads again each pass: a node behind the head returns none of their logs. */
const RESCAN_BLOCKS = 30;

/** The report's lines for one book: the open series, then the past ones. */
async function report(m: Maker, latest: Block, deployedAt: number, days: number): Promise<string[]> {
  const now = latest.timestamp;
  const expiry = m.offset + (Math.floor((now - m.offset) / m.spacing) + 1) * m.spacing;
  const window = now - days * 24 * HOUR;
  // A series' P&L nets every deposit into it, so its flows are read from its opening: for the open series and
  // each that ended inside the window, at most a series length before the window.
  const flows = await seriesFlows(m, latest, deployedAt, window - m.length);
  const lines = [`${m.name}: series ending ${when(expiry)}, ${((expiry - now) / HOUR).toFixed(1)}h left`];

  const series = await m.book.getSeries(expiry);
  if (series.openedAt === 0n) lines.push("  not open");
  else lines.push(...(await openSeriesLines(m, latest, expiry, series, flows.get(expiry))));

  // Past series: those that ended inside the window.
  const past = [...flows.keys()].filter(e => e < expiry && e >= window).sort((a, b) => b - a);
  let total = 0;
  let counted = 0;
  for (const e of past) {
    const f = flows.get(e)!;
    let paid = f.claimed;
    let status = "claimed";
    if (!f.claimedAny) {
      const s = await m.book.getSeries(e);
      if (!s.finalized) {
        lines.push(`  ${when(e).slice(0, 10)}  waiting to finalize`);
        continue;
      }
      const a = await m.book.getAccount(e, m.bot);
      const units: bigint = a.indexUnits;
      const settlement: bigint = s.settlementIndex;
      paid = (a.collateral as bigint) + (a.fixedCash as bigint) + (units * settlement) / UNIT_SCALE;
      status = "settled, not claimed";
    }
    const pnl = Number(paid + f.withdrawn - f.deposited) / 1e6;
    total += pnl;
    counted++;
    lines.push(`  ${when(e).slice(0, 10)}  ${dollars(pnl)} (${status})`);
  }
  if (counted > 0) lines.push(`  past ${counted} series: ${dollars(total)}`);
  else if (past.length === 0) lines.push(`  no past series in the last ${days} days`);
  lines.push(`  all fills  ${fillSummary(await readFills(m))}`);
  return lines;
}

/** Exposure, orders, collateral, P&L and fill quality in the open series. */
async function openSeriesLines(
  m: Maker,
  latest: Block,
  expiry: number,
  series: any,
  flow: Flow | undefined,
): Promise<string[]> {
  const now = latest.timestamp;
  const lines: string[] = [];
  const account = await m.book.getAccount(expiry, m.bot);
  const [required, free]: bigint[] = await m.book.requiredCollateral(expiry, m.bot);
  const index = await indexNow(m, now);
  const { forecast: raw } = await forecastNow(m, latest);
  const sigma = sigmaAt(m.strategy, expiry - now);
  const band = reachable(m.funding, series, index);
  const range = rateRange(m.funding, band, index, expiry, now);
  const forecast = raw === undefined ? undefined : expectedSettlement(raw, sigma, range);
  const units: bigint = account.indexUnits;
  const position = (units < 0n ? -1 : 1) * (Number(notionalOf(m, units, index)) / 1e6);
  lines.push(
    `  forecast   ${
      raw === undefined || forecast === undefined
        ? "none (no input could be read)"
        : `${pctOf(raw)}${pctOf(forecast) === pctOf(raw) ? "" : `, ${pctOf(forecast)} on average inside the band`} (σ ${(sigma * 1e4).toFixed(1)} bp)`
    }; the rest of the series can pay ${pctOf(range.min)} to ${pctOf(range.max)}`,
  );

  const fraction = Math.max(-1, Math.min(1, position / m.strategy.maxPosition));
  const shiftBp = -m.strategy.lean * fraction * sigma * 1e4;
  lines.push(
    `  position   ${Math.abs(position) < 1 ? "flat" : `${position > 0 ? "pays" : "receives"} fixed on ${usdOf(Math.abs(position))}`}` +
      (Math.abs(shiftBp) >= 0.05
        ? `; the lean moves the ladder ${shiftBp > 0 ? "+" : "−"}${Math.abs(shiftBp).toFixed(1)} bp`
        : ""),
  );

  const mine = await ownOrders(m, expiry, latest);
  const rateOf = (tick: number) => (Number(m.minRate) + tick * Number(m.tickSize)) / 1e18;
  for (const [side, label] of [
    [PAY_FIXED, "bids"],
    [RECEIVE_FIXED, "asks"],
  ] as const) {
    const orders = mine
      .filter(o => o.side === side)
      .sort((a, b) => (side === PAY_FIXED ? b.tick - a.tick : a.tick - b.tick));
    const total = orders.reduce((sum, o) => sum + o.remaining, 0n);
    lines.push(`  ${label}       ${orders.length === 0 ? "none" : `${orders.length}, ${usd(total)}`}`);
    for (const o of orders) {
      const till =
        o.goodTill === 0n
          ? "until expiry"
          : BigInt(now) > o.goodTill
            ? "lapsed"
            : `till ${when(Number(o.goodTill)).slice(11, 16)}Z`;
      lines.push(`               ${pctOf(rateOf(o.tick))}  ${usd(o.remaining).padStart(16)}  ${till}`);
    }
  }
  lines.push(`  collateral ${usd(account.collateral)} deposited, ${usd(required)} in use, ${usd(free)} free`);

  // P&L: the position's value at expiry, plus fees and rebates (collateral less what was put in).
  const netIn = flow ? flow.deposited - flow.withdrawn : 0n;
  const fees = Number(account.collateral - netIn) / 1e6;
  const valueAt = (i: bigint) => Number(account.fixedCash + (units * i) / UNIT_SCALE) / 1e6 + fees;
  const [worst, best] = [valueAt(band.lo), valueAt(band.hi)].sort((a, b) => a - b);
  const marked =
    forecast === undefined ? undefined : markAtForecast(m, account, index, band, forecast, expiry, now) + fees;
  lines.push(
    `  P&L        ${marked === undefined ? "no forecast to mark at" : `${dollars(marked)} at the forecast`} ` +
      `(fees ${dollars(fees)}); settles between ${dollars(worst)} and ${dollars(best)}`,
  );

  lines.push(`  fills      ${fillSummary((await readFills(m)).filter(f => f.expiry === expiry))}`);
  return lines;
}

type LoggedFill = { expiry: number; side: string; notional: number; edgeQuotedBp: number; edgeNowBp: number };

/** Count, volume by side and notional-weighted edge of `fills`. */
function fillSummary(fills: LoggedFill[]): string {
  if (fills.length === 0) return "none logged here (the log is written where the bot runs)";
  const volume = fills.reduce((sum, f) => sum + f.notional, 0);
  const avg = (key: "edgeQuotedBp" | "edgeNowBp") => fills.reduce((sum, f) => sum + f[key] * f.notional, 0) / volume;
  const bids = fills.filter(f => f.side === "pay fixed").length;
  return (
    `${fills.length} (${bids} bids, ${fills.length - bids} asks), ${usdOf(volume)}; ` +
    `edge ${avg("edgeQuotedBp").toFixed(2)} bp as quoted, ${avg("edgeNowBp").toFixed(2)} bp now`
  );
}

type Flow = { deposited: bigint; withdrawn: bigint; claimed: bigint; claimedAny: boolean };

/** The bot's deposits, withdrawals and claims per series since `from` (unix seconds), from the book's events. */
async function seriesFlows(m: Maker, latest: Block, deployedAt: number, from: number): Promise<Map<number, Flow>> {
  // A book deployed inside the window needs no search for where it starts.
  const deployed = await m.provider.getBlock(deployedAt);
  const start =
    deployed && deployed.timestamp >= from ? deployedAt : (await blockAtOrBefore(m.provider, from, latest)).number;
  const flows = new Map<number, Flow>();
  const flow = (expiry: number) => {
    if (!flows.has(expiry)) flows.set(expiry, { deposited: 0n, withdrawn: 0n, claimed: 0n, claimedAny: false });
    return flows.get(expiry)!;
  };
  const f = m.book.filters;
  for (let lo = start; lo <= latest.number; lo += LOG_CHUNK) {
    const hi = Math.min(lo + LOG_CHUNK - 1, latest.number);
    const [deposits, withdrawals, claims] = await Promise.all([
      m.book.queryFilter(f.Deposited(null, m.bot), lo, hi),
      m.book.queryFilter(f.Withdrawn(null, m.bot), lo, hi),
      m.book.queryFilter(f.Claimed(null, m.bot), lo, hi),
    ]);
    for (const e of deposits) flow(Number(e.args.expiry)).deposited += e.args.amount;
    for (const e of withdrawals) flow(Number(e.args.expiry)).withdrawn += e.args.amount;
    for (const e of claims) {
      const x = flow(Number(e.args.expiry));
      x.claimed += e.args.amount;
      x.claimedAny = true;
    }
  }
  return flows;
}

/**
 * The fill log's entries, or none where the bot doesn't run. Streamed: the log only grows, and the daily
 * summary reads it beside the passes, which a synchronous read of all of it would stall.
 */
async function readFills(m: Maker): Promise<LoggedFill[]> {
  if (!fs.existsSync(m.fillsFile)) return [];
  const fills: LoggedFill[] = [];
  const lines = readline.createInterface({ input: fs.createReadStream(m.fillsFile), crlfDelay: Infinity });
  for await (const line of lines) if (line.trim() !== "") fills.push(JSON.parse(line));
  return fills;
}
