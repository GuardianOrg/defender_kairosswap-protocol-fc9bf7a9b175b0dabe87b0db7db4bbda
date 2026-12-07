/**
 * The market maker as a service (Fargate: README.md): the real-USDC books on Base, controlled by its
 * Google Sheet, signing with its KMS key. Configured by the environment:
 *
 *   ETH_NODE_URL_BASE            Base RPC (required)
 *   ORDERBOOK_MAKER_SHEET_URL    the sheet (required): strategy overrides and the halt switch (sheet.ts)
 *   ORDERBOOK_MAKER_KMS_KEY_ID   the signing key (required unless dry run)
 *   ORDERBOOK_MAKER_BOOKS        books to make, comma-separated (default: aave,compound)
 *   ORDERBOOK_MAKER_COLLATERAL   usdc (default) or kusd, the test books
 *   ORDERBOOK_MAKER_INTERVAL     seconds between passes (default: 10)
 *   ORDERBOOK_MAKER_DRY_RUN      1: print what each pass would do and send nothing, reading as
 *                                ORDERBOOK_MAKER_ACCOUNT (or the KMS key's address); a live run trades
 *                                and tracks only its key's address
 *   ORDERBOOK_MAKER_DEPLOYMENTS  the books' hardhat-deploy records (default: packages/hardhat/deployments/base)
 *   ORDERBOOK_MAKER_FILLS_DIR    where the fill log goes (default: fills/ in this package)
 *   ORDERBOOK_MAKER_SLACK_WEBHOOK_URL  where alerts go (notify.ts): failures, and the wallet's ETH or
 *                                collateral running low (none: the console only)
 *
 * It never takes others' orders or trades as a taker, and refuses to trade from a key that owns a book.
 */
import path from "path";
import { Contract, JsonRpcProvider, type Provider, formatEther, formatUnits, getAddress, parseEther } from "ethers";
import { bookName, readDeployments, revertReason } from "./books";
import { KmsSigner } from "./kmsSigner";
import { runMaker } from "./maker";
import { type Notifier, slackNotifier } from "./notify";

const BASE_CHAIN_ID = 8453;
/** Below these the wallet is alerted as running low: gas, and the collateral its top-ups draw on. */
const MIN_ETH = parseEther("0.01");
const MIN_COLLATERAL = 100;
/** How often the wallet's balances are checked. */
const BALANCE_CHECK_MS = 60_000;

const notify = slackNotifier(
  process.env.ORDERBOOK_MAKER_SLACK_WEBHOOK_URL?.trim(),
  `orderbook-maker ${process.env.ORDERBOOK_MAKER_DEPLOY_SHA ?? "(local)"}`,
  [process.env.ETH_NODE_URL_BASE?.trim() ?? "", process.env.ORDERBOOK_MAKER_SHEET_URL?.trim() ?? ""],
);

function env(name: string, fallback?: string): string {
  const value = process.env[name]?.trim() || fallback;
  if (value === undefined) throw new Error(`${name} is required`);
  return value;
}

async function main() {
  const dryRun = process.env.ORDERBOOK_MAKER_DRY_RUN === "1";
  const collateral = env("ORDERBOOK_MAKER_COLLATERAL", "usdc").toLowerCase();
  if (collateral !== "usdc" && collateral !== "kusd")
    throw new Error("ORDERBOOK_MAKER_COLLATERAL must be usdc or kusd");
  const interval = Number(env("ORDERBOOK_MAKER_INTERVAL", "10"));
  if (!(interval > 0)) throw new Error("ORDERBOOK_MAKER_INTERVAL must be a positive number of seconds");

  const provider = new JsonRpcProvider(env("ETH_NODE_URL_BASE"), BASE_CHAIN_ID, { staticNetwork: true });
  // Asked of the endpoint itself: a static network never checks it.
  const chainId = Number(await provider.send("eth_chainId", []));
  if (chainId !== BASE_CHAIN_ID) throw new Error(`ETH_NODE_URL_BASE serves chain ${chainId}, not Base`);

  const keyId = process.env.ORDERBOOK_MAKER_KMS_KEY_ID?.trim();
  if (!keyId && !dryRun) throw new Error("ORDERBOOK_MAKER_KMS_KEY_ID is required");
  const kms = keyId ? new KmsSigner(keyId) : undefined;
  const signerAddress = kms ? await kms.init() : undefined;
  // A live run's account is its key's: the passes track the position, orders and losses of the address
  // they trade from. ORDERBOOK_MAKER_ACCOUNT only picks whose book a dry run reads.
  const override = process.env.ORDERBOOK_MAKER_ACCOUNT?.trim();
  if (!dryRun && override && getAddress(override) !== signerAddress)
    throw new Error(`ORDERBOOK_MAKER_ACCOUNT ${override} is not the KMS key's address ${signerAddress}: unset it`);
  const account = (dryRun && override) || signerAddress;
  if (!account) throw new Error("A dry run without a KMS key needs ORDERBOOK_MAKER_ACCOUNT");

  const names = env("ORDERBOOK_MAKER_BOOKS", "aave,compound")
    .split(",")
    .map(s => bookName(s.trim()));
  const dir = env("ORDERBOOK_MAKER_DEPLOYMENTS", path.resolve(__dirname, "../../hardhat/deployments/base"));
  const books = readDeployments(dir, collateral === "usdc", names);
  const missing = names.filter(n => !books.some(b => b.name === n));
  if (missing.length > 0) throw new Error(`No ${collateral} deployment for ${missing.join(", ")} in ${dir}`);

  console.log(`orderbook-maker ${process.env.ORDERBOOK_MAKER_DEPLOY_SHA ?? "(local)"} on Base, ${collateral} books`);
  const started = `started: ${books.map(b => b.name).join(", ")} as ${getAddress(account)}${dryRun ? " (dry run)" : ""}`;
  void watchBalances(provider, getAddress(account), books[0].address, notify, started);
  await runMaker({
    provider,
    notify,
    books,
    account: getAddress(account),
    signer: dryRun ? undefined : kms!.connect(provider),
    opts: {
      fillWithinBp: 0,
      maxTake: 0n,
      fillFrom: new Set(),
      takeEvery: 0,
      takeMin: 0n,
      takeMax: 0n,
      takerMaxPosition: 0n,
      dryRun,
    },
    interval,
    sheetUrl: env("ORDERBOOK_MAKER_SHEET_URL"),
    fillsDir: env("ORDERBOOK_MAKER_FILLS_DIR", path.resolve(__dirname, "../fills")),
  });
}

/**
 * Checks the wallet every BALANCE_CHECK_MS, alerting while its ETH (gas) is under MIN_ETH or its collateral
 * token (what top-ups deposit) under MIN_COLLATERAL, and once each recovers. A failed read is skipped: the
 * passes alert an RPC that keeps failing. The first check sends `started` with the balances, so every
 * start (a deploy, or ECS restarting it after a crash) is seen. It runs beside the maker and every read it
 * makes is inside the loop's try: a failure here never stops the bot or delays its start.
 */
async function watchBalances(
  provider: Provider,
  account: string,
  bookAddress: string,
  notify: Notifier,
  started: string,
) {
  let token: Contract | undefined;
  let meta: [bigint, string] | undefined;
  let announce: string | undefined = started;
  for (;;) {
    try {
      // The books share one collateral token (the usdc or kusd records).
      token ??= new Contract(
        await new Contract(
          bookAddress,
          ["function collateralToken() view returns (address)"],
          provider,
        ).collateralToken(),
        [
          "function balanceOf(address) view returns (uint256)",
          "function decimals() view returns (uint8)",
          "function symbol() view returns (string)",
        ],
        provider,
      );
      meta ??= await Promise.all([token.decimals(), token.symbol()]);
      const [decimals, symbol] = meta;
      const minCollateral = BigInt(MIN_COLLATERAL) * 10n ** decimals;
      const [eth, collateral]: [bigint, bigint] = await Promise.all([
        provider.getBalance(account),
        token.balanceOf(account),
      ]);
      if (announce)
        notify.notice(`${announce}; wallet ${formatEther(eth)} ETH, ${formatUnits(collateral, decimals)} ${symbol}`);
      announce = undefined;
      if (eth < MIN_ETH)
        notify.alert(
          "balance:eth",
          "warn",
          `${account} has ${formatEther(eth)} ETH for gas (under ${formatEther(MIN_ETH)}): send it Base ETH`,
        );
      else notify.resolve("balance:eth", `${account} has ${formatEther(eth)} ETH for gas again`);
      if (collateral < minCollateral)
        notify.alert(
          "balance:collateral",
          "warn",
          `${account} holds ${formatUnits(collateral, decimals)} ${symbol} (under ${MIN_COLLATERAL}): top-ups deposit only what it holds`,
        );
      else
        notify.resolve("balance:collateral", `${account} holds ${formatUnits(collateral, decimals)} ${symbol} again`);
    } catch (error) {
      console.log(`balances: not read (${revertReason(error)})`);
      if (announce) notify.notice(`${announce}; wallet not read (${revertReason(error)})`);
      announce = undefined;
    }
    await new Promise(resolve => setTimeout(resolve, BALANCE_CHECK_MS));
  }
}

main().catch(async error => {
  console.error(error);
  notify.alert("fatal", "error", `stopped: ${revertReason(error)} (ECS restarts it; see the logs)`);
  await notify.flush(); // at most FLUSH_MS, so the restart is not held up
  process.exit(1);
});
