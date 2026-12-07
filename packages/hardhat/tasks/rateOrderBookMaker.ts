import { AaveV3Base } from "@bgd-labs/aave-address-book";
import path from "path";
import { task, types } from "hardhat/config";
import { HardhatRuntimeEnvironment } from "hardhat/types";
import { BOOKS as MAKER_BOOKS, type BookDeployment, type BookName } from "../../orderbook-maker/src/books";
import { type Opts, runMaker, runReport } from "../../orderbook-maker/src/maker";
import { bookDeploymentName } from "../scripts/rateOrderBookCollateral";
import { BOOKS, bookName } from "./rateOrderBook";

/**
 * The market maker (packages/orderbook-maker) for testing: on a `pnpm fork` node, or on the kUSD books on
 * Base. Production runs the service itself on Fargate, never this task.
 *
 * On localhost the maker and taker are impersonated addresses of their own (the maker's can be set with
 * --account), funded from Aave's USDC, and it also fills your wallet's resting orders within --fill-within of
 * the forecast, so the app can be tried against it (--fill-from: whose). Elsewhere the maker is the first
 * configured signer and the taker the second (no taker without one), minting the book's test token (kUSD)
 * when they run short; it refuses Hardhat's public fallback key and a key that owns a book. A dry run reads
 * as --account and sends nothing.
 *
 *   npx hardhat orderbook-make --network localhost             (every deployed book; Ctrl-C to stop)
 *   npx hardhat orderbook-make --book compound --dry-run --once --network localhost   (the plan, no writes)
 *   npx hardhat orderbook-make --strategy my-strategy.json --network localhost
 *   npx hardhat orderbook-make --sheet "https://docs.google.com/spreadsheets/d/<id>/edit#gid=0" --network localhost
 *
 * Each fill is logged to cache/orderbook-make/<book>-fills.jsonl; orderbook-make-report reads it.
 */
const ETH_BALANCE = "0x56BC75E2D63100000"; // 100 ETH

task("orderbook-make", "Run the market maker on the order books (testing)")
  .addOptionalParam("book", "aave, compound, aave7d, compound7d, funding or ethfunding (default: every deployed book)")
  .addOptionalParam("account", "Account to trade as on localhost, or to read as in a dry run")
  .addOptionalParam("strategy", "JSON file of strategy overrides (packages/orderbook-maker/src/strategy.ts)")
  .addOptionalParam("sheet", "Google Sheet of live strategy overrides and a halt switch (src/sheet.ts there)")
  .addOptionalParam("interval", "Seconds between passes", 10, types.int)
  .addOptionalParam("fillWithin", "Fill resting orders up to this far through the forecast, in bp", 25, types.float)
  .addOptionalParam("maxTake", "Largest notional to take in one go, in USDC", "25000000")
  .addOptionalParam(
    "fillFrom",
    "Whose orders to fill: comma-separated addresses, any, or none (default: TEST_WALLET or node account #0 on localhost, else none)",
  )
  .addOptionalParam("takeEvery", "Average seconds between the taker's random takes per book (0: off)", 20, types.int)
  .addOptionalParam("takeMin", "Smallest random take, in USDC", "250000")
  .addOptionalParam("takeMax", "Largest random take, in USDC", "2000000")
  .addOptionalParam("takerMaxPosition", "Taker position past which it only trades towards flat, in USDC", "20000000")
  .addFlag("once", "Run one pass and exit")
  .addFlag("dryRun", "Print what each pass would do, and send nothing")
  .setAction(async (args, hre) => {
    const { ethers, network } = hre;
    const local = network.name === "localhost";
    const node = local ? new ethers.JsonRpcProvider((network.config as { url: string }).url) : undefined;
    const held: string[] = node ? await node.send("eth_accounts", []) : [];

    let signer;
    let takerSigner;
    if (args.dryRun) {
      // Reads only: the books are connected to the provider.
    } else if (node) {
      // The node holds only the setup script's accounts, so the bot impersonates addresses of its own.
      const impersonate = async (account: string) => {
        if (!held.some(a => a.toLowerCase() === account.toLowerCase())) {
          await node.send("hardhat_impersonateAccount", [account]);
          await node.send("hardhat_setBalance", [account, ETH_BALANCE]);
        }
        return new ethers.JsonRpcSigner(node, account);
      };
      signer = await impersonate(ethers.getAddress(args.account || ethers.dataSlice(ethers.id("orderbook-make"), 12)));
      takerSigner = await impersonate(ethers.getAddress(ethers.dataSlice(ethers.id("orderbook-make:taker"), 12)));
    } else {
      if (!process.env.__RUNTIME_DEPLOYER_PRIVATE_KEY && network.name !== "hardhat")
        throw new Error(
          "No key to trade with: run it through `pnpm run deploy orderbook-make` (the config's fallback is public)",
        );
      [signer, takerSigner] = await ethers.getSigners();
    }
    const account = signer
      ? await signer.getAddress()
      : args.account || (local ? ethers.dataSlice(ethers.id("orderbook-make"), 12) : ethers.ZeroAddress);

    // A testing aid: its takes sit outside the strategy's budget and limits, so off by default off a fork.
    const fillArg = String(args.fillFrom ?? (local ? process.env.TEST_WALLET || held[0] : "none")).toLowerCase();
    const opts: Opts = {
      fillWithinBp: args.fillWithin,
      maxTake: ethers.parseUnits(args.maxTake, 6),
      fillFrom:
        fillArg === "any"
          ? "any"
          : fillArg === "none"
            ? new Set<string>()
            : new Set(fillArg.split(",").map(a => ethers.getAddress(a.trim()).toLowerCase())),
      takeEvery: args.takeEvery,
      takeMin: ethers.parseUnits(args.takeMin, 6),
      takeMax: ethers.parseUnits(args.takeMax, 6),
      takerMaxPosition: ethers.parseUnits(args.takerMaxPosition, 6),
      dryRun: args.dryRun,
    };

    await runMaker({
      provider: ethers.provider,
      books: await deployedBooks(hre, args.book),
      account,
      signer,
      taker: takerSigner,
      opts,
      interval: args.interval,
      once: args.once,
      strategyFile: args.strategy,
      sheetUrl: args.sheet,
      fillsDir: path.join(hre.config.paths.cache, "orderbook-make"),
      allowOwner: local,
      hooks: node && {
        // An idle fork mines no blocks, so its latest block falls behind the clock the contracts check
        // (goodTill, the re-quote timer). Mining one keeps the two together.
        beforePass: async () => {
          await node.send("evm_mine", []);
        },
        // From Aave's USDC: aUSDC holds the reserve's idle USDC.
        fund: async (actor, token, amount) => {
          const aToken = AaveV3Base.ASSETS.USDC.A_TOKEN;
          await node.send("hardhat_impersonateAccount", [aToken]);
          await node.send("hardhat_setBalance", [aToken, ETH_BALANCE]);
          const from = new ethers.JsonRpcSigner(node, aToken);
          await (await (token.connect(from) as any).transfer(actor.address, amount)).wait();
          await node.send("hardhat_stopImpersonatingAccount", [aToken]);
        },
      },
    });
  });

task("orderbook-make-report", "The market maker's exposure, orders and P&L on each book (reads only)")
  .addOptionalParam("book", "aave, compound, aave7d, compound7d, funding or ethfunding (default: every deployed book)")
  .addOptionalParam("account", "The bot's address (default: the bot's own on localhost, else the first signer)")
  .addOptionalParam("strategy", "The bot's --strategy file, so the forecast matches its own")
  .addOptionalParam("days", "How far back to read past series, in days", 7, types.int)
  .addOptionalParam("interval", "Seconds between reports with --watch", 60, types.int)
  .addFlag("watch", "Print the report again every --interval seconds")
  .setAction(async (args, hre) => {
    const { ethers, network } = hre;
    const account =
      args.account ??
      (network.name === "localhost"
        ? ethers.dataSlice(ethers.id("orderbook-make"), 12)
        : await (await ethers.getSigners())[0].getAddress());
    await runReport({
      provider: ethers.provider,
      books: await deployedBooks(hre, args.book),
      account: ethers.getAddress(account),
      strategyFile: args.strategy,
      days: args.days,
      watch: args.watch,
      interval: args.interval,
      fillsDir: path.join(hre.config.paths.cache, "orderbook-make"),
    });
  });

/** The books deployed on this network (RATE_ORDER_BOOK_COLLATERAL picks kUSD or real USDC), or just `--book`. */
async function deployedBooks(hre: HardhatRuntimeEnvironment, book?: string): Promise<BookDeployment[]> {
  // Only the books the maker quotes (not Sepolia's mock book).
  const names = (book ? [bookName(book)] : Object.keys(BOOKS)).filter(n => n in MAKER_BOOKS) as BookName[];
  const books: BookDeployment[] = [];
  for (const name of names) {
    const deployment = await hre.deployments.getOrNull(bookDeploymentName(BOOKS[name].deployment));
    if (!deployment) {
      if (book) throw new Error(`${bookDeploymentName(BOOKS[name].deployment)} is not deployed on ${hre.network.name}`);
      continue;
    }
    books.push({
      name,
      address: deployment.address,
      abi: deployment.abi,
      deployedAt: deployment.receipt?.blockNumber ?? 0,
    });
  }
  if (books.length === 0) throw new Error(`No order books deployed on ${hre.network.name}`);
  return books;
}
