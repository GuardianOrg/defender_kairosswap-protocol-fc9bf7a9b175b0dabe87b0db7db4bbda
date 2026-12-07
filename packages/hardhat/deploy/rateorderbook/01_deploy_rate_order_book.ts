import * as fs from "fs";
import * as path from "path";
import { HardhatRuntimeEnvironment } from "hardhat/types";
import { DeployFunction } from "hardhat-deploy/types";
import { AaveV3Base } from "@bgd-labs/aave-address-book";
import { Contract, JsonRpcProvider, type Provider } from "ethers";
import { bookDeploymentName, realUsdcBooks } from "../../scripts/rateOrderBookCollateral";
import { ORDER_BOOK_COMPOUND_INDEX, SEPOLIA_ORDER_BOOK_INDEX } from "./00_deploy_order_book_index_sources";
import { FUNDING_BOOKS, FUNDING_FEES } from "./02_deploy_funding_rate_order_book";
import { keptOnLive } from "../../scripts/rateOrderBookDeployGuard";
import { rateOrderBookRoles, requireSafeRoles } from "../../scripts/rateOrderBookRoles";

const BASE_CHAIN_ID = 8453;
const SEPOLIA_CHAIN_ID = 11155111;
const LOCAL_CHAIN_ID = 31337;
/** Compound V3 cUSDCv3 on Base. */
const COMET_USDC_BASE = "0xb125E6687d4313864e53df431d5425969c15Eb2F";
/**
 * Collateral on Base: kUSD, the 6-decimal test token the Base swap markets settle in
 * (tasks/prodMarkets.config.ts), so the books trade the live Aave and Compound indexes on funny money.
 * Anyone can mint it (MockERC20.mint, 1M per call). Sepolia's MockERC20 record is the same kind of token.
 */
const TEST_COLLATERAL_RECORD = "MockERC20";

type Hre = HardhatRuntimeEnvironment;

/**
 * The books on a cumulative borrow index, one per raw first-party adapter (never a wrapper). Each is
 * checked against the market it claims to track before deploying, since the constructor pins it.
 */
type BookSpec = {
  /** hardhat-deploy name of the book (the frontend registry looks it up by this). */
  deployment: string;
  /**
   * Deployment record of the index adapter: the Base swap markets' own (Aave), or one deployed for the
   * books by 00_deploy_order_book_index_sources.ts (Compound).
   */
  indexRecord: string;
  /**
   * Record of an adapter on the same market that existed a day ago, to read the seed checkpoint from
   * (seedCheckpoint). Defaults to indexRecord; the Compound book's own source is newer than its history.
   */
  historyRecord?: string;
  check: (hre: Hre, adapter: string) => Promise<void>;
  /** CONFIG values this book sets differently. */
  config?: Partial<Pick<typeof CONFIG, "seriesLength" | "seriesSpacing" | "bandHalfWidth">>;
};

const DAY = 24 * 3600;
const WEEK = 7 * DAY;

const AAVE_USDC_BORROW = {
  indexRecord: "CumulativeIndexBorrowAave_aave_v3_usdc_borrow",
  check: async (hre: Hre, adapter: string) => {
    const c = await hre.ethers.getContractAt(
      ["function aavePool() view returns (address)", "function asset() view returns (address)"],
      adapter,
    );
    const [pool, asset] = await Promise.all([c.aavePool(), c.asset()]);
    if (!sameAddress(pool, AaveV3Base.POOL) || !sameAddress(asset, AaveV3Base.ASSETS.USDC.UNDERLYING))
      throw new Error(`${adapter} does not track Aave Base USDC`);
  },
};

const COMPOUND_USDC_BORROW = {
  indexRecord: ORDER_BOOK_COMPOUND_INDEX,
  historyRecord: "CumulativeIndexBorrowCompound_compound_v3_usdc_borrow",
  check: async (hre: Hre, adapter: string) => {
    const c = await hre.ethers.getContractAt(["function comet() view returns (address)"], adapter);
    if (!sameAddress(await c.comet(), COMET_USDC_BASE)) throw new Error(`${adapter} does not track Compound cUSDCv3`);
  },
};

/**
 * The 7-day books run alongside the daily ones, a series a week. Their bands are the narrowest the 1-year Base
 * backtest kept the weekly average rate inside: Aave never reached ±2%, Compound reached ±2.5% 0.6% of the time.
 */
const BOOKS: BookSpec[] = [
  { deployment: "RateOrderBook", ...AAVE_USDC_BORROW },
  { deployment: "RateOrderBook_compound_usdc_borrow", ...COMPOUND_USDC_BORROW },
  {
    deployment: "RateOrderBook_aave_usdc_borrow_7d",
    ...AAVE_USDC_BORROW,
    config: { seriesLength: WEEK, seriesSpacing: WEEK, bandHalfWidth: 2n * 10n ** 16n },
  },
  {
    deployment: "RateOrderBook_compound_usdc_borrow_7d",
    ...COMPOUND_USDC_BORROW,
    config: { seriesLength: WEEK, seriesSpacing: WEEK, bandHalfWidth: 25n * 10n ** 15n },
  },
];

/**
 * Sepolia's one book, on a mock index (00_deploy_order_book_index_sources.ts) since Sepolia has no lending
 * market worth tracking: a testnet for the contract and the app, on kUSD, on a rate that moves by itself.
 */
const SEPOLIA_BOOKS: BookSpec[] = [
  {
    deployment: "RateOrderBook_mock",
    indexRecord: SEPOLIA_ORDER_BOOK_INDEX,
    check: async (hre, adapter) => {
      const c = await hre.ethers.getContractAt(["function getCumulativeIndex() view returns (uint256, bool)"], adapter);
      const [index, valid] = await c.getCumulativeIndex();
      if (!valid || index === 0n) throw new Error(`${adapter} reports no index`);
    },
  },
];

// Launch values agreed for the order book (tasks/todo.md), shared by every cumulative book. Rates are
// WAD per year.
const CONFIG = {
  seriesLength: DAY, // a series opens 24h before its expiry
  seriesSpacing: DAY, // one series per day
  cutoff: 15 * 60, // trading stops 15 min before expiry
  tickSize: 5n * 10n ** 13n, // 0.5 bp
  maxTick: 6000, // 30%
  minOrderNotional: 10_000n * 10n ** 6n, // 10k USDC
  // 5 bp per year: Aave's σ is about 16 bp, so more would outweigh its tightest quotes; the funding books charge
  // 15 bp (02_deploy_funding_rate_order_book.ts). orderbook-admin brings deployed books to it.
  takerFeeRate: 5n * 10n ** 14n,
  makerRebateRate: 0n,
  bandHalfWidth: 15n * 10n ** 15n, // ±1.5%
  // Notional per series: 100M is about $8k at stake across a one-day series at ±1.5%, just under the
  // collateral cap; a 7-day book reaches that cap first, near 13M (Aave) or 10M (Compound). The owner can
  // change it with setMaxOpenInterest (later series) or raiseSeriesOpenInterest (a live series).
  maxOpenInterest: 100_000_000n * 10n ** 6n,
  // Collateral held across all series, the launch safety limit for real USDC; setMaxTotalCollateral
  // changes it.
  maxTotalCollateral: 10_000n * 10n ** 6n,
};

/** A book's series length as deployed here, for tasks that model its series (orderbook-backtest). */
export const seriesLengthOf = (deployment: string) =>
  [...BOOKS, ...SEPOLIA_BOOKS].find(b => b.deployment === deployment)?.config?.seriesLength ?? CONFIG.seriesLength;

/** A book's fees as deployed here now, a funding book's from 02, for tasks that bring a live book to them. */
export const feesOf = (deployment: string): { takerFeeRate: bigint; makerRebateRate: bigint } =>
  FUNDING_BOOKS.some(b => b.deployment === deployment)
    ? FUNDING_FEES
    : { takerFeeRate: CONFIG.takerFeeRate, makerRebateRate: CONFIG.makerRebateRate };

/**
 * The test books put no real money behind the launch cap (Base runs on kUSD, a fork on funded test
 * wallets), and testers and makers need far more than it.
 */
const TEST_MAX_TOTAL_COLLATERAL = 100_000_000n * 10n ** 6n;

/** How far back the seed checkpoint is read: the band's target age, inside the contract's 12–48h. */
const SEED_AGE = 24 * 3600;

/**
 * Deploys the RateOrderBooks (contracts/rateorderbook) on Base, or on a local Hardhat fork of Base: one
 * per entry in BOOKS. On Sepolia it deploys SEPOLIA_BOOKS instead (kUSD, a self-driving mock index, a seed
 * read from it 24h back); it needs RATE_ORDER_BOOK_OWNER and RATE_ORDER_BOOK_TREASURY, as neither Safe is on Sepolia.
 * ORDER_BOOKS=RateOrderBook_compound_usdc_borrow (comma-separated deployment names)
 * deploys only those. Collateral is kUSD on Base (TEST_COLLATERAL_RECORD) and real USDC on a fork, at a test
 * cap. RATE_ORDER_BOOK_COLLATERAL=usdc deploys the real-USDC books instead: Base USDC, the launch
 * collateral cap (CONFIG), and each name plus `_usdc` (scripts/rateOrderBookCollateral.ts), so the kUSD
 * books stay. On a fork that rehearses the real deploy. Each real-USDC book has its own deposit cap.
 *   Real USDC, every book:  RATE_ORDER_BOOK_COLLATERAL=usdc pnpm run deploy --network base \
 *                           --deploy-scripts deploy/rateorderbook
 *   Real USDC, Aave only:   RATE_ORDER_BOOK_COLLATERAL=usdc ORDER_BOOKS=RateOrderBook \
 *                           pnpm run deploy --network base --deploy-scripts deploy/rateorderbook
 *
 * The Compound book reads an index source deployed for the books (00_deploy_order_book_index_sources.ts,
 * which runs first in this folder); the Aave book reads the Base swap markets' adapter.
 *
 * Expiries fall at 00:00 UTC on the deploy day's weekday (expiryOffsetAt) unless RATE_ORDER_BOOK_EXPIRY_OFFSET sets
 * them (expiryOffsetFor): the 7-day books use 0, Thursday 00:00 UTC, with Pendle's maturities.
 *
 * On Base a book that is already deployed is kept: a re-run after a code or CONFIG change would otherwise
 * deploy an empty book over its record while users' collateral stays in the old one.
 * RATE_ORDER_BOOK_REPLACE=<deployment name>[,...] replaces one on purpose and keeps the old record
 * (scripts/rateOrderBookDeployGuard.ts).
 *
 * Kept in its own folder so no network's default deploy paths include it: run it explicitly.
 *   Base:        pnpm run deploy --network base --deploy-scripts deploy/rateorderbook
 *   Local fork:  pnpm fork  (terminal 1), then
 *                npx hardhat deploy --network localhost --deploy-scripts deploy/rateorderbook
 *
 * The owner defaults to the market owner Safe and the fee treasury to the protocol multisig
 * (scripts/rateOrderBookRoles.ts); RATE_ORDER_BOOK_OWNER (an address, or `deployer`) / RATE_ORDER_BOOK_TREASURY
 * override them.
 *
 * A book needs an index checkpoint 12–48h old to open a series. Each deploy reads one from about 24h
 * back from the production Base RPC, ETH_NODE_URL_BASE (seedCheckpoint), and passes it to the
 * constructor, which checks it against the live index, so the first series can open straight away: run
 * orderbook-keep after deploying.
 * RATE_ORDER_BOOK_NO_SEED=1 deploys without one (e.g. no archive RPC, or a rate past the top tick); the
 * first series then opens at least 12h after orderbook-keep's first poke.
 */
const deployRateOrderBooks: DeployFunction = async function (hre: Hre) {
  const chainId = Number(await hre.getChainId());
  const { ethers } = hre;

  const isSepolia = chainId === SEPOLIA_CHAIN_ID;
  if (chainId !== BASE_CHAIN_ID && !isSepolia) {
    const isBaseFork = chainId === LOCAL_CHAIN_ID && (await ethers.provider.getCode(AaveV3Base.POOL)) !== "0x";
    if (!isBaseFork) {
      console.log(`⏭️  RateOrderBook: Base or a local fork of Base only, skipping chainId ${chainId}`);
      return;
    }
    // Hardhat cannot execute calls at the fork block itself (it has no hardfork history for Base);
    // one local block moves "latest" past it.
    await hre.network.provider.request({ method: "evm_mine", params: [] });
  }

  const known = isSepolia ? SEPOLIA_BOOKS : BOOKS;
  const only = process.env.ORDER_BOOKS?.split(",").map(s => s.trim());
  const books = only ? known.filter(b => only.includes(b.deployment)) : known;
  // The funding books are 02's: named here only so they are not refused as unknown.
  const names = [...known.map(b => b.deployment), ...(isSepolia ? [] : FUNDING_BOOKS.map(b => b.deployment))];
  const unknown = only?.filter(n => !names.includes(n)) ?? [];
  if (unknown.length > 0) {
    throw new Error(`ORDER_BOOKS names an unknown book (${unknown.join(", ")}); known: ${names.join(", ")}`);
  }

  const { deployer } = await hre.getNamedAccounts();
  const realUsdc = realUsdcBooks();
  if (isSepolia && realUsdc) throw new Error("Sepolia books trade kUSD: unset RATE_ORDER_BOOK_COLLATERAL");
  const collateral =
    (chainId === BASE_CHAIN_ID && !realUsdc) || isSepolia
      ? await resolveTestCollateral(hre)
      : AaveV3Base.ASSETS.USDC.UNDERLYING;
  const roles = rateOrderBookRoles(deployer);
  await requireSafeRoles(hre.ethers.provider, roles);
  const { owner, treasury } = roles;
  const shared = realUsdc ? CONFIG : { ...CONFIG, maxTotalCollateral: TEST_MAX_TOTAL_COLLATERAL };
  const now = (await ethers.provider.getBlock("latest"))!.timestamp;
  // A bad RATE_ORDER_BOOK_EXPIRY_OFFSET for any book stops the run before the first deploy, not partway through.
  for (const book of books) expiryOffsetFor(book.deployment, now, { ...shared, ...book.config }.seriesSpacing);

  for (const book of books) {
    if (await keptOnLive(hre, chainId, bookDeploymentName(book.deployment))) continue;
    const settings = { ...shared, ...book.config };
    const config = { ...settings, expiryOffset: expiryOffsetFor(book.deployment, now, settings.seriesSpacing) };
    const indexSource = await resolveIndexSource(hre, chainId, book.indexRecord);
    await book.check(hre, indexSource).catch((error: Error) => {
      throw new Error(`${book.deployment}: ${book.indexRecord} at ${indexSource}: ${error.message}`);
    });

    const seed =
      process.env.RATE_ORDER_BOOK_NO_SEED === "1"
        ? undefined
        : isSepolia
          ? await sepoliaSeedCheckpoint(hre, indexSource)
          : await seedCheckpoint(hre, chainId, book, indexSource);

    const name = bookDeploymentName(book.deployment);
    console.log(`🚀 Deploying ${name}...`);
    console.log("   Index source:", indexSource, `(${book.indexRecord})`);
    console.log("   Collateral:  ", collateral, realUsdc ? "(real USDC)" : "(test)");
    console.log(
      "   Series:      ",
      `every ${config.seriesSpacing / DAY} day(s), band ±${Number(config.bandHalfWidth) / 1e16}%, expiryOffset ` +
        `${config.expiryOffset}, first ending ` +
        new Date(seriesExpiryAt(now, config.seriesSpacing, config.expiryOffset) * 1000).toUTCString(),
    );
    console.log("   Deposit cap: ", `${config.maxTotalCollateral / 10n ** 6n} USDC across all series`);
    console.log("   Owner:       ", owner, roles.ownerIsSafe ? "(market owner Safe)" : "");
    console.log("   Treasury:    ", treasury, roles.treasuryIsMultisig ? "(protocol multisig)" : "");
    console.log(
      "   Seed:        ",
      seed
        ? `index ${seed.index} at ${new Date(seed.timestamp * 1000).toISOString()} (block ${seed.block}), ` +
            `${(Number(seed.rate) / 1e16).toFixed(2)}% a year since`
        : "none (RATE_ORDER_BOOK_NO_SEED=1)",
    );

    await hre.deployments.deploy(name, {
      contract: "RateOrderBook",
      from: deployer,
      args: [
        { indexSource, collateralToken: collateral, owner, treasury, ...config },
        seed?.timestamp ?? 0,
        seed?.index ?? 0n,
      ],
      log: true,
      autoMine: true,
      waitConfirmations: chainId === BASE_CHAIN_ID || isSepolia ? 2 : 1,
    });
  }

  if ((chainId === BASE_CHAIN_ID || isSepolia) && books.length > 0) {
    const env = realUsdc ? "RATE_ORDER_BOOK_COLLATERAL=usdc " : "";
    const book = isSepolia ? " --book mock" : "";
    console.log(
      `   Next: run \`${env}pnpm run deploy orderbook-keep${book} --network ${hre.network.name}\` now (it opens the first series),`,
    );
    console.log(
      isSepolia
        ? "   No keeper: the app opens and finalizes Sepolia series."
        : "   and list the book in the keeper (KEEPER_ORDERBOOKS).",
    );
  }
};

/** The network's kUSD test token, checked for the 6 decimals CONFIG's amounts assume. */
async function resolveTestCollateral(hre: Hre): Promise<string> {
  const { address } = await hre.deployments.get(TEST_COLLATERAL_RECORD);
  const token = await hre.ethers.getContractAt(
    ["function decimals() view returns (uint8)", "function symbol() view returns (string)"],
    address,
  );
  const [decimals, symbol] = await Promise.all([token.decimals(), token.symbol()]);
  if (Number(decimals) !== 6) throw new Error(`${TEST_COLLATERAL_RECORD} (${symbol}) has ${decimals} decimals, not 6`);
  return address;
}

/**
 * The book's index from SEED_AGE ago, for the constructor's seed checkpoint, read at that block from the
 * production Base RPC (ETH_NODE_URL_BASE, which serves archive state), on a fork too: Hardhat cannot
 * execute calls before its fork block. It comes from an adapter that existed then on the same market
 * (historyRecord), checked as the book's own is.
 */
async function seedCheckpoint(hre: Hre, chainId: number, book: BookSpec, indexSource: string) {
  const record = book.historyRecord ?? book.indexRecord;
  const adapter = record === book.indexRecord ? indexSource : await resolveIndexSource(hre, chainId, record);
  if (adapter !== indexSource) {
    await book.check(hre, adapter).catch((error: Error) => {
      throw new Error(`${book.deployment}: seed source ${record} at ${adapter}: ${error.message}`);
    });
  }

  const archiveUrl = process.env.ETH_NODE_URL_BASE;
  if (!archiveUrl) throw new Error("ETH_NODE_URL_BASE (the archive Base RPC) is needed to read the seed checkpoint");
  const archive = new JsonRpcProvider(archiveUrl);
  const abi = ["function getCumulativeIndex() view returns (uint256, bool)"];
  const now = (await hre.ethers.provider.getBlock("latest"))!.timestamp;
  const block = await blockAt(archive, now - SEED_AGE);
  const fail = (why: string) =>
    new Error(
      `${book.deployment}: no seed checkpoint from ${record} at block ${block.number} (${why}). ` +
        "ETH_NODE_URL_BASE must serve archive state; RATE_ORDER_BOOK_NO_SEED=1 deploys without one.",
    );
  const [past, pastValid]: [bigint, boolean] = await new Contract(adapter, abi, archive)
    .getCumulativeIndex({ blockTag: block.number })
    .catch((e: Error) => {
      throw fail(e.message);
    });
  const [live, liveValid]: [bigint, boolean] = await (
    await hre.ethers.getContractAt(abi, adapter)
  ).getCumulativeIndex();
  if (!pastValid || past === 0n) throw fail("invalid read");
  if (!liveValid || live < past) throw fail("the live index is invalid or below it");
  return {
    timestamp: block.timestamp,
    index: past,
    block: block.number,
    rate: ((live - past) * 10n ** 18n * 365n * 86400n) / (past * BigInt(now - block.timestamp)),
  };
}

/**
 * The Sepolia seed checkpoint, SEED_AGE back: MockVolatileIndexSource computes its index at any time, so
 * no archive read is needed and the first band centres on the rate the index actually moved at.
 */
async function sepoliaSeedCheckpoint(hre: Hre, indexSource: string) {
  const abi = [
    "function indexAt(uint256) view returns (uint256)",
    "function getCumulativeIndex() view returns (uint256, bool)",
  ];
  const source = await hre.ethers.getContractAt(abi, indexSource);
  const latest = (await hre.ethers.provider.getBlock("latest"))!;
  const timestamp = latest.timestamp - SEED_AGE;
  const [index, [live]]: [bigint, [bigint, boolean]] = await Promise.all([
    source.indexAt(timestamp),
    source.getCumulativeIndex(),
  ]);
  const rate = ((live - index) * 10n ** 18n * 365n * 86400n) / (index * BigInt(SEED_AGE));
  return { timestamp, index, block: latest.number, rate };
}

/** The latest block at or before `timestamp`, by secant steps on block time. */
async function blockAt(provider: Provider, timestamp: number) {
  let hi = (await provider.getBlock("latest"))!;
  let lo = (await provider.getBlock(Math.max(0, hi.number - 100_000)))!;
  for (let i = 0; i < 8 && hi.number - lo.number > 1; i++) {
    const guess = Math.round(
      lo.number + ((timestamp - lo.timestamp) * (hi.number - lo.number)) / (hi.timestamp - lo.timestamp),
    );
    const b = (await provider.getBlock(Math.min(hi.number - 1, Math.max(lo.number + 1, guess))))!;
    if (b.timestamp <= timestamp) lo = b;
    else hi = b;
    if (lo.timestamp === timestamp) break;
  }
  if (lo.timestamp > timestamp || timestamp - lo.timestamp > 3600)
    throw new Error(`no block found within an hour before ${new Date(timestamp * 1000).toISOString()}`);
  return lo;
}

/**
 * The adapter's address: from this network's deployments (Base, or a source 00 deployed on the fork), else
 * on a fork from its Base record.
 */
async function resolveIndexSource(hre: Hre, chainId: number, record: string): Promise<string> {
  const deployed = await hre.deployments.getOrNull(record);
  if (deployed) return deployed.address;
  if (chainId === BASE_CHAIN_ID) throw new Error(`${record} is not deployed on Base`);
  const file = path.join(__dirname, "..", "..", "deployments", "base", `${record}.json`);
  return JSON.parse(fs.readFileSync(file, "utf8")).address;
}

/**
 * Expiries at 00:00 UTC, a longer-spaced book's on the deploy day's weekday: its first series then ends on
 * the last midnight within one spacing of the deploy, which a series as long as its spacing can open at once.
 */
const expiryOffsetAt = (now: number, spacing: number) => (Math.floor(now / DAY) * DAY) % spacing;

/**
 * The book's expiryOffset: RATE_ORDER_BOOK_EXPIRY_OFFSET (seconds after a spacing boundary counted from the Unix
 * epoch) when set, else expiryOffsetAt. The epoch was a Thursday 00:00 UTC, so on a weekly book 0 expires every
 * Thursday at 00:00 UTC (Pendle's maturities), 86400 every Friday. The first series then ends at the next such
 * time, however soon.
 */
function expiryOffsetFor(deployment: string, now: number, spacing: number): number {
  const raw = process.env.RATE_ORDER_BOOK_EXPIRY_OFFSET?.trim();
  if (!raw) return expiryOffsetAt(now, spacing);
  const offset = Number(raw);
  if (!/^\d+$/.test(raw) || offset >= spacing) {
    throw new Error(
      `${deployment}: RATE_ORDER_BOOK_EXPIRY_OFFSET must be whole seconds below its series spacing (${spacing}), got "${raw}"`,
    );
  }
  return offset;
}

/** The first expiry after `now` on the schedule. */
const seriesExpiryAt = (now: number, spacing: number, offset: number) =>
  offset + (Math.floor((now - offset) / spacing) + 1) * spacing;

const sameAddress = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export default deployRateOrderBooks;

deployRateOrderBooks.tags = ["RateOrderBook"];
