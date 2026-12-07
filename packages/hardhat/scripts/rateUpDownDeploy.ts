import { HardhatRuntimeEnvironment } from "hardhat/types";
import { DeployResult } from "hardhat-deploy/types";
import { AaveV3Ethereum } from "@bgd-labs/aave-address-book";
import {
  Contract,
  HDNodeWallet,
  Interface,
  Provider,
  ZeroAddress,
  ZeroHash,
  dataLength,
  dataSlice,
  formatUnits,
  getAddress,
  isAddress,
  isError,
  keccak256,
  toBeHex,
} from "ethers";

/**
 * Shared deploy logic for the RateUpDown launch markets, deploy/updown/01_rate_updown_usdc.ts and
 * 02_rate_updown_usdt.ts. It lives in scripts/ because hardhat-deploy requires every file under a deploy folder.
 *
 * Launch: two markets on Ethereum mainnet, one staked in USDC on the Aave V3 USDC variable-borrow rate and
 * one staked in USDT on the Aave V3 USDT rate. Both read the CumulativeIndexBorrowAave adapters already deployed
 * there, with checkCurve on, so a round refunds if Aave's rate curve changes during it. Sepolia and localhost take
 * the same settings against the dev kUSD MockERC20 and a dedicated mock index, for dry runs. Any other chain is
 * refused.
 *
 * Each run deploys at most one market and never replaces one (skipIfAlreadyDeployed: the settings are constructor
 * args, so a plain deploy() would redeploy a live, funded market whenever they or the Solidity source changed). It
 * then reads every constructor value back from the chain and prints the manual NEXT STEPS. The courtesy bets and
 * adding the market to the keeper lambda stay manual on purpose.
 *
 * Fees: the market's ADMIN is the protocol's Admin (contracts/Admin.sol), taken from the network's Admin record
 * (deployments/<network>/Admin.json; on localhost the normal `pnpm run deploy` creates it). withdrawFees() sends to
 * ADMIN.PROTOCOL_MULTISIG() as read at that moment, so bet fees follow Admin's timelocked multisig rotations, like the
 * swap protocol fee and the market-creation fee. No env var chooses the recipient. The run refuses an Admin record
 * without code or with a zero PROTOCOL_MULTISIG() (the constructor would revert).
 *
 * Mainnet guards, all checked before anything is sent:
 *   - The deployer and the owner must not be Hardhat's default accounts (hardhat.config.ts falls back to account #0's
 *     public key whenever hardhat runs without scripts/runHardhatDeployWithPK.ts, i.e. outside `pnpm deploy:*`).
 *   - With no deployments/mainnet/<market>.json in this checkout, the run would create a new market; the record is the
 *     only thing that stops a second one, so that needs RATE_UPDOWN_NEW_MARKET_MAINNET=<market> for the one run.
 *
 * Keeping a market running: every bet, claim, settle and fee withdrawal records the hour's checkpoint when it is due
 * (the first 20 minutes of each hour). The keeper lambda (packages/lambdas/keeper) runs every 15 minutes and calls poke() whenever the hour's
 * checkpoint is due on a live round or on one waiting for its closing checkpoint, or a round is due for settlement;
 * anyone else can call poke() too. A missed checkpoint never voids a round: its hours take the exact average rate
 * across the gap. Settlement waits for the first checkpoint at or after T + 48h, which any call inside a checkpoint
 * window records. A round refunds only on a tie, a one-sided pool, an Aave rate-curve change, or a rate source that
 * stays unusable for 5 days after the round ends.
 *
 * Env (documented in packages/hardhat/.env.example). Mainnet reads its own names, so a value left in .env from a
 * dry run can never become a mainnet setting:
 *   RATE_UPDOWN_OWNER_MAINNET       mainnet market owner (pause, settings; Ownable2Step). Defaults to the deployer.
 *   RATE_UPDOWN_NEW_MARKET_MAINNET  the market's name (RateUpDownUSDC / RateUpDownUSDT), to create it. Set it inline
 *                                   for that one command, never in .env.
 *   RATE_UPDOWN_OWNER               dry-run (sepolia/localhost) market owner. Defaults to the deployer.
 * The old fee-treasury variables (RATE_UPDOWN_TREASURY, _TREASURY_MAINNET, _TREASURY_OVERRIDE_MAINNET) are no longer
 * read; the run refuses to start while any of them is set.
 */

export type RateUpDownMarketKey = "USDC" | "USDT";

interface MarketSpec {
  /** hardhat-deploy record name, also the deploy tag. */
  name: string;
  /** Mainnet stake token; the adapter must report it as its asset(). */
  mainnetToken: string;
  /** deployments/mainnet record of the CumulativeIndexBorrowAave adapter (never a *_legacy_* one). */
  mainnetSource: string;
}

export const RATE_UPDOWN_MARKETS: Record<RateUpDownMarketKey, MarketSpec> = {
  USDC: {
    name: "RateUpDownUSDC",
    mainnetToken: AaveV3Ethereum.ASSETS.USDC.UNDERLYING,
    mainnetSource: "CumulativeIndexBorrowAave_aave_v3_usdc_borrow",
  },
  USDT: {
    name: "RateUpDownUSDT",
    mainnetToken: AaveV3Ethereum.ASSETS.USDT.UNDERLYING,
    mainnetSource: "CumulativeIndexBorrowAave_aave_v3_usdt_borrow",
  },
};

const MAINNET_OWNER_ENV = "RATE_UPDOWN_OWNER_MAINNET";
const MAINNET_NEW_MARKET_ENV = "RATE_UPDOWN_NEW_MARKET_MAINNET";
const DRY_RUN_OWNER_ENV = "RATE_UPDOWN_OWNER";
/** Fee-treasury settings from before fees went to Admin.PROTOCOL_MULTISIG(); refused if still set. */
const RETIRED_ENVS = ["RATE_UPDOWN_TREASURY", "RATE_UPDOWN_TREASURY_MAINNET", "RATE_UPDOWN_TREASURY_OVERRIDE_MAINNET"];

// Launch settings, identical for both markets. Amounts are in 6-decimal token units.
const TOKEN_DECIMALS = 6n;
const FEE_BPS = 300n; // 3% of the losing pool, to Admin.PROTOCOL_MULTISIG()
const MAX_PER_SIDE = 5_000_000_000n; // 5,000: cap on each side's pool per round (every bet counts, courtesy ones too)
const MIN_BET = 1_000_000n; // 1
/** The team's courtesy bet on each side of a round (NEXT STEPS b): ordinary bets, not a contract setting. */
const COURTESY_PER_SIDE = 50_000_000n; // 50

/** Shared by both dry-run markets: same name and bytecode, so whichever script runs second reuses it. */
const DRY_RUN_SOURCE = "MockCumulativeOnlyOracle_rate_updown";
const MIN_SOURCE_INDEX = 1_000_000n; // RateUpDown.MIN_SOURCE_INDEX: the constructor reverts InvalidSource below it
const MAX_INDEX = (1n << 160n) - 1n; // RateUpDown stores checkpoints as uint160

const SOURCE_ABI = [
  "function getCumulativeIndex() view returns (uint256 cumulativeIndex, bool isValid)",
  "function asset() view returns (address)",
  "function aavePool() view returns (address)",
];
// Encoding only: the curve lookup reads raw return data, exactly as RateUpDown does.
const POOL_IFACE = new Interface([
  "function RESERVE_INTEREST_RATE_STRATEGY() view",
  "function getReserveData(address asset) view",
]);
const STRATEGY_IFACE = new Interface(["function getInterestRateData(address reserve) view"]);
const TOKEN_ABI = ["function decimals() view returns (uint8)", "function symbol() view returns (string)"];
const SAFE_IFACE = new Interface([
  "function getThreshold() view returns (uint256)",
  "function getOwners() view returns (address[])",
]);
const ADMIN_ABI = ["function PROTOCOL_MULTISIG() view returns (address)"];
/** Runtime code of an EOA that delegated under EIP-7702: its key still controls it, and it can re-delegate. */
const EIP7702_DELEGATION_PREFIX = "0xef0100";
/** Hardhat's default accounts come from this public mnemonic (m/44'/60'/0'/0/i); #0 is hardhat.config.ts's fallback. */
const HARDHAT_TEST_MNEMONIC = "test test test test test test test test test test test junk";
const HARDHAT_TEST_ACCOUNT_COUNT = 20;

interface MarketConfig {
  token: string;
  symbol: string;
  source: string;
  sourceName: string;
  checkCurve: boolean;
  /** keccak256 of the curve read just before deploying; ZeroHash when checkCurve is off. */
  curveHash: string;
  /** How the rate strategy was found (checkCurve only). */
  curveLookup: string;
  /** The network's Admin record, the market's ADMIN. */
  admin: string;
  /** Admin.PROTOCOL_MULTISIG() now, for the plan; the market reads it again at each fee withdrawal. */
  feeRecipient: string;
  /** Code type of feeRecipient now, e.g. " (no code: an EOA)"; empty for a contract. */
  feeRecipientNote: string;
  owner: string;
  /** The env var that set the owner, or undefined when it defaulted to the deployer. */
  ownerEnv: string | undefined;
}

/**
 * Refuses a run without `--tags`. With no tag, hardhat-deploy runs every script in the `--deploy-scripts` folder, so
 * a bare `hardhat deploy --deploy-scripts deploy/updown` would launch both markets in one go; each market must be
 * launched on purpose, by its own tag. hardhat-deploy does not hand the selected tags to scripts, so this reads the
 * hardhat process's command line: `hardhat deploy ...` run directly, or the `hardhat deploy <args>` child that
 * scripts/runHardhatDeployWithPK.ts (`pnpm run deploy`) spawns with the arguments unchanged. Hardhat 2 has no
 * `--tags=<x>` spelling, so the bare flag is the only form to look for.
 */
function requireTagsFlag(name: string): void {
  if (!process.argv.includes("--tags")) {
    throw new Error(
      `${name}: refusing to run without --tags, which would deploy every market in deploy/updown at once. ` +
        `Launch one market at a time: --deploy-scripts deploy/updown --tags ${name}`,
    );
  }
}

/** A treasury variable left in .env would look like it still chose where fees go. */
function refuseRetiredEnv(): void {
  const set = RETIRED_ENVS.filter(name => process.env[name]?.trim());
  if (set.length > 0) {
    throw new Error(
      `${set.join(", ")}: no longer read; fees go to Admin.PROTOCOL_MULTISIG(), read when they are withdrawn. ` +
        "Unset (remove from .env) and re-run.",
    );
  }
}

/** Deploys (or re-checks) one launch market. Called by the deploy/updown scripts. */
export async function deployRateUpDownMarket(hre: HardhatRuntimeEnvironment, key: RateUpDownMarketKey): Promise<void> {
  const spec = RATE_UPDOWN_MARKETS[key];
  requireTagsFlag(spec.name);
  refuseRetiredEnv();

  const { deployer } = await hre.getNamedAccounts();
  const chainId = Number(await hre.getChainId());
  const isLocal = chainId === 31337;
  if (chainId !== 1 && chainId !== 11155111 && !isLocal) {
    throw new Error(
      `RateUpDown USDC/USDT markets deploy on Ethereum mainnet (or sepolia/localhost for dry runs); ` +
        `${hre.network.name} is chainId ${chainId}`,
    );
  }
  // 1 confirmation on local (autoMine mines exactly one block per tx; more would deadlock), 3 on live networks
  // to ride out load-balanced RPC nonce drift (deploy/swapcore/06_deploy_swap_core.ts).
  const waitConfirmations = isLocal ? 1 : 3;

  const cfg =
    chainId === 1
      ? await resolveMainnet(hre, spec, deployer)
      : await resolveDryRun(hre, spec, deployer, waitConfirmations);
  await preflightSource(hre.ethers.provider, cfg, spec.name);
  logPlan(hre, spec, cfg, deployer, chainId);
  if (chainId === 1) await requireNewMarketOptIn(hre, spec);

  const result = await hre.deployments.deploy(spec.name, {
    contract: "RateUpDown",
    from: deployer,
    args: [cfg.token, cfg.source, cfg.checkCurve, FEE_BPS, cfg.admin, cfg.owner, MAX_PER_SIDE, MIN_BET],
    log: true,
    autoMine: true,
    waitConfirmations,
    proxy: false,
    skipIfAlreadyDeployed: true,
  });
  if (!result.newlyDeployed) {
    console.log(
      `ℹ️  ${spec.name} already deployed at ${result.address}: kept as is (skipIfAlreadyDeployed). ` +
        `Re-checking it against this config.`,
    );
    await checkBuild(hre, spec, result, chainId);
  }

  const state = await checkDeployment(hre, spec, cfg, result);
  printNextSteps(hre, spec, cfg, result, deployer, chainId, state);
}

async function resolveMainnet(
  hre: HardhatRuntimeEnvironment,
  spec: MarketSpec,
  deployer: string,
): Promise<MarketConfig> {
  refuseHardhatTestAccount(
    deployer,
    "The deployer",
    "On mainnet, run through `pnpm deploy:updown:usdc` / `pnpm deploy:updown:usdt` (scripts/runHardhatDeployWithPK.ts " +
      "decrypts the real deployer key); a bare `hardhat deploy` falls back to account #0.",
  );
  const record = await hre.deployments.getOrNull(spec.mainnetSource);
  if (!record) {
    throw new Error(`${spec.name}: no ${spec.mainnetSource} record in deployments/${hre.network.name}`);
  }
  const provider = hre.ethers.provider;
  const token = getAddress(spec.mainnetToken);
  const symbol = await readToken(provider, token, spec.name);
  const adapter = new Contract(record.address, SOURCE_ABI, provider);
  const [asset, pool]: [string, string] = await Promise.all([adapter.asset(), adapter.aavePool()]);
  if (getAddress(asset) !== token) {
    throw new Error(`${spec.name}: ${spec.mainnetSource} tracks asset ${asset}, expected ${token}`);
  }
  if (getAddress(pool) !== getAddress(AaveV3Ethereum.POOL)) {
    throw new Error(`${spec.name}: ${spec.mainnetSource} reads pool ${pool}, expected AaveV3Ethereum.POOL`);
  }
  // The constructor reverts CurveUnreadable without a readable curve; read it here for a clear error and the hash.
  const curve = await readCurve(provider, AaveV3Ethereum.POOL, token, spec.name);
  const admin = await resolveAdmin(hre, spec.name);
  const envOwner = envAddress(MAINNET_OWNER_ENV, true);
  const owner = envOwner ?? deployer;
  if (envOwner) {
    refuseHardhatTestAccount(owner, MAINNET_OWNER_ENV, "Set it to the multisig, or leave it unset for the deployer.");
    if (owner !== getAddress(deployer)) await requireUsableOwner(provider, owner);
  }
  return {
    token,
    symbol,
    source: record.address,
    sourceName: spec.mainnetSource,
    checkCurve: true,
    curveHash: curve.hash,
    curveLookup: `strategy ${curve.strategy} via ${curve.lookup}`,
    ...admin,
    owner,
    ownerEnv: envOwner ? MAINNET_OWNER_ENV : undefined,
  };
}

/**
 * The market's ADMIN: the network's Admin record, whose PROTOCOL_MULTISIG() receives the fees when they are withdrawn.
 * The constructor reverts unless that call answers with a nonzero address; checking first gives a readable error. The
 * current multisig's code type is information only: an EOA today still works, and a later Admin rotation moves every
 * future withdrawal.
 */
async function resolveAdmin(
  hre: HardhatRuntimeEnvironment,
  name: string,
): Promise<Pick<MarketConfig, "admin" | "feeRecipient" | "feeRecipientNote">> {
  const net = hre.network.name;
  const provider = hre.ethers.provider;
  const record = await hre.deployments.getOrNull("Admin");
  if (!record) {
    throw new Error(
      `${name}: no Admin record in deployments/${net}. Fees go to Admin.PROTOCOL_MULTISIG(), so the market needs the ` +
        "protocol's Admin. " +
        (Number(await hre.getChainId()) === 1
          ? "deployments/mainnet/Admin.json is committed: is this checkout complete?"
          : `Deploy it first: the normal pnpm run deploy --network ${net} creates it ` +
            "(deploy/swapcore/06_deploy_swap_core.ts)."),
    );
  }
  await requireCode(provider, record.address, `${name}: Admin record`);
  const feeRecipient = getAddress(await new Contract(record.address, ADMIN_ABI, provider).PROTOCOL_MULTISIG());
  if (feeRecipient === ZeroAddress) {
    throw new Error(
      `${name}: Admin ${record.address} has PROTOCOL_MULTISIG() = 0 (never set), so the constructor would revert. ` +
        "The Admin owner sets it with setProtocolMultisig(<multisig>).",
    );
  }
  const code = (await provider.getCode(feeRecipient)).toLowerCase();
  const feeRecipientNote =
    code === "0x"
      ? " (no code: an EOA)"
      : code.startsWith(EIP7702_DELEGATION_PREFIX)
        ? " (an EOA delegated under EIP-7702)"
        : "";
  return { admin: getAddress(record.address), feeRecipient, feeRecipientNote };
}

/**
 * The constructor sets the owner directly (not Ownable2Step's accept step), so a wrong owner is permanent: the market
 * could never be paused or reconfigured. Accept a plain EOA (its key holder), or a Safe; refuse any other
 * contract (the token, the pool, the adapter …) and an EIP-7702-delegated EOA.
 */
async function requireUsableOwner(provider: Provider, owner: string): Promise<void> {
  const code = (await provider.getCode(owner)).toLowerCase();
  if (code === "0x") return;
  if (code.startsWith(EIP7702_DELEGATION_PREFIX)) {
    throw new Error(
      `${MAINNET_OWNER_ENV}=${owner} is an EOA delegated under EIP-7702: the owner must be a Safe or a plain key.`,
    );
  }
  if (!(await readSafe(provider, owner))) {
    throw new Error(
      `${MAINNET_OWNER_ENV}=${owner} is a contract but not a Safe, so it could never act as the market owner ` +
        "(pause, settings). Wrong address? Set the multisig, or leave it unset for the deployer.",
    );
  }
}

/** A Safe's threshold and owner count, or undefined when `address` does not answer like a Safe. */
async function readSafe(
  provider: Provider,
  address: string,
): Promise<{ threshold: bigint; owners: number } | undefined> {
  const thresholdData = await rawCall(provider, address, SAFE_IFACE.encodeFunctionData("getThreshold"));
  const ownersData = await rawCall(provider, address, SAFE_IFACE.encodeFunctionData("getOwners"));
  if (thresholdData === undefined || ownersData === undefined || dataLength(thresholdData) !== 32) return undefined;
  let owners: string[];
  try {
    owners = SAFE_IFACE.decodeFunctionResult("getOwners", ownersData)[0];
  } catch {
    return undefined;
  }
  const threshold = BigInt(thresholdData);
  if (threshold === 0n || threshold > BigInt(owners.length)) return undefined;
  return { threshold, owners: owners.length };
}

/**
 * Refuses Hardhat's default accounts on mainnet: their keys are public, so whoever holds one can pause the market
 * and change its settings. hardhat.config.ts falls back to account #0 whenever
 * __RUNTIME_DEPLOYER_PRIVATE_KEY is unset, i.e. whenever hardhat runs without scripts/runHardhatDeployWithPK.ts
 * (precedent: requirePublicSigners in tasks/deployRiskRateOracle.ts).
 */
function refuseHardhatTestAccount(address: string, role: string, hint: string): void {
  const root = HDNodeWallet.fromPhrase(HARDHAT_TEST_MNEMONIC, undefined, "m/44'/60'/0'/0");
  for (let i = 0; i < HARDHAT_TEST_ACCOUNT_COUNT; i++) {
    if (root.deriveChild(i).address === getAddress(address)) {
      throw new Error(`${role} ${address} is Hardhat test account #${i}, whose private key is public. ${hint}`);
    }
  }
}

/**
 * hardhat-deploy's record (deployments/mainnet/<market>.json) is the only thing that keeps a run from creating a
 * second market: a checkout without it (a fresh clone, another worktree, or one from before the record's PR merged)
 * would deploy a new, empty market whose record then shadows the live one. So creating one takes an explicit,
 * per-market opt-in (precedent: SWAP_STORE_ALLOW_NEW_DEPLOY in scripts/swapStoreDeployGate.ts).
 */
async function requireNewMarketOptIn(hre: HardhatRuntimeEnvironment, spec: MarketSpec): Promise<void> {
  const record = `deployments/${hre.network.name}/${spec.name}.json`;
  const optIn = process.env[MAINNET_NEW_MARKET_ENV]?.trim();
  const existing = await hre.deployments.getOrNull(spec.name);
  if (existing) {
    if (optIn) {
      console.log(
        `   ⚠️  ${MAINNET_NEW_MARKET_ENV}=${optIn} is ignored: ${record} exists, so this run only re-checks that ` +
          "market. Unset it.",
      );
    }
    return;
  }
  if (optIn !== spec.name) {
    throw new Error(
      `${spec.name}: ${record} is not in this checkout, so this run would deploy a NEW market. That record is the ` +
        "only thing that stops a second one. First make sure no market is live: look for the record on origin/dev " +
        `(git fetch origin && git ls-tree origin/dev packages/hardhat/${record}), in open PRs, and as a chain-1 ` +
        `${spec.name} entry in packages/nextjs/contracts/deployedContracts.ts. Then re-run with ` +
        `${MAINNET_NEW_MARKET_ENV}=${spec.name} set inline for that one command (not in .env).` +
        (optIn ? ` (It is set to "${optIn}".)` : ""),
    );
  }
  console.log(
    `   ⚠️  NEW market (${MAINNET_NEW_MARKET_ENV}=${spec.name}). Commit ${record} and its solcInput (NEXT STEPS e) and ` +
      "get them onto dev right away:",
  );
  console.log("      until then, a run from any other checkout cannot see this market and could deploy a second one.");
}

async function resolveDryRun(
  hre: HardhatRuntimeEnvironment,
  spec: MarketSpec,
  deployer: string,
  waitConfirmations: number,
): Promise<MarketConfig> {
  const net = hre.network.name;
  // Before the token: on a fresh local chain, the normal deploy that creates Admin creates MockERC20 too.
  const admin = await resolveAdmin(hre, spec.name);
  const kusd = await hre.deployments.getOrNull("MockERC20");
  if (!kusd) {
    throw new Error(
      `MockERC20 (the 6-decimal kUSD dev token) is not deployed on ${net}. Deploy it first, e.g. ` +
        `pnpm run deploy --network ${net} --deploy-scripts deploy/dev --tags MockUSDC`,
    );
  }
  const token = getAddress(kusd.address);
  const symbol = await readToken(hre.ethers.provider, token, spec.name);
  // A dedicated index: the shared Sepolia mock behind the swap test markets has permissionless setters. Never
  // replaced once recorded, so both dry-run markets always read the same one.
  const source = await hre.deployments.deploy(DRY_RUN_SOURCE, {
    contract: "MockCumulativeOnlyOracle",
    from: deployer,
    args: [],
    log: true,
    autoMine: true,
    waitConfirmations,
    proxy: false,
    skipIfAlreadyDeployed: true,
  });
  const envOwner = envAddress(DRY_RUN_OWNER_ENV);
  return {
    token,
    symbol,
    source: source.address,
    sourceName: DRY_RUN_SOURCE,
    checkCurve: false, // the mock has no Aave rate curve
    curveHash: ZeroHash,
    curveLookup: "",
    ...admin,
    owner: envOwner ?? deployer,
    ownerEnv: envOwner ? DRY_RUN_OWNER_ENV : undefined,
  };
}

/** The token must exist and use 6 decimals (every launch amount is in 6-decimal units). Returns its symbol. */
async function readToken(provider: Provider, address: string, name: string): Promise<string> {
  await requireCode(provider, address, `${name} token`);
  const token = new Contract(address, TOKEN_ABI, provider);
  const [decimals, symbol]: [bigint, string] = await Promise.all([token.decimals(), token.symbol()]);
  if (decimals !== TOKEN_DECIMALS) {
    throw new Error(`${name}: token ${address} has ${decimals} decimals; the launch settings assume 6`);
  }
  return symbol;
}

/**
 * The reserve's rate curve exactly as RateUpDown reads it (_rateStrategy, _readCurve): the strategy from the pool's
 * RESERVE_INTEREST_RATE_STRATEGY() (Aave V3.4+) when that returns one clean nonzero word, else word 11 of
 * getReserveData; then keccak256 of getInterestRateData(asset)'s raw return data, which must be at least 4 words.
 * The resulting hash is what the constructor stores as curveHash.
 */
async function readCurve(
  provider: Provider,
  pool: string,
  asset: string,
  name: string,
): Promise<{ strategy: string; lookup: string; hash: string }> {
  let strategy: string | undefined;
  let lookup = "RESERVE_INTEREST_RATE_STRATEGY()";
  const v34 = await rawCall(provider, pool, POOL_IFACE.encodeFunctionData("RESERVE_INTEREST_RATE_STRATEGY"));
  if (v34 !== undefined && dataLength(v34) === 32) {
    const word = BigInt(v34);
    if (word !== 0n && word >> 160n === 0n) strategy = getAddress(toBeHex(word, 20));
  }
  if (strategy === undefined) {
    lookup = "getReserveData (pool predates Aave V3.4)";
    const legacy = await rawCall(provider, pool, POOL_IFACE.encodeFunctionData("getReserveData", [asset]));
    if (legacy !== undefined && dataLength(legacy) >= 15 * 32) {
      const word = BigInt(dataSlice(legacy, 11 * 32, 12 * 32));
      if (word >> 160n === 0n) strategy = getAddress(toBeHex(word, 20));
    }
  }
  if (strategy === undefined || strategy === ZeroAddress || (await provider.getCode(strategy)) === "0x") {
    throw new Error(
      `${name}: Aave reports no rate strategy with code for ${asset} (pool ${pool}); RateUpDown's constructor ` +
        "would revert CurveUnreadable",
    );
  }
  const curve = await rawCall(provider, strategy, STRATEGY_IFACE.encodeFunctionData("getInterestRateData", [asset]));
  if (curve === undefined || dataLength(curve) < 4 * 32) {
    throw new Error(
      `${name}: rate strategy ${strategy} does not answer getInterestRateData(${asset}); RateUpDown's constructor ` +
        "would revert CurveUnreadable",
    );
  }
  return { strategy, lookup, hash: keccak256(curve) };
}

/** eth_call returning the raw return data, or undefined when the call reverts (like a failed low-level staticcall). */
async function rawCall(provider: Provider, to: string, data: string): Promise<string | undefined> {
  try {
    return await provider.call({ to, data });
  } catch (e) {
    if (isRevert(e)) return undefined;
    throw e;
  }
}

/**
 * hre.ethers.provider surfaces a revert as hardhat's ProviderError (JSON-RPC code 3 "execution reverted", or the
 * in-process network's "VM Exception ... reverted"), a plain ethers provider as CALL_EXCEPTION. Anything else (a
 * network failure) is not a revert and must not read as "no strategy".
 */
function isRevert(e: unknown): boolean {
  if (isError(e, "CALL_EXCEPTION")) return true;
  const { code, message } = e as { code?: unknown; message?: unknown };
  return code === 3 || (typeof message === "string" && /revert/i.test(message));
}

/** The constructor reverts InvalidSource on these; checking first gives a readable error. */
async function preflightSource(provider: Provider, cfg: MarketConfig, name: string): Promise<void> {
  await requireCode(provider, cfg.source, `${name} source ${cfg.sourceName}`);
  const [index, valid]: [bigint, boolean] = await new Contract(cfg.source, SOURCE_ABI, provider).getCumulativeIndex();
  if (!valid || index < MIN_SOURCE_INDEX || index > MAX_INDEX) {
    throw new Error(
      `${name}: ${cfg.sourceName} reads index ${index} (valid=${valid}); RateUpDown needs a valid index in ` +
        `[${MIN_SOURCE_INDEX}, 2^160 - 1] and would reject it`,
    );
  }
}

function logPlan(
  hre: HardhatRuntimeEnvironment,
  spec: MarketSpec,
  cfg: MarketConfig,
  deployer: string,
  chainId: number,
): void {
  console.log(`\n🎲 ${spec.name} on ${hre.network.name} (chainId ${chainId}), deployer ${deployer}`);
  console.log(`   token:       ${cfg.token} (${cfg.symbol})`);
  console.log(`   rate source: ${cfg.source} (${cfg.sourceName})`);
  console.log(
    `   checkCurve:  ${cfg.checkCurve}${cfg.checkCurve ? ` (curve ${cfg.curveHash}, ${cfg.curveLookup})` : ""}`,
  );
  console.log(`   admin:       ${cfg.admin} (deployments/${hre.network.name}/Admin.json)`);
  console.log(
    `   fees:        ${FEE_BPS} bps of the losing pool -> Admin.PROTOCOL_MULTISIG(), read when fees are withdrawn ` +
      "(follows Admin rotations)",
  );
  console.log(`                currently ${cfg.feeRecipient}${cfg.feeRecipientNote}`);
  console.log(`   settings:    max ${units(MAX_PER_SIDE)}/side (all bets), min bet ${units(MIN_BET)} ${cfg.symbol}`);
  if (cfg.ownerEnv) {
    console.log(`   owner:       ${cfg.owner} (${cfg.ownerEnv})`);
  } else {
    const ownerEnv = chainId === 1 ? MAINNET_OWNER_ENV : DRY_RUN_OWNER_ENV;
    console.log(`   owner:       ${cfg.owner}`);
    console.log(`   ⚠️  ${ownerEnv} is not set: the market owner will be the DEPLOYER. Hand it to the multisig`);
    console.log("      (NEXT STEPS d).");
  }
}

/**
 * A reused record must hold the current build, or this run re-checks (and a dry run re-tests) an older contract. The
 * record's deployedBytecode comes from the artifact it was deployed from, so it compares directly with the current
 * artifact's (immutables are zeroed in both). Mainnet keeps its market regardless; a dry run fails.
 */
async function checkBuild(
  hre: HardhatRuntimeEnvironment,
  spec: MarketSpec,
  result: DeployResult,
  chainId: number,
): Promise<void> {
  const current = (await hre.deployments.getArtifact("RateUpDown")).deployedBytecode.toLowerCase();
  const recorded = (result.deployedBytecode ?? "").toLowerCase();
  if (recorded === current) return;
  const what =
    recorded !== "" && stripMetadata(recorded) === stripMetadata(current)
      ? "was built from an older RateUpDown source (same code; only the metadata hash differs: comments or paths)"
      : "is NOT the current RateUpDown build (its code differs)";
  const record = `deployments/${hre.network.name}/${spec.name}.json`;
  if (chainId === 1) {
    console.log(
      `   ⚠️  The market in ${record} ${what}. It stays: a live market is never replaced. Verify it from the ` +
        `record's own solcInput (deployments/mainnet/solcInputs/${result.solcInputHash ?? "<hash>"}.json), not ` +
        "from the current source.",
    );
    return;
  }
  throw new Error(
    `${spec.name}: the dry-run market in ${record} ${what}, so this run would not test the current build. Move ` +
      "that record aside and re-run to deploy it.",
  );
}

/** Drops solc's CBOR metadata, whose byte length is the code's last two bytes. */
function stripMetadata(code: string): string {
  const cut = (parseInt(code.slice(-4), 16) + 2) * 2;
  return Number.isNaN(cut) || cut >= code.length - 2 ? code : code.slice(0, -cut);
}

/**
 * Reads the market back and fails on any mismatch. Immutables must always match: a mismatch on a reused record means
 * it belongs to another config, which this script never replaces. Owner and settings can be changed by the owner
 * later, so on a reused record they only produce a warning. Returns the owner and any pending owner.
 */
async function checkDeployment(
  hre: HardhatRuntimeEnvironment,
  spec: MarketSpec,
  cfg: MarketConfig,
  result: DeployResult,
): Promise<OnChainState> {
  await requireCode(hre.ethers.provider, result.address, `${spec.name} record`);
  const m = await hre.ethers.getContractAt(result.abi, result.address);
  const fresh = result.newlyDeployed;
  const failures: string[] = [];
  const warnings: string[] = [];
  const check = (label: string, actual: unknown, expected: unknown, strict: boolean) => {
    const norm = (v: unknown) => (typeof v === "string" ? v.toLowerCase() : String(v));
    if (norm(actual) === norm(expected)) return;
    (strict ? failures : warnings).push(`${label}: on-chain ${String(actual)}, expected ${String(expected)}`);
  };

  check("TOKEN", await m.TOKEN(), cfg.token, true);
  check("SOURCE", await m.SOURCE(), cfg.source, true);
  check("CHECK_CURVE", await m.CHECK_CURVE(), cfg.checkCurve, true);
  check("FEE_BPS", await m.FEE_BPS(), FEE_BPS, true);
  // A reused record from before fees followed Admin has a fixed TREASURY() instead; its own ABI says which.
  if (result.abi.some((f: { name?: string }) => f.name === "ADMIN")) {
    check("ADMIN", await m.ADMIN(), cfg.admin, true);
  } else {
    failures.push("no ADMIN(): built with the old fixed-TREASURY constructor, so its fees ignore Admin rotations");
  }
  check("AAVE_POOL", await m.AAVE_POOL(), cfg.checkCurve ? AaveV3Ethereum.POOL : ZeroAddress, true);
  check("AAVE_ASSET", await m.AAVE_ASSET(), cfg.checkCurve ? cfg.token : ZeroAddress, true);
  check("owner", await m.owner(), cfg.owner, fresh);
  check("maxPerSide", await m.maxPerSide(), MAX_PER_SIDE, fresh);
  check("minBet", await m.minBet(), MIN_BET, fresh);
  const curveHash: string = await m.curveHash();
  if (cfg.checkCurve) {
    if (curveHash === ZeroHash) failures.push("curveHash is zero although CHECK_CURVE is on");
    // Checkpoints move it whenever Aave retunes the curve, so a difference is not an error.
    else check("curveHash", curveHash, cfg.curveHash, false);
  } else {
    check("curveHash", curveHash, ZeroHash, true);
  }

  for (const w of warnings) console.log(`   ⚠️  ${w}`);
  if (failures.length > 0) {
    throw new Error(
      `${spec.name} at ${result.address} does not match the launch config:\n  - ${failures.join("\n  - ")}\n` +
        (fresh
          ? "Do NOT bet on it or add it to the keeper; find out why first."
          : "The record predates this config and skipIfAlreadyDeployed never replaces a market. Replacing one is " +
            `a deliberate manual step: wind it down, then move deployments/${hre.network.name}/${spec.name}.json aside.`),
    );
  }
  const owner = getAddress(await m.owner());
  const pendingOwner = getAddress(await m.pendingOwner());
  console.log(
    `✅ ${spec.name} at ${result.address} matches the launch config ` +
      `(paused=${await m.paused()}, open round ${await m.openRound()})`,
  );
  console.log(`   fees go to Admin.PROTOCOL_MULTISIG(), currently ${cfg.feeRecipient}${cfg.feeRecipientNote}`);
  return { owner, pendingOwner: pendingOwner === ZeroAddress ? undefined : pendingOwner };
}

/** What NEXT STEPS needs from the chain (a reused record's owner may differ from this run's config). */
interface OnChainState {
  owner: string;
  pendingOwner?: string;
}

function printNextSteps(
  hre: HardhatRuntimeEnvironment,
  spec: MarketSpec,
  cfg: MarketConfig,
  result: DeployResult,
  deployer: string,
  chainId: number,
  state: OnChainState,
): void {
  const { owner, pendingOwner } = state;
  const net = hre.network.name;
  const addr = result.address;
  const sym = cfg.symbol;
  const args = (result.args ?? []).map(a => String(a));
  const fq = "contracts/updown/RateUpDown.sol:RateUpDown";
  const block = result.receipt?.blockNumber;
  const lines = [
    "",
    `──────── ${spec.name}: NEXT STEPS (manual, run from packages/hardhat) ────────`,
    `Market: ${addr}, deployed in block ${block ?? "unknown (see receipt.blockNumber in the record)"}`,
  ];

  lines.push("(a) Verify the source right away (it doubles as the bytecode-freshness check, tasks/lessons.md):");
  if (chainId === 31337) {
    lines.push("    local chain: nothing to verify.");
  } else if (cfg.checkCurve) {
    lines.push(`    npx hardhat verify --network ${net} --contract ${fq} ${addr} ${args.join(" ")}`);
  } else {
    // hardhat-verify encodes positional args as strings, and the string "false" encodes as bool true.
    const moduleArgs = (result.args ?? []).map(a => (typeof a === "boolean" ? String(a) : JSON.stringify(String(a))));
    lines.push(`    checkCurve is false, which positional args would encode as true; pass the args as a module:`);
    lines.push(`    echo 'module.exports = [${moduleArgs.join(", ")}];' > /tmp/${spec.name}.args.js`);
    lines.push(
      `    npx hardhat verify --network ${net} --contract ${fq} --constructor-args /tmp/${spec.name}.args.js ${addr}`,
    );
  }

  const ownerIsDeployer = owner.toLowerCase() === deployer.toLowerCase();
  lines.push(
    `(b) Courtesy bets: from any account, bet ${units(COURTESY_PER_SIDE)} ${sym} on each side of the open round (task below):`,
    `    pnpm run deploy updown --network ${net} --market ${spec.name} --action seed ` +
      `--amount ${units(COURTESY_PER_SIDE)}${chainId === 1 ? " --yes" : ""}`,
    "    They are ordinary bets: they count against maxPerSide and are paid like any other. A round with nothing on",
    "    one side refunds everyone, so place them on every round (by hand for now; the keeper does not bet).",
  );
  if (chainId === 1 && spec.name === RATE_UPDOWN_MARKETS.USDT.name) {
    lines.push("    USDT: approve() reverts on a non-zero allowance, so approve(market, 0) first if one is left over.");
  }

  const missedHours = [
    "    A missed hourly checkpoint never refunds a round: its hours take the average rate across the gap.",
    "    A round settles once a checkpoint at or after its end is recorded (any poke, bet or claim inside a window).",
  ];
  if (chainId === 31337) {
    lines.push(
      "(c) Keeper: none on a local chain. Call poke() yourself: it never reverts, records the hour's checkpoint in the",
      "    first 20 minutes of each hour, and settles a round that is due. Bets, claims and settle(T) record it too.",
      ...missedHours,
    );
  } else if (chainId === 1) {
    lines.push(
      '(c) Keeper (packages/lambdas/keeper; checklist: TODO.md, "RateUpDown upkeep (rate_updown.ts): go-live"):',
      "    - add the market address to RATE_UPDOWN_MARKETS.mainnet in packages/lambdas/keeper/constants.ts, with a",
      `      comment naming ${spec.name}, and redeploy the keeper. Or set, on the prod function or in its secret,`,
      `      KEEPER_RATE_UPDOWN_MARKETS=mainnet:${addr}`,
      "      which REPLACES the whole list, so name every live market in it.",
      "    - make sure the upkeep runs on mainnet: mainnet must be in KEEPER_RATE_UPDOWN_CHAINS, or in KEEPER_CHAINS",
      "      when that is unset (code default base,sepolia). Otherwise nothing pokes the market, and the only signal is",
      "      a Slack error each run.",
      "    The keeper runs every 15 minutes and calls poke() when the hour's checkpoint is due on a live round or on",
      "    one waiting for its closing checkpoint, or a round is due for settlement. Anyone can call poke() too, and",
      "    bets, claims, settle and withdrawFees record the hour's checkpoint, so the market heals itself between",
      "    keeper runs. Without the keeper, quiet hours go unrecorded (their hours share the gap's average rate, and",
      "    whoever records alone can sway close rounds) and due rounds wait until someone claims or pokes.",
      ...missedHours,
    );
  } else {
    lines.push(
      "(c) Keeper: change nothing committed. To try the keeper against this dry-run market, set",
      `    KEEPER_RATE_UPDOWN_MARKETS=${net}:${addr}`,
      `    on the DEV keeper only (contract writes are off there; ${net} must be in its KEEPER_RATE_UPDOWN_CHAINS or`,
      '    KEEPER_CHAINS), per TODO.md "Dry run in dev first". Or call poke() yourself: bets, claims and settle(T)',
      "    record the hour's checkpoint too.",
      ...missedHours,
    );
  }

  if (pendingOwner) {
    lines.push(
      `(d) Ownership: the owner is ${owner}; a transfer to ${pendingOwner} is pending until it calls`,
      `    ${spec.name}.acceptOwnership() (Ownable2Step).`,
    );
  } else if (!ownerIsDeployer) {
    lines.push(`(d) Ownership: the owner is ${owner}; nothing to transfer if that is the multisig.`);
  } else {
    lines.push(
      `(d) Ownership: the owner is the deployer ${owner}. Hand it to the final multisig:`,
      `    ${spec.name}.transferOwnership(<multisig>) from the deployer, then ${spec.name}.acceptOwnership() called`,
      "    BY the multisig (a Safe transaction to the market). Ownable2Step: nothing moves until the multisig accepts.",
      "    The owner holds no funds; it can pause betting and change maxPerSide and minBet.",
    );
  }

  if (chainId === 1) {
    const solcInput = `deployments/mainnet/solcInputs/${result.solcInputHash ?? "<solcInputHash>"}.json`;
    lines.push(
      "(e) Commit together, in one PR to dev, right away (the deploy task also rewrote",
      "    packages/nextjs/contracts/deployedContracts.ts):",
      `    - deployments/mainnet/${spec.name}.json: required. It is what stops a later run, from any checkout, from`,
      "      deploying a second market, and generateTsAbis rebuilds deployedContracts.ts from it.",
      `    - ${solcInput}`,
      "      (if git shows it as new): the record's compiler input.",
      `    - only the new chain-1 ${spec.name} entry of deployedContracts.ts; leave the rest of its churn out.`,
      `    - packages/nextjs/utils/rateUpDown/markets.ts: set deployBlock: { 1: ${block ?? "<block>"}n } on the ` +
        `${spec.name} entry.`,
      "      Required: /bet lists a market only once its deploy block is known, and is not advertised until one is.",
      "",
    );
  } else {
    lines.push(
      "(e) Dry run: commit none of it. Leave out the deployments/" +
        `${net} records (${spec.name}, ${DRY_RUN_SOURCE}, solcInputs)`,
      "    and the regenerated deployedContracts.ts: a committed entry would list a kUSD market on a constant mock",
      "    index as a USDC/USDT market on /bet.",
      chainId === 31337
        ? "    A local /bet lists it from block 0 with no markets.ts change."
        : `    To see it on a local /bet, set deployBlock: { ${chainId}: ${block ?? "<block>"}n } in ` +
            "packages/nextjs/utils/rateUpDown/markets.ts locally; do not commit that either.",
      "",
    );
  }
  console.log(lines.join("\n"));
}

/**
 * The address in env var `name`, or undefined when unset. With `checksummed`, an all-lowercase or all-uppercase value
 * (which carries no EIP-55 checksum, so a typo passes isAddress) is refused: the mainnet one sets the market owner.
 */
function envAddress(name: string, checksummed = false): string | undefined {
  const raw = process.env[name]?.trim();
  if (!raw) return undefined;
  if (!isAddress(raw)) throw new Error(`${name}=${raw} is not a valid address`);
  const address = getAddress(raw);
  if (checksummed && raw !== address) {
    throw new Error(`${name}=${raw} must be in its checksummed (EIP-55) form, ${address}, so a typo cannot slip by`);
  }
  if (address === ZeroAddress) throw new Error(`${name} must not be the zero address`);
  return address;
}

async function requireCode(provider: Provider, address: string, label: string): Promise<void> {
  if ((await provider.getCode(address)) === "0x") {
    throw new Error(`${label} ${address} has no code on this chain (wrong network, or a stale deployments record?)`);
  }
}

function units(amount: bigint): string {
  return formatUnits(amount, Number(TOKEN_DECIMALS));
}
