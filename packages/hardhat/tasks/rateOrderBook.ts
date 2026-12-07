import fs from "fs";
import path from "path";
import { task, types } from "hardhat/config";
import { HardhatRuntimeEnvironment } from "hardhat/types";
import { feesOf } from "../deploy/rateorderbook/01_deploy_rate_order_book";
import { bookDeploymentName, realUsdcBooks } from "../scripts/rateOrderBookCollateral";
import { MARKET_OWNER_SAFE } from "../scripts/rateOrderBookRoles";

/**
 * Hand-testing tasks for the rate order books. On `localhost` (a `pnpm fork` node) they act as the
 * node's account #0, TEST_WALLET, or --account (impersonated if the node does not hold it); elsewhere
 * as the first configured signer. Rates are in %, notionals and amounts in USDC. --book picks the book
 * (aave, the default, compound, aave7d, compound7d, funding or ethfunding; or set ORDER_BOOK). RATE_ORDER_BOOK_COLLATERAL=usdc points them
 * at the real-USDC books (scripts/rateOrderBookCollateral.ts).
 *
 *   npx hardhat orderbook-status --network localhost
 *   npx hardhat orderbook-take --side pay --rate 4.7 --notional 5000000 --network localhost
 *   npx hardhat orderbook-warp --hours 12 --network localhost
 *   npx hardhat orderbook-settle --network localhost
 *   npx hardhat orderbook-claim --network localhost
 *   npx hardhat orderbook-funding-rate --rate 20 --network localhost   (the funding book's mock feed)
 *   npx hardhat orderbook-keep --network base   (clean, finalize, checkpoint and open every book; --dry-run to check)
 *   npx hardhat orderbook-make --network localhost   (a simple market maker: tasks/rateOrderBookMaker.ts)
 *   npx hardhat orderbook-admin --network base   (fees to the deploy config, owner to the market owner Safe; --dry-run)
 */
const DAY = 24 * 3600;
const HOUR = 3600;
const YEAR = 365 * DAY;
const WAD = 10n ** 18n;
const UNIT_SCALE = 10n ** 45n;
/** The funding book's index is offset by 1e36 and moves 1e9 per WAD of cumulative funding. */
const FUNDING_SCALE = 10n ** 9n;
const SIDES: Record<string, number> = { pay: 0, receive: 1 };
const SIDE_NAMES = ["PAY_FIXED", "RECEIVE_FIXED"];

/**
 * Each book the tasks know: its deployment, its contract, whether its index is cumulative or funding, the rate it
 * tracks (the 7-day books track the daily ones'), and a funding book's Hyperliquid coin.
 */
export const BOOKS = {
  aave: { deployment: "RateOrderBook", contract: "RateOrderBook", kind: "cumulative", source: "aave" },
  compound: {
    deployment: "RateOrderBook_compound_usdc_borrow",
    contract: "RateOrderBook",
    kind: "cumulative",
    source: "compound",
  },
  aave7d: {
    deployment: "RateOrderBook_aave_usdc_borrow_7d",
    contract: "RateOrderBook",
    kind: "cumulative",
    source: "aave",
  },
  compound7d: {
    deployment: "RateOrderBook_compound_usdc_borrow_7d",
    contract: "RateOrderBook",
    kind: "cumulative",
    source: "compound",
  },
  funding: {
    deployment: "FundingRateOrderBook_hl_btc",
    contract: "FundingRateOrderBook",
    kind: "funding",
    source: "funding",
    coin: "BTC",
  },
  ethfunding: {
    deployment: "FundingRateOrderBook_hl_eth",
    contract: "FundingRateOrderBook",
    kind: "funding",
    source: "ethfunding",
    coin: "ETH",
  },
  // Sepolia's book, on a mock index (deploy/rateorderbook/00_deploy_order_book_index_sources.ts).
  mock: { deployment: "RateOrderBook_mock", contract: "RateOrderBook", kind: "cumulative", source: "mock" },
} as const;
export type BookName = keyof typeof BOOKS;
const BOOK_PARAM =
  "Book: aave, compound, aave7d, compound7d, funding, ethfunding or mock (default: ORDER_BOOK, else aave)";

type Context = Awaited<ReturnType<typeof context>>;

/** A revert's custom error name, or the message when there is none. */
export function revertReason(error: any): string {
  const message = String(error?.shortMessage ?? error?.message ?? error);
  const name = error?.revert?.name ?? message.match(/custom error '(\w+)/)?.[1];
  if (name) return name;
  // An error the calling contract's ABI doesn't know: its selector says whose it is.
  const data = error?.data;
  return typeof data === "string" && data.length >= 10 ? `${message} [${data.slice(0, 10)}]` : message;
}

export function bookName(arg?: string): BookName {
  const name = (arg || process.env.ORDER_BOOK || "aave").toLowerCase();
  if (!(name in BOOKS)) throw new Error(`--book must be one of ${Object.keys(BOOKS).join(", ")}, got "${name}"`);
  return name as BookName;
}

async function context(hre: HardhatRuntimeEnvironment, accountArg?: string, expiryArg?: string, bookArg?: string) {
  const { ethers, deployments, network } = hre;
  const profile = BOOKS[bookName(bookArg)];
  const deployment = await deployments.get(bookDeploymentName(profile.deployment));
  let signer;
  if (network.name === "localhost") {
    const node = new ethers.JsonRpcProvider((network.config as { url: string }).url);
    const held: string[] = (await node.send("eth_accounts", [])).map((a: string) => a.toLowerCase());
    const account = ethers.getAddress(accountArg || process.env.TEST_WALLET || held[0]);
    if (!held.includes(account.toLowerCase())) await node.send("hardhat_impersonateAccount", [account]);
    signer = new ethers.JsonRpcSigner(node, account);
  } else {
    [signer] = await ethers.getSigners();
  }
  const book = (await ethers.getContractAt(profile.contract, deployment.address)).connect(signer) as any;
  const now = (await ethers.provider.getBlock("latest"))!.timestamp;
  const [spacing, offset] = (await Promise.all([book.seriesSpacing(), book.expiryOffset()])).map(Number);
  // The series trading now, or the next to open.
  const expiry = expiryArg ? Number(expiryArg) : offset + (Math.floor((now - offset) / spacing) + 1) * spacing;
  const account = await signer.getAddress();
  const funding = profile.kind === "funding";
  // A funding book's ticks start at minRate (negative rates); a cumulative book's at zero.
  const minRate: bigint = funding ? await book.minRate() : 0n;
  return { hre, ethers, network, book, account, expiry, spacing, now, funding, minRate };
}

function requireLocal(c: Context) {
  if (c.network.name !== "localhost")
    throw new Error("Time travel is only available on a local fork (--network localhost)");
}

async function toTick(c: Context, ratePct: string): Promise<bigint> {
  const tickSize: bigint = await c.book.tickSize();
  return BigInt(Math.round((Number(ratePct) * 1e16 - Number(c.minRate)) / Number(tickSize)));
}

/** Annualized rate between two of the book's indices `seconds` apart. */
function realizedRate(c: Context, from: bigint, to: bigint, seconds: number): bigint {
  if (c.funding) return ((to - from) * BigInt(YEAR)) / (FUNDING_SCALE * BigInt(seconds));
  return ((to - from) * WAD * BigInt(YEAR)) / (from * BigInt(seconds));
}

/** Notional of a position's index units at `index`. */
function notionalOf(c: Context, units: bigint, index: bigint): bigint {
  const abs = units < 0n ? -units : units;
  return c.funding ? abs / WAD : (abs * index) / UNIT_SCALE;
}

function parseSide(side: string): number {
  const s = SIDES[side.toLowerCase()];
  if (s === undefined) throw new Error(`--side must be "pay" or "receive", got "${side}"`);
  return s;
}

const usd = (c: Context, amount: bigint) =>
  `${Number(c.ethers.formatUnits(amount, 6)).toLocaleString("en-US", { maximumFractionDigits: 2 })} USDC`;
const pct = (wad: bigint) => `${(Number(wad) / 1e16).toFixed(3)}%`;
const tickPct = (c: Context, tick: bigint, tickSize: bigint) => pct(c.minRate + tick * tickSize);

async function currentIndex(c: Context): Promise<bigint> {
  if (c.funding) {
    const now = (await c.ethers.provider.getBlock("latest"))!.timestamp;
    const [index, available] = await c.book.indexAt(Math.floor(now / HOUR));
    if (!available) throw new Error("The funding feed has not reported the current hour");
    return index;
  }
  const source = await c.ethers.getContractAt(
    ["function getCumulativeIndex() view returns (uint256, bool)"],
    await c.book.indexSource(),
  );
  const [index] = await source.getCumulativeIndex();
  return index;
}

function payoff(fixedCash: bigint, units: bigint, index: bigint): bigint {
  return fixedCash + (units * index) / UNIT_SCALE;
}

async function printFills(c: Context, receipt: any) {
  const tickSize: bigint = await c.book.tickSize();
  let total = 0n;
  for (const log of receipt.logs) {
    let parsed;
    try {
      parsed = c.book.interface.parseLog(log);
    } catch {
      continue;
    }
    if (parsed?.name === "Filled") {
      total += parsed.args.notional;
      console.log(
        `  filled ${usd(c, parsed.args.notional)} at ${tickPct(c, BigInt(parsed.args.tick), tickSize)} (fee ${usd(c, parsed.args.fee)})`,
      );
    } else if (parsed?.name === "OrderCancelled") {
      console.log(
        `  skipped order ${parsed.args.orderId} (${["user", "expired", "self-trade", "underfunded"][Number(parsed.args.reason)]})`,
      );
    }
  }
  if (total === 0n) console.log("  nothing filled (no resting orders within your limit)");
}

async function printAccount(c: Context) {
  const series = await c.book.getSeries(c.expiry);
  const a = await c.book.getAccount(c.expiry, c.account);
  console.log(`\nAccount ${c.account}`);
  // Resting orders add to the margin only what they could lose on top of the position.
  const [positionMargin]: bigint[] = await c.book.requiredCollateral(c.expiry, c.account);
  const ordersMargin: bigint = (await c.book.marginUsed(c.expiry, c.account)) - positionMargin;
  console.log(`  collateral ${usd(c, a.collateral)} (resting orders add ${usd(c, ordersMargin)} to the margin)`);
  if (a.indexUnits === 0n) {
    console.log("  no position");
    return;
  }
  const index = series.finalized ? series.settlementIndex : await currentIndex(c);
  const notional = notionalOf(c, a.indexUnits, index);
  console.log(
    `  position   ${a.indexUnits > 0n ? "PAY_FIXED (wins if rates rise)" : "RECEIVE_FIXED (wins if rates fall)"}, ~${usd(c, notional)}`,
  );
  if (series.finalized) {
    console.log(
      `  settled    result ${usd(c, payoff(a.fixedCash, a.indexUnits, series.settlementIndex))} on top of collateral`,
    );
    return;
  }
  // A cumulative index only rises, so the lowest it can settle at is where it is now; funding can fall.
  const floor = c.funding ? series.indexLo : index;
  const lo = floor < series.indexLo ? series.indexLo : floor > series.indexHi ? series.indexHi : floor;
  const ends = [payoff(a.fixedCash, a.indexUnits, lo), payoff(a.fixedCash, a.indexUnits, series.indexHi)];
  const worst = ends[0] < ends[1] ? ends[0] : ends[1];
  const best = ends[0] < ends[1] ? ends[1] : ends[0];
  const [required, free] = await c.book.requiredCollateral(c.expiry, c.account);
  console.log(`  result     between ${usd(c, worst)} and ${usd(c, best)} at settlement`);
  console.log(`  margin     required ${usd(c, required)}, free ${usd(c, free)}`);
}

task("orderbook-status", "Show the current series, the top of the book and your account")
  .addOptionalParam("account", "Account to show (default: node account #0 or TEST_WALLET)")
  .addOptionalParam("expiry", "Series expiry (unix seconds; default: the series trading now)")
  .addOptionalParam("depth", "Price levels to show per side", 5, types.int)
  .addOptionalParam("book", BOOK_PARAM)
  .setAction(async (args, hre) => {
    const c = await context(hre, args.account, args.expiry, args.book);
    const series = await c.book.getSeries(c.expiry);
    if (series.openedAt === 0n) {
      console.log(
        `Series ${new Date(c.expiry * 1000).toISOString()} is not open. Run scripts/rateOrderBookLocalSetup.ts.`,
      );
      return;
    }
    const tickSize: bigint = await c.book.tickSize();
    const maxTick = BigInt(await c.book.maxTick());
    const halfWidth: bigint = await c.book.bandHalfWidth();
    const hoursLeft = Math.max(0, c.expiry - c.now) / 3600;
    console.log(
      `Series ${new Date(c.expiry * 1000).toISOString()} (${c.expiry})${series.finalized ? " — settled" : ""}`,
    );
    console.log(`  now        ${new Date(c.now * 1000).toISOString()}, ${hoursLeft.toFixed(2)}h to expiry`);
    // A cumulative index never falls, so its band stops at zero; funding's may reach below it.
    const bandLo = !c.funding && series.bandCentre < halfWidth ? 0n : series.bandCentre - halfWidth;
    console.log(
      `  band       centre ${pct(series.bandCentre)}, range ${pct(bandLo)} – ${pct(series.bandCentre + halfWidth)}`,
    );
    if (!series.finalized) {
      // A funding fill enters at the start of its hour, so its series' clock runs in whole hours.
      const start = c.funding ? Math.floor(Number(series.openedAt) / HOUR) * HOUR : Number(series.openedAt);
      const end = c.funding ? Math.floor(c.now / HOUR) * HOUR : c.now;
      const realized = end > start ? realizedRate(c, series.indexOpen, await currentIndex(c), end - start) : undefined;
      console.log(`  realized   ${realized === undefined ? "—" : pct(realized)} since the series opened`);
    }

    for (const [side, label, step] of [
      [1, "asks (you pay fixed)", 1n],
      [0, "bids (you receive fixed)", -1n],
    ] as const) {
      const [found, best] = await c.book.bestTick(c.expiry, side);
      console.log(`  ${label}`);
      if (!found) {
        console.log("    (empty)");
        continue;
      }
      let shown = 0;
      for (let tick = BigInt(best); shown < args.depth && tick >= 0n && tick <= maxTick; tick += step) {
        const [, , total] = await c.book.getLevel(c.expiry, side, tick);
        if (total > 0n) {
          console.log(`    ${tickPct(c, tick, tickSize)}  ${usd(c, total)}`);
          shown++;
        }
        if (Math.abs(Number(tick - BigInt(best))) > 400) break;
      }
    }
    await printAccount(c);
  });

task("orderbook-take", "Fill resting orders now, up to a limit rate")
  .addParam("side", "pay (pay fixed, fills asks) or receive (receive fixed, fills bids)")
  .addParam("rate", "Limit rate in %: the most you pay, or the least you receive")
  .addParam("notional", "Notional in USDC")
  .addOptionalParam("minFilled", "Revert unless at least this much fills, in USDC (default: 0)", "0")
  .addOptionalParam("account", "Account to trade as")
  .addOptionalParam("expiry", "Series expiry (default: the series trading now)")
  .addOptionalParam("book", BOOK_PARAM)
  .setAction(async (args, hre) => {
    const c = await context(hre, args.account, args.expiry, args.book);
    const side = parseSide(args.side);
    const tick = await toTick(c, args.rate);
    const notional = c.ethers.parseUnits(args.notional, 6);
    const minFilled = c.ethers.parseUnits(args.minFilled, 6);
    console.log(`${SIDE_NAMES[side]} ${usd(c, notional)} with limit ${args.rate}%`);
    const receipt = await (await c.book.take(c.expiry, side, tick, notional, minFilled, 32)).wait();
    await printFills(c, receipt);
    await printAccount(c);
  });

task("orderbook-place", "Post a resting order (fills immediately where it crosses, unless --post-only)")
  .addParam("side", "pay or receive")
  .addParam("rate", "Fixed rate in %")
  .addParam("notional", "Notional in USDC")
  .addFlag("postOnly", "Revert instead of filling if the order would cross")
  .addOptionalParam("account", "Account to trade as")
  .addOptionalParam("expiry", "Series expiry (default: the series trading now)")
  .addOptionalParam("book", BOOK_PARAM)
  .setAction(async (args, hre) => {
    const c = await context(hre, args.account, args.expiry, args.book);
    const side = parseSide(args.side);
    const tick = await toTick(c, args.rate);
    const notional = c.ethers.parseUnits(args.notional, 6);
    const receipt = await (await c.book.place(c.expiry, side, tick, notional, args.postOnly, 0)).wait();
    await printFills(c, receipt);
    const placed = receipt.logs
      .map((log: any) => {
        try {
          return c.book.interface.parseLog(log);
        } catch {
          return null;
        }
      })
      .find((p: any) => p?.name === "OrderPlaced");
    if (placed) console.log(`  resting order ${placed.args.orderId}: ${usd(c, placed.args.notional)} at ${args.rate}%`);
    await printAccount(c);
  });

task("orderbook-deposit", "Deposit USDC collateral into a series")
  .addParam("amount", "Amount in USDC")
  .addOptionalParam("account", "Account to deposit for")
  .addOptionalParam("expiry", "Series expiry (default: the series trading now)")
  .addOptionalParam("book", BOOK_PARAM)
  .setAction(async (args, hre) => {
    const c = await context(hre, args.account, args.expiry, args.book);
    const amount = c.ethers.parseUnits(args.amount, 6);
    const usdc = await c.ethers.getContractAt(
      ["function approve(address spender, uint256 amount) returns (bool)"],
      await c.book.collateralToken(),
    );
    await (await (usdc.connect(c.book.runner) as any).approve(await c.book.getAddress(), amount)).wait();
    await (await c.book.deposit(c.expiry, amount)).wait();
    await printAccount(c);
  });

task("orderbook-warp", "Advance local time (local fork only)")
  .addParam("hours", "Hours to advance", undefined, types.float)
  .setAction(async (args, hre) => {
    if (hre.network.name !== "localhost")
      throw new Error("Time travel is only available on a local fork (--network localhost)");
    await hre.network.provider.request({ method: "evm_increaseTime", params: [Math.round(args.hours * 3600)] });
    await hre.network.provider.request({ method: "evm_mine", params: [] });
    const now = (await hre.ethers.provider.getBlock("latest"))!.timestamp;
    console.log(`Now ${new Date(now * 1000).toISOString()}`);
  });

task("orderbook-settle", "Jump just past expiry and finalize (local fork only)")
  .addOptionalParam("expiry", "Series expiry (default: the series trading now)")
  .addOptionalParam("book", BOOK_PARAM)
  .setAction(async (args, hre) => {
    const c = await context(hre, undefined, args.expiry, args.book);
    requireLocal(c);
    const now = (await hre.ethers.provider.getBlock("latest"))!.timestamp;
    if (now <= c.expiry) {
      await hre.network.provider.request({ method: "evm_setNextBlockTimestamp", params: [c.expiry + 1] });
    }
    await (await c.book.finalize(c.expiry)).wait();
    const s = await c.book.getSeries(c.expiry);
    const start = c.funding ? Math.floor(Number(s.openedAt) / HOUR) * HOUR : Number(s.openedAt);
    const realized = realizedRate(c, s.indexOpen, s.settlementIndex, c.expiry - start);
    console.log(
      `Settled ${new Date(c.expiry * 1000).toISOString()}: realized ${pct(realized)} over the series (clamped to the band)`,
    );
    await printAccount(c);
  });

task("orderbook-claim", "Claim a settled series' collateral plus result")
  .addOptionalParam("account", "Account to claim for")
  .addOptionalParam("expiry", "Series expiry (default: the series trading now, or the one just settled)")
  .addOptionalParam("into", "Expiry of a live series to claim into instead of the wallet")
  .addOptionalParam("book", BOOK_PARAM)
  .setAction(async (args, hre) => {
    const c = await context(hre, args.account, args.expiry, args.book);
    // Right after `orderbook-settle` the clock is past the expiry, so default to the series that just ended.
    const expiry = args.expiry
      ? c.expiry
      : (await c.book.getSeries(c.expiry)).finalized
        ? c.expiry
        : c.expiry - c.spacing;
    const series = (e: number) => new Date(e * 1000).toISOString();
    if (args.into) {
      const into = Number(args.into);
      const amount = await c.book.claimInto.staticCall(expiry, into);
      await (await c.book.claimInto(expiry, into)).wait();
      console.log(`Claimed ${usd(c, amount)} from series ${series(expiry)} into series ${series(into)}`);
      return;
    }
    const amount = await c.book.claim.staticCall(expiry, c.account);
    await (await c.book.claim(expiry, c.account)).wait();
    console.log(`Claimed ${usd(c, amount)} from series ${series(expiry)}`);
  });

task("orderbook-funding-rate", "Set a funding book's mock feed rate from the next hour on (local fork only)")
  .addParam("rate", "Annualized funding rate in % (hourly = rate / 8760; may be negative)")
  .addOptionalParam("book", "funding or ethfunding (default: ORDER_BOOK, else funding)")
  .setAction(async (args, hre) => {
    if (hre.network.name !== "localhost") throw new Error("The mock funding feed only runs on a local fork");
    const profile = BOOKS[bookName(args.book || process.env.ORDER_BOOK || "funding")];
    if (profile.kind !== "funding") throw new Error("--book must be a funding book");
    const deployment = await hre.deployments.get(bookDeploymentName(profile.deployment));
    const book = await hre.ethers.getContractAt(profile.contract, deployment.address);
    const source = await hre.ethers.getContractAt("MockFundingIndexSource", await book.indexSource());
    const hourly = BigInt(Math.round((Number(args.rate) * 1e16) / (YEAR / HOUR)));
    await (await source.setHourly(hourly)).wait();
    console.log(`Funding ${args.rate}% a year (${Number(hourly) / 1e16}% an hour) from the next hour`);
  });

task(
  "orderbook-keep",
  "Keep the order books running: clean expired orders, finalize ended series, checkpoint, open the next. Safe to rerun.",
)
  .addOptionalParam(
    "book",
    "aave, compound, aave7d, compound7d, funding, ethfunding or mock (default: every deployed book)",
  )
  .addOptionalParam("lookback", "How many past series to check for finalizing", 7, types.int)
  .addOptionalParam("scan", "How many recent order ids to check for expired orders", 500, types.int)
  .addFlag("dryRun", "Check every step without sending a transaction")
  .setAction(async (args, hre) => {
    const { ethers, deployments, network } = hre;
    let signer;
    if (network.name === "localhost") {
      const node = new ethers.JsonRpcProvider((network.config as { url: string }).url);
      signer = new ethers.JsonRpcSigner(node, (await node.send("eth_accounts", []))[0]);
    } else {
      [signer] = await ethers.getSigners();
    }
    const names = (args.book ? [bookName(args.book)] : Object.keys(BOOKS)) as BookName[];
    const now = (await ethers.provider.getBlock("latest"))!.timestamp;
    const when = (t: number) => new Date(t * 1000).toISOString();
    console.log(`${args.dryRun ? "Dry run at" : "Keeping at"} ${when(now)} as ${await signer.getAddress()}`);

    for (const name of names) {
      const profile = BOOKS[name];
      const deploymentName = bookDeploymentName(profile.deployment);
      const deployment = await deployments.getOrNull(deploymentName);
      if (!deployment) {
        if (args.book) throw new Error(`${deploymentName} is not deployed on ${network.name}`);
        continue;
      }
      const book = (await ethers.getContractAt(profile.contract, deployment.address)).connect(signer) as any;
      console.log(`\n${deploymentName} ${deployment.address}`);
      // Sends `fn` unless this is a dry run; a revert is reported, never thrown, so one book's state
      // never stops the others.
      const step = async (label: string, fn: string, fnArgs: unknown[]) => {
        try {
          await book[fn].staticCall(...fnArgs);
        } catch (error) {
          console.log(`  ${label}: not yet (${revertReason(error)})`);
          return false;
        }
        if (args.dryRun) {
          console.log(`  ${label}: would send`);
          return true;
        }
        const receipt = await (await book[fn](...fnArgs)).wait();
        console.log(`  ${label}: done (${receipt.hash})`);
        return true;
      };

      const [spacing, offset, length, cutoff] = (
        await Promise.all([book.seriesSpacing(), book.expiryOffset(), book.seriesLength(), book.cutoff()])
      ).map(Number);
      const firstAfter = (t: number) => offset + (Math.floor((t - offset) / spacing) + 1) * spacing;

      // 0. Clean expired orders, which only use up takers' visits and block post-only orders.
      const nextId = Number(await book.nextOrderId());
      const expired: number[] = [];
      for (let id = Math.max(1, nextId - args.scan); id < nextId; id++) {
        const o = await book.getOrder(id);
        if (o.owner !== ethers.ZeroAddress && o.goodTill !== 0n && BigInt(now) > o.goodTill) expired.push(id);
      }
      if (expired.length === 0) console.log("  clean: no expired orders");
      for (let i = 0; i < expired.length; i += 100) {
        const batch = expired.slice(i, i + 100);
        await step(`clean ${batch.length} expired order${batch.length === 1 ? "" : "s"}`, "cleanExpired", [batch]);
      }

      // 1. Finalize series that have ended.
      for (let expiry = firstAfter(now) - spacing, i = 0; i < args.lookback; expiry -= spacing, i++) {
        const s = await book.getSeries(expiry);
        if (s.openedAt !== 0n && !s.finalized) await step(`finalize ${when(expiry)}`, "finalize", [expiry]);
      }

      // 2. A cumulative book centres a new series on a checkpoint 12–48h old, and records one when a
      //    series opens. Record another whenever the spacing allows, so a missed day leaves one behind.
      if (profile.kind === "cumulative") {
        const [last] = await book.latestCheckpoint();
        const spacingDue = Number(await book.CHECKPOINT_SPACING());
        if (last === 0n || now >= Number(last) + spacingDue) await step("checkpoint", "poke", []);
        else console.log(`  checkpoint: latest ${when(Number(last))}, next from ${when(Number(last) + spacingDue)}`);
      }

      // 3. Open every series that may open now and still has trading time left.
      for (let expiry = firstAfter(now); expiry - length <= now; expiry += spacing) {
        if (expiry - now <= cutoff) continue;
        const s = await book.getSeries(expiry);
        if (s.openedAt !== 0n) {
          console.log(`  open ${when(expiry)}: already open`);
          continue;
        }
        await step(`open ${when(expiry)}`, "openSeries", [expiry]);
      }
    }
  });

task(
  "orderbook-admin",
  "Bring each order book's fees to the deploy config's and hand it to the market owner Safe. Safe to rerun.",
)
  .addOptionalParam(
    "book",
    "aave, compound, aave7d, compound7d, funding, ethfunding or mock (default: every deployed book)",
  )
  .addFlag("dryRun", "Check every step without sending a transaction")
  .setAction(async (args, hre) => {
    const { ethers, deployments, network } = hre;
    const safe = ethers.getAddress(MARKET_OWNER_SAFE);
    const local = network.name === "localhost";
    const node = local ? new ethers.JsonRpcProvider((network.config as { url: string }).url) : undefined;
    // Hardhat cannot execute calls at a fork's first block; one local block moves "latest" past it.
    if (node) await node.send("evm_mine", []);
    const threshold = await new ethers.Contract(
      safe,
      ["function getThreshold() view returns (uint256)"],
      ethers.provider,
    )
      .getThreshold()
      .catch(() => undefined);
    if (threshold === undefined) throw new Error(`The market owner Safe ${safe} is not a Safe on ${network.name}`);
    // Base's kUSD books are test books its key keeps: only the real-USDC ones go to the Safe.
    if ((await ethers.provider.getNetwork()).chainId === 8453n && !realUsdcBooks())
      throw new Error("On Base orderbook-admin hands over the real-USDC books: set RATE_ORDER_BOOK_COLLATERAL=usdc");
    const [configured] = local || args.dryRun ? [] : await ethers.getSigners();
    const bp = (rate: bigint) => `${Number(rate) / 1e14} bp`;
    console.log(`${args.dryRun ? "Dry run" : "Running"} on ${network.name}: owner to ${safe} (market owner Safe)`);

    // What the Safe signs once the keys have done their part: each accept, and fee changes on books it already owns.
    const safeTxs: { to: string; value: string; data: string; label: string }[] = [];
    const names = (args.book ? [bookName(args.book)] : Object.keys(BOOKS)) as BookName[];
    for (const name of names) {
      const profile = BOOKS[name];
      const deploymentName = bookDeploymentName(profile.deployment);
      const deployment = await deployments.getOrNull(deploymentName);
      if (!deployment) {
        if (args.book) throw new Error(`${deploymentName} is not deployed on ${network.name}`);
        continue;
      }
      // On the provider, not a signer, so a check can run as the owner (`from`) whoever runs the task.
      const book = (await ethers.getContractAt(profile.contract, deployment.address)).connect(ethers.provider) as any;
      const [owner, pending, taker, rebate, max] = await Promise.all([
        book.owner(),
        book.pendingOwner(),
        book.takerFeeRate(),
        book.makerRebateRate(),
        book.MAX_TAKER_FEE_RATE(),
      ]);
      const target = feesOf(profile.deployment);
      if (target.takerFeeRate > max || target.makerRebateRate > target.takerFeeRate)
        throw new Error(
          `${deploymentName}: fees ${bp(target.takerFeeRate)} / ${bp(target.makerRebateRate)} out of range`,
        );
      const feesDue = taker !== target.takerFeeRate || rebate !== target.makerRebateRate;
      const fees = `taker ${bp(taker)}, rebate ${bp(rebate)}`;
      console.log(`\n${deploymentName} ${deployment.address}\n  owner ${owner}, ${fees}`);

      if (owner === safe) {
        console.log("  owner: the Safe already");
        if (feesDue) {
          safeTxs.push({
            to: deployment.address,
            value: "0",
            data: book.interface.encodeFunctionData("setFees", [target.takerFeeRate, target.makerRebateRate]),
            label: `${deploymentName}: setFees ${bp(target.takerFeeRate)} / ${bp(target.makerRebateRate)}`,
          });
          console.log(`  fees: to ${bp(target.takerFeeRate)} in the Safe batch`);
        } else console.log("  fees: as configured");
        continue;
      }

      // The owner is a key: it sets the fees and starts the hand-over; the Safe accepts.
      let signer: import("ethers").Signer | undefined;
      if (node && !args.dryRun) {
        await node.send("hardhat_impersonateAccount", [owner]);
        await node.send("hardhat_setBalance", [owner, "0xde0b6b3a7640000"]);
        signer = new ethers.JsonRpcSigner(node, owner);
      } else if (configured) {
        if ((await configured.getAddress()) !== owner) {
          console.log(`  skipped: owned by ${owner}, not the signer ${await configured.getAddress()}`);
          continue;
        }
        signer = configured;
      }
      // Sends `fn` as the owner unless this is a dry run; a revert is reported, never thrown, so one book's state
      // never stops the others.
      const step = async (label: string, fn: string, fnArgs: unknown[]) => {
        try {
          await book[fn].staticCall(...fnArgs, { from: owner });
        } catch (error) {
          console.log(`  ${label}: refused (${revertReason(error)})`);
          return false;
        }
        if (args.dryRun) {
          console.log(`  ${label}: would send`);
          return true;
        }
        const receipt = await (await book.connect(signer)[fn](...fnArgs)).wait();
        console.log(`  ${label}: done (${receipt.hash})`);
        return true;
      };
      if (feesDue)
        await step(`fees to ${bp(target.takerFeeRate)} / ${bp(target.makerRebateRate)}`, "setFees", [
          target.takerFeeRate,
          target.makerRebateRate,
        ]);
      else console.log("  fees: as configured");
      const handed = pending === safe || (await step("transferOwnership to the Safe", "transferOwnership", [safe]));
      if (pending === safe) console.log("  transferOwnership: the Safe is already pending");
      if (handed)
        safeTxs.push({
          to: deployment.address,
          value: "0",
          data: book.interface.encodeFunctionData("acceptOwnership", []),
          label: `${deploymentName}: acceptOwnership`,
        });
    }

    if (safeTxs.length === 0) {
      console.log("\nNothing for the Safe to sign.");
      return;
    }
    // A Safe Transaction Builder batch: Safe{Wallet} → Apps → Transaction Builder → drag in this file, then sign.
    const { chainId } = await ethers.provider.getNetwork();
    const file = path.join(hre.config.paths.cache, "orderbook-admin", `safe-batch-${network.name}.json`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const batch = {
      version: "1.0",
      chainId: chainId.toString(),
      createdAt: Date.now(),
      meta: {
        name: "Order books: accept ownership and fees",
        description: safeTxs.map(t => t.label).join("; "),
        createdFromSafeAddress: safe,
      },
      transactions: safeTxs.map(({ to, value, data }) => ({
        to,
        value,
        data,
        contractMethod: null,
        contractInputsValues: null,
      })),
    };
    fs.writeFileSync(file, JSON.stringify(batch, null, 2));
    console.log(`\nFor the Safe (${safeTxs.length} transaction${safeTxs.length === 1 ? "" : "s"}), ${file}:`);
    for (const t of safeTxs) console.log(`  ${t.label}`);
    if (args.dryRun) console.log("A dry run sent nothing: its accepts revert until the keys' transfers land.");
  });
