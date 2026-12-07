/**
 * Rate order book upkeep (packages/hardhat/contracts/rateorderbook): finalizes ended series, records the band
 * checkpoints a cumulative book centres new series on, and opens the next series, all of which anyone may call.
 * The decisions are in orderbook_plan.ts. Every write is preflighted with a static call, so one that would revert
 * ("not yet": the index for the hour isn't reported, the series isn't openable) is logged and never sent.
 */

import { ethers } from "ethers";
import { NETWORK_CONFIGS, NonceManager, sendTransaction, writesEnabled, type LogLevel } from "../shared";
import { KEEPER_CONFIG } from "./config";
import { CUMULATIVE_ORDER_BOOK_ABI, FUNDING_ORDER_BOOK_ABI, ORDER_BOOK_ABI, ORDER_BOOKS } from "./constants";
import { endedExpiries, openableExpiries, planBook, type SeriesState, type SeriesTiming } from "./orderbook_plan";
import { isFirstRunAfter, resolveRateUpDownMarkets, type RateUpDownMarketMap } from "./rate_updown_plan";
import { confirmTx } from "./tx_log";

type Logger = (message: any, level?: LogLevel) => void;
type Kind = "cumulative" | "funding";

/** A book's kind never changes, so a warm container reads it once. Keyed by `network:address`: the same address
 *  can hold a different contract on another chain. */
const kindCache = new Map<string, Kind>();

/**
 * The order books to look after, per network: KEEPER_ORDERBOOKS when set, else constants.ts ORDER_BOOKS. Bad
 * entries are dropped with an error log. Empty when the upkeep is switched off.
 */
export function loadOrderBooks(logger: Logger): RateUpDownMarketMap {
  const cfg = KEEPER_CONFIG.orderBooks;
  const invalidSwitch = cfg.enabledInvalidValue;
  if (invalidSwitch !== null) {
    logger(
      `KEEPER_ORDERBOOK_ENABLED="${invalidSwitch}" is not a recognised value (true/false, 1/0, on/off, yes/no). ` +
        `The order book upkeep is OFF until it is fixed.`,
      "error",
    );
  }
  if (!cfg.enabled) return {};
  // The same `network:0xaddress` list format and validation as the RateUpDown markets.
  const { markets, errors, source } = resolveRateUpDownMarkets(
    cfg.booksOverride,
    ORDER_BOOKS,
    Object.keys(NETWORK_CONFIGS),
  );
  const origin = source === "env" ? "KEEPER_ORDERBOOKS" : "constants.ts ORDER_BOOKS";
  for (const error of errors) logger(`Order book config (${origin}): ${error}`, "error");
  return markets;
}

/** Runs the order book upkeep for one chain's books. Errors are contained per book. */
export async function runOrderBookUpkeep(
  books: readonly string[],
  signer: ethers.Signer,
  nonceManager: NonceManager,
  logger: Logger,
  network: string,
): Promise<void> {
  console.log(`\n--- Order book upkeep (${network}) ---`);
  const provider = signer.provider;
  if (!provider) throw new Error("Order book upkeep: the signer has no provider");
  const block = await provider.getBlock("latest");
  if (!block) throw new Error("Order book upkeep: no latest block");
  const now = BigInt(block.timestamp);

  for (const address of books) {
    try {
      await upkeepBook(address, now, signer, nonceManager, logger, network);
    } catch (err: any) {
      logger(`[${network}] Order book ${address}: upkeep failed: ${err.message}\n${err.stack}`, "error");
    }
  }
}

async function upkeepBook(
  address: string,
  now: bigint,
  signer: ethers.Signer,
  nonceManager: NonceManager,
  logger: Logger,
  network: string,
): Promise<void> {
  const kind = await bookKind(network, address, signer);
  const abi = [...ORDER_BOOK_ABI, ...(kind === "cumulative" ? CUMULATIVE_ORDER_BOOK_ABI : FUNDING_ORDER_BOOK_ABI)];
  const book = new ethers.Contract(address, abi, signer);
  const label = `[${network}] Order book ${address} (${kind})`;

  const [spacing, offset, length, cutoff, paused] = await Promise.all([
    book.seriesSpacing(),
    book.expiryOffset(),
    book.seriesLength(),
    book.cutoff(),
    book.paused(),
  ]);
  const timing: SeriesTiming = {
    spacing: BigInt(spacing),
    offset: BigInt(offset),
    length: BigInt(length),
    cutoff: BigInt(cutoff),
  };
  const read = (expiries: bigint[]) => Promise.all(expiries.map(e => readSeries(book, e)));
  const [ended, openable, lastCheckpoint] = await Promise.all([
    read(endedExpiries(now, timing)),
    read(openableExpiries(now, timing)),
    kind === "cumulative" ? book.latestCheckpoint().then((c: any) => BigInt(c.timestamp)) : Promise.resolve(0n),
  ]);

  const plan = planBook({
    now,
    timing,
    ended,
    openable,
    paused,
    cumulative: kind === "cumulative",
    lastCheckpoint,
    checkpointEverySec: BigInt(Math.round(KEEPER_CONFIG.orderBooks.checkpointEveryHours * 3_600)),
  });
  console.log(
    `${label}: finalize [${plan.finalize.map(utc).join(", ")}], open [${plan.open.map(utc).join(", ")}], ` +
      `checkpoint ${plan.checkpoint ? "due" : "not due"}${paused ? ", paused" : ""}`,
  );

  // Opening first: it is what traders wait on. With writes disabled nothing is sent, so the same plan
  // comes back every run: a would-be open or finalize posts its dry-run card only in the first run after
  // it became due (later runs log to CloudWatch), and a would-be checkpoint never does.
  const send = (fn: string, args: unknown[], what: string, routine: boolean, dueSince?: bigint) =>
    act(
      book,
      fn,
      args,
      `${label}: ${what}`,
      nonceManager,
      logger,
      network,
      routine,
      dueSince === undefined ? "info" : isFirstRunAfter(dueSince, now) ? "dryrun" : "info",
    );
  for (const expiry of plan.open)
    await send("openSeries", [expiry], `open the series ending ${utc(expiry)}`, false, expiry - timing.length);
  for (const expiry of plan.finalize)
    await send("finalize", [expiry], `finalize the series ended ${utc(expiry)}`, false, expiry);
  if (plan.checkpoint) await send("poke", [], "record a band checkpoint", true);

  // In no-op mode nothing opens or finalizes, so the alerts are expected: keep them out of the error channel.
  for (const alert of plan.alerts) logger(`${label}: ${alert}`, writesEnabled() ? "error" : "warn");
}

/** Preflights `fn` and sends it; a preflight revert is logged as not yet due, and nothing is sent. */
async function act(
  book: ethers.Contract,
  fn: string,
  args: unknown[],
  label: string,
  nonceManager: NonceManager,
  logger: Logger,
  network: string,
  routine: boolean,
  dryRunLevel: LogLevel,
): Promise<void> {
  try {
    const result = await book[fn].staticCall(...args);
    // poke() reports an early call by returning false rather than reverting.
    if (fn === "poke" && result === false) {
      console.log(`${label}: not yet (within the checkpoint spacing)`);
      return;
    }
  } catch (err: any) {
    console.log(`${label}: not yet (${revertName(err) ?? err.shortMessage ?? err.message})`);
    return;
  }
  const { tx, skipped } = await sendTransaction(book, fn, args, nonceManager);
  if (skipped) {
    logger(`${label} — WOULD send (contract writes disabled)`, dryRunLevel);
    return;
  }
  await confirmTx(tx, network, label, book, logger, { successLevel: routine ? "info" : "success" });
}

/** Cumulative books have band checkpoints, funding books a `minRate`; an address with neither isn't a book. */
async function bookKind(network: string, address: string, runner: ethers.ContractRunner): Promise<Kind> {
  const key = `${network}:${address}`;
  const cached = kindCache.get(key);
  if (cached) return cached;
  const probe = (abi: string[], fn: string) =>
    new ethers.Contract(address, abi, runner)[fn]().then(
      () => true,
      () => false,
    );
  const [cumulative, funding] = await Promise.all([
    probe(CUMULATIVE_ORDER_BOOK_ABI, "latestCheckpoint"),
    probe(FUNDING_ORDER_BOOK_ABI, "minRate"),
  ]);
  if (cumulative === funding) {
    throw new Error(
      cumulative ? "answers both kinds' views" : "answers neither latestCheckpoint() nor minRate(): not an order book?",
    );
  }
  const kind: Kind = cumulative ? "cumulative" : "funding";
  kindCache.set(key, kind);
  return kind;
}

async function readSeries(book: ethers.Contract, expiry: bigint): Promise<SeriesState> {
  const s = await book.getSeries(expiry);
  return { expiry, openedAt: BigInt(s.openedAt), finalized: s.finalized };
}

function revertName(err: any): string | null {
  return err?.revert?.name ?? null;
}

function utc(t: bigint): string {
  return new Date(Number(t) * 1000).toISOString();
}
