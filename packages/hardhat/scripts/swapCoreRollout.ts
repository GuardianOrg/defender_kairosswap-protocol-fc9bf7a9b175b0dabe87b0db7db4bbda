import * as dotenv from "dotenv";
dotenv.config();
import * as fs from "fs";
import * as path from "path";
import * as readline from "readline/promises";
import { Wallet } from "ethers";
import password from "@inquirer/password";
import { spawn } from "child_process";

/**
 * A SwapCore logic upgrade, end to end, on any network — whatever is left to do on each run:
 *
 *   1. deploy the libraries + SwapCoreImpl from this checkout (06_deploy_swap_core stops by design while
 *      the live store still runs the old implementation);
 *   2. swapstore-upgrade: queue the new implementation on the live SwapStoreGovernor, or activate it once
 *      the 3-day timelock has elapsed;
 *   3. once active: refresh the SwapCore/SwapStore records and deploy Views on the new code;
 *   4. optionally (`--orderbook`, default on Sepolia only) deploy the Sepolia mock-index order book and
 *      open its first series (no keeper after that: the app opens and finalizes series);
 *   5. only with `--verify`: verify what it deployed on Etherscan (verify-records; a rerun retries).
 *
 * Every deploy also regenerates packages/nextjs/contracts/deployedContracts.ts. Asks for the deployer
 * password once and keeps the key in memory only (the child processes' env, as runHardhatDeployWithPK).
 * Each step is a no-op once done, so rerunning is always safe.
 *
 *   pnpm rollout --network sepolia            today: deploy + queue; rerun after the timelock to finish
 *   pnpm rollout --network sepolia --wait     the same, but stays up through the timelock and finishes
 *   pnpm rollout --network mainnet            the governor is the Safe: deploys, then prints the Safe
 *                                             transaction (queue, later activate); rerun after each one
 *
 * --wait needs the deployer to be the governor owner (Sepolia); with a Safe owner the script stops at
 * each governor step instead. Mainnet and Base ask you to type the network name first, and assume the
 * docs/UPGRADE_SAFETY.md pre-queue checklist is done (storage layout, CORE_VERSION bump, fork rehearsal).
 *
 * --network localhost rehearses it on an anvil fork (`anvil --fork-url <rpc>`, with deployments/<network>
 * copied to deployments/localhost): no password, the node's own account.
 */
const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const option = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? undefined : args[i + 1];
};

const NETWORK = option("network") ?? "sepolia";
const LOCAL = NETWORK === "localhost";
const PRODUCTION = ["mainnet", "base"].includes(NETWORK);
const WAIT = flag("wait");
/** Off unless asked: verification publishes the source. */
const VERIFY = flag("verify");
const ORDER_BOOK = flag("orderbook") || (NETWORK === "sepolia" && !flag("no-orderbook"));
/**
 * Sepolia's base fee is a few wei, but hardhat-deploy's "auto" pays a 1 gwei tip and checks the balance
 * against a far higher cap, which a testnet faucet balance can't cover: pin 0.05 gwei max, 0.01 gwei tip.
 * Real networks keep the provider's fees.
 */
const DEPLOY_FEES = NETWORK === "sepolia" ? ["--maxfee", "50000000", "--priorityfee", "10000000"] : [];

/** 06_deploy_swap_core's deliberate stop while the live store still runs the old implementation. */
const AWAITING_UPGRADE = "Refusing to touch the stack";
/** swapstore-upgrade's lines for each governor state. */
const ACTIVATED = "Store now runs";
const ALREADY_LIVE = "already runs the candidate";
const OWNER_MUST_SUBMIT = "Deployer cannot call this";
/** The eta, from a fresh queue ("Re-run this task after …") or a pending one ("timelock elapses …"). */
const TIMELOCK = /(?:timelock elapses|Re-run this task after) (\S+Z)/;
/** A pending queue's remaining chain-time wait: "(~71.9h)". */
const PENDING_HOURS = /timelock elapses \S+ \(~([\d.]+)h\)/;

/** What `--verify` verifies, when deployed. */
const CORE_CONTRACTS = [
  "Errors",
  "SwapFormulas",
  "PoolInternalsLib",
  "RateIndexLib",
  "OraclePokeLib",
  "Utils",
  "BucketBoundsLib",
  "VirtualShareLib",
  "SwapCoreImpl",
  "Views",
];
/** The Sepolia order book the rollout deploys. */
const BOOK = "RateOrderBook_mock";
const BOOK_CONTRACTS = ["MockVolatileIndexSource_orderbook", BOOK];

type Run = { code: number; output: string };

/** Runs a hardhat task with the key in its env, echoing its output and returning it. */
function hardhat(taskArgs: string[], env: NodeJS.ProcessEnv): Promise<Run> {
  console.log(`\n▶ hardhat ${taskArgs.join(" ")}`);
  return new Promise(resolve => {
    // stdin stays the terminal's, so hardhat-deploy's own prompts (a pending transaction) can be answered.
    const child = spawn("hardhat", taskArgs, {
      env,
      shell: process.platform === "win32",
      stdio: ["inherit", "pipe", "pipe"],
    });
    let output = "";
    const tee = (to: NodeJS.WriteStream) => (chunk: Buffer) => {
      output += chunk.toString();
      to.write(chunk);
    };
    child.stdout.on("data", tee(process.stdout));
    child.stderr.on("data", tee(process.stderr));
    child.on("exit", code => resolve({ code: code ?? 1, output }));
  });
}

function check(step: string, run: Run, tolerate?: string) {
  if (run.code === 0) return;
  if (tolerate && run.output.includes(tolerate)) return;
  throw new Error(`${step} failed (exit ${run.code})`);
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Mainnet and Base spend real ETH and repoint the live protocol: make the operator name the network. */
async function confirmProduction() {
  if (!PRODUCTION) return;
  console.log(`⚠️  ${NETWORK}: this deploys with real funds and drives the LIVE governor.`);
  console.log(
    "   docs/UPGRADE_SAFETY.md's pre-queue checklist must be done (storage layout, CORE_VERSION, rehearsal).",
  );
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(`   Type "${NETWORK}" to continue: `);
  rl.close();
  if (answer.trim() !== NETWORK) throw new Error("Not confirmed");
}

/** The deployer, decrypted once (a local rehearsal uses the node's account, as runHardhatDeployWithPK does). */
async function deployerEnv(): Promise<NodeJS.ProcessEnv> {
  if (LOCAL) return { ...process.env };
  const encryptedKey = process.env.DEPLOYER_PRIVATE_KEY_ENCRYPTED;
  if (!encryptedKey) throw new Error("No DEPLOYER_PRIVATE_KEY_ENCRYPTED in packages/hardhat/.env");
  const pass = await password({ message: "Enter password to decrypt private key:" });
  const wallet = await Wallet.fromEncryptedJson(encryptedKey, pass).catch(() => {
    throw new Error("Failed to decrypt private key. Wrong password?");
  });
  console.log(`Using deployer wallet: ${wallet.address}`);
  return { ...process.env, __RUNTIME_DEPLOYER_PRIVATE_KEY: wallet.privateKey };
}

const recordAddress = (name: string): string | undefined => {
  const file = path.join(__dirname, "..", "deployments", NETWORK, `${name}.json`);
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")).address : undefined;
};

/** Queues or activates; with --wait, sleeps through a pending timelock and activates. */
async function driveGovernor(env: NodeJS.ProcessEnv): Promise<Run> {
  for (;;) {
    const run = await hardhat(["swapstore-upgrade", "--network", NETWORK], env);
    check("swapstore-upgrade", run);
    if (!WAIT || !TIMELOCK.test(run.output) || run.output.includes(OWNER_MUST_SUBMIT)) return run;
    // A pending queue reports the chain-time wait (what the governor checks); a fresh queue doesn't, so
    // the next round reads it. Wake at least hourly, and a minute past the eta.
    const pending = run.output.match(PENDING_HOURS);
    if (pending) {
      console.log(`⏳ Waiting for the timelock: ~${pending[1]}h left`);
      await sleep(Math.min(Number(pending[1]) * 3_600_000 + 60_000, 3_600_000));
    }
  }
}

async function main() {
  await confirmProduction();
  const env = await deployerEnv();
  const core = [
    "deploy",
    "--network",
    NETWORK,
    "--deploy-scripts",
    "deploy/swapcore",
    "--tags",
    "SwapCore,Views",
    ...DEPLOY_FEES,
  ];

  // 1. Libraries + SwapCoreImpl. Until the upgrade is active this stops at 06 by design (Views waits).
  check("SwapCore deploy", await hardhat(core, env), AWAITING_UPGRADE);

  // 2. Queue, wait, or activate on the live governor.
  const upgrade = await driveGovernor(env);
  const activated = upgrade.output.includes(ACTIVATED);
  const live = activated || upgrade.output.includes(ALREADY_LIVE);

  // 3. Live on the new code: refresh the SwapCore/SwapStore records and deploy Views. Rerunning after an
  //    earlier run already did this just reuses everything.
  if (live) check("SwapCore records + Views", await hardhat(core, env));

  // 4. The Sepolia order book and its mock index (kept if already deployed), then open/keep its series.
  //    The protocol Safe isn't on Sepolia, so its fees go to the deployer unless RATE_ORDER_BOOK_TREASURY says.
  if (ORDER_BOOK) {
    const bookEnv = { ...env };
    if (!bookEnv.RATE_ORDER_BOOK_TREASURY) {
      bookEnv.RATE_ORDER_BOOK_TREASURY = upgrade.output.match(/Deployer: (0x[0-9a-fA-F]{40})/)?.[1];
      if (!bookEnv.RATE_ORDER_BOOK_TREASURY) throw new Error("Could not read the deployer address");
    }
    const deployBook = ["deploy", "--network", NETWORK, "--deploy-scripts", "deploy/rateorderbook", ...DEPLOY_FEES];
    check("Order book deploy", await hardhat(deployBook, bookEnv));
    check("orderbook-keep", await hardhat(["orderbook-keep", "--book", "mock", "--network", NETWORK], bookEnv));
  }

  // 5. Only when asked: a failed verification never undoes a deploy; a rerun with --verify retries.
  if (VERIFY && !LOCAL) {
    const names = [...CORE_CONTRACTS, ...(ORDER_BOOK ? BOOK_CONTRACTS : [])].filter(recordAddress);
    const run = await hardhat(["verify-records", "--network", NETWORK, "--names", names.join(",")], env);
    if (run.code !== 0) console.log("⚠️  Some contracts are not verified; rerun with --verify to retry");
  }

  console.log(`\n${"─".repeat(72)}`);
  if (live) {
    console.log(`✅ SwapCore: ${NETWORK} runs the new implementation; the records and Views are current.`);
  } else if (upgrade.output.includes(OWNER_MUST_SUBMIT)) {
    console.log("🟡 SwapCore: have the governor owner submit the transaction printed above, then rerun this script.");
  } else {
    const eta = upgrade.output.match(TIMELOCK)?.[1];
    console.log(`⏳ SwapCore: upgrade queued; rerun after ${eta ?? "the timelock"} (within 14 days).`);
  }
  const book = ORDER_BOOK ? recordAddress(BOOK) : undefined;
  if (book) console.log(`✅ Order book: ${BOOK} at ${book}. No keeper: the app opens and finalizes its series.`);
  console.log(`📝 Commit packages/hardhat/deployments/${NETWORK} and packages/nextjs/contracts/deployedContracts.ts.`);
}

main().catch(error => {
  console.error(`\n🚫 ${error.message}`);
  process.exit(1);
});
