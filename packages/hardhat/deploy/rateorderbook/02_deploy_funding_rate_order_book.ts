import { HardhatRuntimeEnvironment } from "hardhat/types";
import { DeployFunction } from "hardhat-deploy/types";
import { AaveV3Base } from "@bgd-labs/aave-address-book";
import * as fs from "fs";
import * as path from "path";
import { bookDeploymentName, realUsdcBooks } from "../../scripts/rateOrderBookCollateral";
import { keptOnLive } from "../../scripts/rateOrderBookDeployGuard";
import { rateOrderBookRoles, requireSafeRoles } from "../../scripts/rateOrderBookRoles";

const BASE_CHAIN_ID = 8453;
const LOCAL_CHAIN_ID = 31337;
const HOUR = 3600;

/**
 * The funding books, one per Hyperliquid perp: each one's deployment name (plus `_usdc` for real USDC), which
 * ORDER_BOOKS selects it by, the CRE workflow's feed of that coin's funding on Base (deploy-cre-funding-feed), the
 * mock feed a local fork uses instead, and its --book name in tasks/rateOrderBook.ts.
 */
export const FUNDING_BOOKS = [
  {
    coin: "BTC",
    deployment: "FundingRateOrderBook_hl_btc",
    feed: "CreFundingFeed_hl_btc",
    mock: "MockFundingIndexSource_hl_btc",
    book: "funding",
  },
  {
    coin: "ETH",
    deployment: "FundingRateOrderBook_hl_eth",
    feed: "CreFundingFeed_hl_eth",
    mock: "MockFundingIndexSource_hl_eth",
    book: "ethfunding",
  },
] as const;
type FundingBook = (typeof FUNDING_BOOKS)[number];

/** 0.00125% an hour, Hyperliquid's baseline funding: 10.95% a year. */
const MOCK_HOURLY = 125n * 10n ** 11n;
/** Hours of funding history the mock starts with: the band centre needs the last 24. */
const MOCK_HISTORY_HOURS = 48;

// Launch values, sized on Hyperliquid BTC funding from Oct 2024 to Oct 2026. Ticks run −30%..70% (the
// widest span the contract allows), which held the whole band in 99.2% of hours; at ±10% a day's
// settlement was clamped into the band 12% of the time (29% at ±5%). ETH funding over Nov 2024 to Nov 2026
// came out close enough to share them: 98.3% of hours and 14%. Rates are WAD per year.
const CONFIG = {
  seriesLength: 24 * HOUR,
  seriesSpacing: 24 * HOUR,
  expiryOffset: 0, // expiries at 00:00 UTC
  cutoff: 15 * 60,
  tickSize: 5n * 10n ** 13n, // 0.5 bp
  maxTick: 20_000, // 100% above minRate
  minOrderNotional: 10_000n * 10n ** 6n,
  // 15 bp per year, a small share of a funding quote's spread: funding's σ is about 30 times a lending rate's, so
  // these books carry a higher fee than the lending books (5 bp). orderbook-admin brings deployed books to it.
  takerFeeRate: 15n * 10n ** 14n,
  makerRebateRate: 0n,
  bandHalfWidth: 10n ** 17n, // ±10%
  maxOpenInterest: 100_000_000n * 10n ** 6n,
  // Collateral held across all series, the launch safety limit for real USDC; setMaxTotalCollateral
  // changes it.
  maxTotalCollateral: 10_000n * 10n ** 6n,
};
const MIN_RATE = -3n * 10n ** 17n; // tick 0 = −30%

/** The funding books' fees, for tasks that bring a live book to them (01's feesOf). */
export const FUNDING_FEES = { takerFeeRate: CONFIG.takerFeeRate, makerRebateRate: CONFIG.makerRebateRate };

/** The mock book's testers and makers need far more than the launch cap, and no real money is behind it. */
const TEST_MAX_TOTAL_COLLATERAL = 100_000_000n * 10n ** 6n;

const FEED_ABI = [
  "function latestFundingHour() view returns (uint256)",
  "function cumulativeFundingAt(uint256) view returns (int256, bool)",
  "function expectedWorkflowId() view returns (bytes32)",
];

type Hre = HardhatRuntimeEnvironment;

/**
 * Deploys a FundingRateOrderBook on each coin's Hyperliquid funding (FUNDING_BOOKS).
 *
 * On Base each trades real USDC on its CRE funding feed (e.g. CreFundingFeed_hl_eth), at the launch
 * collateral cap, as e.g. FundingRateOrderBook_hl_eth_usdc:
 *   RATE_ORDER_BOOK_COLLATERAL=usdc ORDER_BOOKS=FundingRateOrderBook_hl_eth \
 *     pnpm run deploy --network base --deploy-scripts deploy/rateorderbook
 * A book already deployed there is kept (scripts/rateOrderBookDeployGuard.ts).
 *
 * On a local fork of Base, RATE_ORDER_BOOK_COLLATERAL=usdc rehearses that deploy on the live feeds (the
 * fork must start after the feeds' deploys). Without it, each book reads a MockFundingIndexSource that
 * reports every hour by itself, so `orderbook-warp` needs no keeper;
 * `npx hardhat orderbook-funding-rate --rate 20 --network localhost` changes its rate.
 *   pnpm fork  (terminal 1), then
 *   npx hardhat deploy --network localhost --deploy-scripts deploy/rateorderbook
 *
 * The owner defaults to the market owner Safe and the fee treasury to the protocol multisig
 * (scripts/rateOrderBookRoles.ts); RATE_ORDER_BOOK_OWNER (an address, or `deployer`) / RATE_ORDER_BOOK_TREASURY
 * override them.
 */
const deployFundingRateOrderBook: DeployFunction = async function (hre: Hre) {
  const chainId = Number(await hre.getChainId());
  const { ethers } = hre;
  const isBase = chainId === BASE_CHAIN_ID;
  const isBaseFork = chainId === LOCAL_CHAIN_ID && (await ethers.provider.getCode(AaveV3Base.POOL)) !== "0x";
  if (!isBase && !isBaseFork) {
    console.log(`⏭️  FundingRateOrderBook: Base or a local fork of Base only, skipping chainId ${chainId}`);
    return;
  }
  // Hardhat cannot execute calls at the fork block itself; one local block moves "latest" past it.
  if (isBaseFork) await hre.network.provider.request({ method: "evm_mine", params: [] });
  const only = process.env.ORDER_BOOKS?.split(",").map(s => s.trim());
  const books = FUNDING_BOOKS.filter(b => !only || only.includes(b.deployment));
  if (books.length === 0) return;

  const realUsdc = realUsdcBooks();
  if (isBase && !realUsdc)
    throw new Error("On Base the funding books trade real USDC: set RATE_ORDER_BOOK_COLLATERAL=usdc");
  const { deployer } = await hre.getNamedAccounts();
  const roles = rateOrderBookRoles(deployer);
  await requireSafeRoles(ethers.provider, roles);
  for (const book of books) await deployFundingBook(hre, book, { isBase, chainId, realUsdc, deployer, roles });
};

async function deployFundingBook(
  hre: Hre,
  book: FundingBook,
  ctx: {
    isBase: boolean;
    chainId: number;
    realUsdc: boolean;
    deployer: string;
    roles: ReturnType<typeof rateOrderBookRoles>;
  },
) {
  const { isBase, realUsdc, deployer, roles } = ctx;
  const name = bookDeploymentName(book.deployment);
  if (await keptOnLive(hre, ctx.chainId, name)) return;

  const { owner, treasury } = roles;
  const source = realUsdc ? await liveFeed(hre, book.feed, isBase) : await mockFeed(hre, book.mock, deployer);
  const config = realUsdc ? CONFIG : { ...CONFIG, maxTotalCollateral: TEST_MAX_TOTAL_COLLATERAL };

  console.log(`🚀 Deploying ${name} (Hyperliquid ${book.coin} funding)...`);
  console.log("   Index source:", source.address, `(${source.label})`);
  console.log("   Collateral:  ", AaveV3Base.ASSETS.USDC.UNDERLYING, realUsdc ? "(real USDC)" : "(fork USDC)");
  console.log("   Deposit cap: ", `${config.maxTotalCollateral / 10n ** 6n} USDC across all series`);
  console.log(
    "   Ticks:       ",
    `${Number(MIN_RATE) / 1e16}% to ${Number(MIN_RATE + BigInt(CONFIG.maxTick) * CONFIG.tickSize) / 1e16}%`,
  );
  console.log("   Band:        ", `±${Number(CONFIG.bandHalfWidth) / 1e16}%`);
  console.log(
    "   Taker fee:   ",
    `${Number(CONFIG.takerFeeRate) / 1e14} bp per year, maker rebate ${CONFIG.makerRebateRate}`,
  );
  console.log("   Owner:       ", owner, roles.ownerIsSafe ? "(market owner Safe)" : "");
  console.log("   Treasury:    ", treasury, roles.treasuryIsMultisig ? "(protocol multisig)" : "");

  await hre.deployments.deploy(name, {
    contract: "FundingRateOrderBook",
    from: deployer,
    args: [
      {
        indexSource: source.address,
        collateralToken: AaveV3Base.ASSETS.USDC.UNDERLYING,
        owner,
        treasury,
        ...config,
      },
      MIN_RATE,
    ],
    log: true,
    autoMine: true,
    waitConfirmations: isBase ? 2 : 1,
  });

  if (isBase) {
    console.log("   Next: list the book in the keeper (KEEPER_ORDERBOOKS), which opens and finalizes its series,");
    console.log(
      `   or open the next one now: RATE_ORDER_BOOK_COLLATERAL=usdc pnpm run deploy orderbook-keep --book ${book.book} --network base`,
    );
  }
}

/**
 * The CRE feed `record`: Base's record, or on a fork the same contract from that record. Refuses one that is
 * not pinned to a workflow or has no reported hours, and warns while it lacks the 24 hours a series opens on.
 */
async function liveFeed(hre: Hre, record: string, isBase: boolean): Promise<{ address: string; label: string }> {
  const deployed = isBase ? await hre.deployments.getOrNull(record) : undefined;
  const address = deployed
    ? deployed.address
    : JSON.parse(fs.readFileSync(path.join(__dirname, "..", "..", "deployments", "base", `${record}.json`), "utf8"))
        .address;
  if ((await hre.ethers.provider.getCode(address)) === "0x")
    throw new Error(`${record} has no code at ${address}: on a fork, start it after the feed's deploy`);
  const feed = await hre.ethers.getContractAt(FEED_ABI, address);
  const [latest, workflowId]: [bigint, string] = await Promise.all([
    feed.latestFundingHour(),
    feed.expectedWorkflowId(),
  ]);
  if (BigInt(workflowId) === 0n) throw new Error(`${record} at ${address} is not pinned to a workflow`);
  if (latest === 0n) throw new Error(`${record} at ${address} has reported no hours`);
  const [, banded]: [bigint, boolean] = await feed.cumulativeFundingAt(latest - 24n);
  if (!banded) console.log(`⚠️  ${record}: under 24 hours reported, so no series can open yet (NoBandHistory)`);
  return { address, label: `${record}, latest hour ${new Date(Number(latest) * HOUR * 1000).toISOString()}` };
}

/** A MockFundingIndexSource with two days of history at the baseline rate, kept across re-runs. */
async function mockFeed(hre: Hre, record: string, deployer: string): Promise<{ address: string; label: string }> {
  const now = (await hre.ethers.provider.getBlock("latest"))!.timestamp;
  const source = await hre.deployments.deploy(record, {
    contract: "MockFundingIndexSource",
    from: deployer,
    args: [Math.floor(now / HOUR) - MOCK_HISTORY_HOURS, MOCK_HOURLY],
    // Its args move with the clock: a re-run would otherwise replace the feed under a live book.
    skipIfAlreadyDeployed: true,
    log: true,
    autoMine: true,
  });
  return { address: source.address, label: "mock, 10.95% a year" };
}

export default deployFundingRateOrderBook;

deployFundingRateOrderBook.tags = ["FundingRateOrderBook"];
