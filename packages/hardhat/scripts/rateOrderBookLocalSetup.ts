import { deployments, ethers, network } from "hardhat";
import { AaveV3Base } from "@bgd-labs/aave-address-book";
import { bookDeploymentName } from "./rateOrderBookCollateral";

/**
 * Local-fork setup for the rate order books: opens each book's next series, seeds a ladder of
 * resting orders on both sides of its band centre, and funds a test wallet (USDC + ETH + collateral
 * already deposited) so it can trade against the ladder straight away.
 *
 *   pnpm fork                                                                      (terminal 1)
 *   npx hardhat deploy --network localhost --deploy-scripts deploy/rateorderbook
 *   npx hardhat run scripts/rateOrderBookLocalSetup.ts --network localhost
 *
 * Sets up every deployed book; ORDER_BOOK=aave, compound, aave7d, compound7d or funding sets up only that one.
 * TEST_WALLET=0x... funds that address instead of hardhat account #0 (e.g. your MetaMask address).
 * NO_LADDER=1 opens the series and funds the wallet but places no orders, leaving the book empty for
 * `orderbook-make` to quote.
 * Re-running tops everything up and adds another ladder to the current series.
 */
const DAY = 24 * 3600;
const USDC_UNIT = 10n ** 6n;
const WALLET_USDC = 100_000n * USDC_UNIT;
const WALLET_DEPOSIT = 10_000n * USDC_UNIT;
const MAKER_USDC = 50_000n * USDC_UNIT;
const ETH_BALANCE = "0x56BC75E2D63100000"; // 100 ETH

// Ladder: LEVELS orders per side, the first STEP ticks from the centre, then every STEP ticks further out.
// Depth grows linearly away from the centre: level i rests i × LEVEL_NOTIONAL (2M, 4M, ... 20M).
const LEVELS = 10;
const STEP = 2n; // 2 ticks = 1 bp
const LEVEL_NOTIONAL = 2_000_000n * USDC_UNIT;
const levelNotional = (level: bigint) => level * LEVEL_NOTIONAL;

const PAY_FIXED = 0;
const RECEIVE_FIXED = 1;

/** Each book: its deployment, contract, and the app's market id for it (utils/orderBooks.ts). */
const BOOKS = {
  aave: { deployment: "RateOrderBook", contract: "RateOrderBook", market: "aave-usdc-borrow", funding: false },
  compound: {
    deployment: "RateOrderBook_compound_usdc_borrow",
    contract: "RateOrderBook",
    market: "compound-usdc-borrow",
    funding: false,
  },
  aave7d: {
    deployment: "RateOrderBook_aave_usdc_borrow_7d",
    contract: "RateOrderBook",
    market: "aave-usdc-borrow-7d",
    funding: false,
  },
  compound7d: {
    deployment: "RateOrderBook_compound_usdc_borrow_7d",
    contract: "RateOrderBook",
    market: "compound-usdc-borrow-7d",
    funding: false,
  },
  funding: {
    deployment: "FundingRateOrderBook_hl_btc",
    contract: "FundingRateOrderBook",
    market: "hl-btc-funding",
    funding: true,
  },
} as const;
type BookName = keyof typeof BOOKS;
type Book = { name: BookName; funding: boolean; address: string; contract: any; spacing: number; offset: number };

const ERC20_ABI = [
  "function approve(address spender, uint256 amount) returns (bool)",
  "function transfer(address to, uint256 amount) returns (bool)",
  "function balanceOf(address account) view returns (uint256)",
];

async function main() {
  if (network.name !== "localhost")
    throw new Error("Local fork only: run with --network localhost against `pnpm fork`");

  // The `localhost` network signs with its configured keys; everything that acts as another account
  // (node accounts, impersonation) goes to the node directly.
  const node = new ethers.JsonRpcProvider((network.config as { url: string }).url);
  const accounts: string[] = await node.send("eth_accounts", []);
  const wallet = ethers.getAddress(process.env.TEST_WALLET || accounts[0]);
  const walletIsNodeAccount = accounts.some(a => a.toLowerCase() === wallet.toLowerCase());
  const usdc = await ethers.getContractAt(ERC20_ABI, AaveV3Base.ASSETS.USDC.UNDERLYING);

  const ladder = process.env.NO_LADDER !== "1";
  const books = await loadBooks(process.env.ORDER_BOOK?.toLowerCase());
  const expiries = await prepareClock(books);
  for (const book of books) {
    const expiry = expiries.get(book.name)!;
    await seedBook(node, usdc, book, expiry, wallet, accounts, ladder);
    await printSummary(book, usdc, expiry, wallet, walletIsNodeAccount, ladder);
  }
}

/** The book ORDER_BOOK names, or every deployed one. */
async function loadBooks(only: string | undefined): Promise<Book[]> {
  if (only && !(only in BOOKS)) throw new Error(`ORDER_BOOK must be one of ${Object.keys(BOOKS).join(", ")}`);
  const names = (only ? [only] : Object.keys(BOOKS)) as BookName[];
  const books: Book[] = [];
  for (const name of names) {
    const deployment = await deployments.getOrNull(bookDeploymentName(BOOKS[name].deployment));
    if (!deployment) {
      if (only)
        throw new Error(
          `${bookDeploymentName(BOOKS[name].deployment)} is not deployed: run deploy/rateorderbook first`,
        );
      continue;
    }
    const contract = await ethers.getContractAt(BOOKS[name].contract, deployment.address);
    const [spacing, offset] = (await Promise.all([contract.seriesSpacing(), contract.expiryOffset()])).map(Number);
    books.push({ name, funding: BOOKS[name].funding, address: deployment.address, contract, spacing, offset });
  }
  if (books.length === 0) throw new Error("No order books deployed: run deploy/rateorderbook first");
  return books;
}

/**
 * Moves the clock so every book can open its next series, and returns each book's expiry by name. Past a
 * series' trading cutoff it steps over that expiry. A cumulative book needs an index checkpoint 12–48h old
 * to open one: if any lacks it, every cumulative book records one and the clock moves a day, once for them
 * all, so setting up one book never leaves another's checkpoint stale.
 */
async function prepareClock(books: Book[]): Promise<Map<BookName, number>> {
  const cutoff = Math.max(...(await Promise.all(books.map(async b => Number(await b.contract.cutoff())))));
  const expiryAt = (b: Book, now: number) => b.offset + (Math.floor((now - b.offset) / b.spacing) + 1) * b.spacing;
  const next = async () => {
    for (;;) {
      const now = await latest();
      const closing = books.map(b => expiryAt(b, now)).filter(e => e - now <= cutoff + 60);
      if (closing.length === 0) return new Map(books.map(b => [b.name, expiryAt(b, now)]));
      await advance(Math.max(...closing) - now + 60);
    }
  };
  const expiries = await next();
  const cannotOpen = async (b: Book) => {
    const expiry = expiries.get(b.name)!;
    return (
      (await b.contract.getSeries(expiry)).openedAt === 0n &&
      (await b.contract.openSeries.staticCall(expiry).then(
        () => false,
        () => true,
      ))
    );
  };
  const cumulative = books.filter(b => !b.funding);
  const waiting = [];
  for (const b of cumulative) if (await cannotOpen(b)) waiting.push(b.name);
  if (waiting.length === 0) return expiries;

  console.log(`Recording index checkpoints (${waiting.join(", ")} needs one) and moving the clock a day...`);
  for (const b of cumulative) await (await b.contract.poke()).wait();
  await advance(DAY);
  return next();
}

/**
 * Opens the book's series, funds the wallet and deposits for it, and with `ladder` funds both makers
 * and places their ladder.
 */
async function seedBook(
  node: any,
  usdc: any,
  book: Book,
  expiry: number,
  wallet: string,
  accounts: string[],
  ladder: boolean,
) {
  const [askMaker, bidMaker] = [accounts[1], accounts[2]];
  const asSigner = (address: string) => new ethers.JsonRpcSigner(node, address);
  const c = book.contract;
  if ((await c.getSeries(expiry)).openedAt === 0n) await (await c.openSeries(expiry)).wait();
  const centreTick = await centreTickOf(book, expiry);
  const makers = ladder
    ? ([
        [askMaker, MAKER_USDC],
        [bidMaker, MAKER_USDC],
      ] as const)
    : [];

  // aUSDC holds the reserve's idle USDC, so it is the source.
  await impersonate(node, wallet);
  await withImpersonated(node, AaveV3Base.ASSETS.USDC.A_TOKEN, async aToken => {
    for (const [to, amount] of [[wallet, WALLET_USDC] as const, ...makers]) {
      await (await usdc.connect(aToken).transfer(to, amount)).wait();
    }
  });

  // Makers deposit all of theirs, the wallet enough to trade on.
  for (const [account, amount] of [...makers, [wallet, WALLET_DEPOSIT] as const]) {
    const signer = asSigner(account);
    await (await usdc.connect(signer).approve(book.address, amount)).wait();
    await (await c.connect(signer).deposit(expiry, amount)).wait();
  }
  if (!ladder) return;

  // Asks (receive fixed) above the centre, bids (pay fixed) below it.
  for (let i = 1n; i <= BigInt(LEVELS); i++) {
    await (
      await c.connect(asSigner(askMaker)).place(expiry, RECEIVE_FIXED, centreTick + i * STEP, levelNotional(i), true, 0)
    ).wait();
    await (
      await c.connect(asSigner(bidMaker)).place(expiry, PAY_FIXED, centreTick - i * STEP, levelNotional(i), true, 0)
    ).wait();
  }
}

/** The tick nearest the series' band centre. Funding ticks start at minRate, so rates may be negative. */
async function centreTickOf(book: Book, expiry: number): Promise<bigint> {
  const series = await book.contract.getSeries(expiry);
  return (series.bandCentre - (await minRateOf(book))) / (await book.contract.tickSize());
}

const minRateOf = async (book: Book): Promise<bigint> => (book.funding ? await book.contract.minRate() : 0n);

async function printSummary(
  book: Book,
  usdc: any,
  expiry: number,
  wallet: string,
  walletIsNodeAccount: boolean,
  ladder: boolean,
) {
  const { name, contract } = book;
  const tickSize: bigint = await contract.tickSize();
  const minRate = await minRateOf(book);
  const centreTick = await centreTickOf(book, expiry);
  const pct = (ticks: bigint) => `${(Number(minRate + ticks * tickSize) / 1e16).toFixed(3)}%`;
  const series = await contract.getSeries(expiry);
  const halfWidth: bigint = await contract.bandHalfWidth();
  const toPct = (wad: bigint) => `${(Number(wad) / 1e16).toFixed(3)}%`;
  const [, free] = await contract.requiredCollateral(expiry, wallet);

  console.log(`\n${bookDeploymentName(BOOKS[name].deployment)} local fork ready`);
  console.log(`  book         ${book.address}`);
  console.log(`  series       expires ${new Date(expiry * 1000).toISOString()} (${expiry})`);
  console.log(
    `  band         centre ${toPct(series.bandCentre)}, range ${toPct(series.bandCentre - halfWidth)} – ${toPct(series.bandCentre + halfWidth)}`,
  );
  const usd = (n: bigint) => `${Number(n / USDC_UNIT).toLocaleString("en-US")}`;
  if (ladder) {
    const depth = levelNotional((BigInt(LEVELS) * (BigInt(LEVELS) + 1n)) / 2n);
    console.log(
      `  ladder       ${LEVELS} levels a side, ${usd(levelNotional(1n))} to ${usd(levelNotional(BigInt(LEVELS)))} USDC notional (${usd(depth)} a side)`,
    );
    console.log(`               best ask (you pay fixed)     ${pct(centreTick + STEP)}  tick ${centreTick + STEP}`);
    console.log(`               best bid (you receive fixed) ${pct(centreTick - STEP)}  tick ${centreTick - STEP}`);
  } else {
    console.log("  ladder       none: the book is empty until orderbook-make quotes it");
  }
  console.log(`  your wallet  ${wallet}`);
  console.log(
    `               ${ethers.formatUnits(await usdc.balanceOf(wallet), 6)} USDC in wallet, ${ethers.formatUnits(free, 6)} USDC free collateral in the series`,
  );

  const net = name === "aave" ? "--network localhost" : `--book ${name} --network localhost`;
  const asWallet = walletIsNodeAccount ? "" : ` --account ${wallet}`;
  if (!ladder) console.log(`\nStart the market maker:\n  npx hardhat orderbook-make ${net}`);
  const payLimit = Number((minRate + (centreTick + 3n * STEP) * tickSize) / 10n ** 12n) / 1e4;
  const receiveLimit = Number((minRate + (centreTick - 3n * STEP) * tickSize) / 10n ** 12n) / 1e4;
  console.log("\nIn the app (`pnpm start`, wallet on the Hardhat network at localhost:8545):");
  console.log(`  http://localhost:3000/orderbook?market=${BOOKS[name].market}&book=${book.address}`);
  console.log("\nOr from the command line:");
  console.log(`  npx hardhat orderbook-status ${net}${asWallet}`);
  console.log(`  npx hardhat orderbook-take --side pay --rate ${payLimit} --notional 5000000 ${net}${asWallet}`);
  console.log(
    `  npx hardhat orderbook-take --side receive --rate ${receiveLimit} --notional 5000000 ${net}${asWallet}`,
  );
  console.log("  npx hardhat orderbook-warp --hours 12 --network localhost");
  if (BOOKS[name].funding) console.log("  npx hardhat orderbook-funding-rate --rate 20 --network localhost");
  console.log(`  npx hardhat orderbook-settle ${net}`);
  console.log(`  npx hardhat orderbook-claim ${net}${asWallet}`);
}

async function impersonate(node: any, address: string) {
  await node.send("hardhat_impersonateAccount", [address]);
  await node.send("hardhat_setBalance", [address, ETH_BALANCE]);
}

async function withImpersonated(node: any, address: string, fn: (signer: any) => Promise<void>) {
  await impersonate(node, address);
  await fn(new ethers.JsonRpcSigner(node, address));
  await node.send("hardhat_stopImpersonatingAccount", [address]);
}

async function latest(): Promise<number> {
  return (await ethers.provider.getBlock("latest"))!.timestamp;
}

async function advance(seconds: number) {
  await network.provider.request({ method: "evm_increaseTime", params: [seconds] });
  await network.provider.request({ method: "evm_mine", params: [] });
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
