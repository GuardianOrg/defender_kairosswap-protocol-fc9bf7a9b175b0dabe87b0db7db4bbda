import { task, types } from "hardhat/config";
import { HardhatRuntimeEnvironment } from "hardhat/types";

const isAddress = (s: string): boolean => /^0x[a-fA-F0-9]{40}$/.test(s);

// Canonical (Circle-issued) USDC per chain. Any other token must be passed as a 0x-address.
const USDC_BY_CHAIN: Record<number, string> = {
  1: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
  8453: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
};

function resolveToken(chainId: number, ref: string): string {
  if (isAddress(ref)) return ref;
  if (ref.toUpperCase() === "USDC") {
    const addr = USDC_BY_CHAIN[chainId];
    if (!addr) throw new Error(`No canonical USDC known for chainId ${chainId} — pass --token <0x-address>`);
    return addr;
  }
  throw new Error(`--token must be "USDC" or a 0x-address, got "${ref}"`);
}

const fmtWhen = (ts: bigint) => new Date(Number(ts) * 1000).toISOString();

// Sets Admin's market creation fee. Admin enforces a two-step, FEE_RATE_TIMELOCK (3 days) flow:
// queueMarketCreationFee(token, amount) then activateMarketCreationFee(). This task is a state
// machine over that flow — run it once to queue, run it again after the timelock to activate.
// Idempotent: a matching live fee is a no-op, a matching pending fee that is not yet due just
// reports the remaining wait. Disabling is a separate, immediate call: `disable-market-fee`.
task("set-market-fee", "Queue, then (after the 3-day timelock) activate Admin's market creation fee")
  .addParam("amount", 'Fee in whole token units, e.g. "100" for 100 USDC', undefined, types.string)
  .addOptionalParam("token", '"USDC" (canonical per chain) or a 0x-address', "USDC", types.string)
  .addFlag("dryRun", "Print the intended call without sending a transaction")
  .setAction(async ({ amount, token, dryRun }: { amount: string; token: string; dryRun: boolean }, hre) => {
    await run(hre, amount, token, dryRun);
  });

async function run(hre: HardhatRuntimeEnvironment, amountHuman: string, tokenRef: string, dryRun: boolean) {
  const { deployer } = await hre.getNamedAccounts();
  const chainId = Number(await hre.getChainId());
  console.log(`🌐 Network: ${hre.network.name} (chainId ${chainId})`);
  console.log(`👤 Deployer: ${deployer}`);

  const tokenAddr = resolveToken(chainId, tokenRef);
  const erc20 = await hre.ethers.getContractAt("IERC20Metadata", tokenAddr);
  const [symbol, decimals] = await Promise.all([erc20.symbol(), erc20.decimals()]);
  const amount = hre.ethers.parseUnits(amountHuman, decimals);
  if (amount <= 0n) throw new Error("--amount must be > 0 (use disable-market-fee to turn the fee off)");
  const fmt = (v: bigint) => `${hre.ethers.formatUnits(v, decimals)} ${symbol}`;

  const adminDep = await hre.deployments.get("Admin");
  const admin = await hre.ethers.getContractAt("Admin", adminDep.address);
  const [owner, multisig, liveToken, liveAmount, pendingToken, pendingAmount, pendingAt, timelock] = await Promise.all([
    admin.owner(),
    admin.PROTOCOL_MULTISIG(),
    admin.CREATE_MARKET_FEE_TOKEN(),
    admin.CREATE_MARKET_FEE_AMOUNT(),
    admin.pendingCreateMarketFeeToken(),
    admin.pendingCreateMarketFeeAmount(),
    admin.pendingCreateMarketFeeActivationTime(),
    admin.FEE_RATE_TIMELOCK(),
  ]);

  console.log(`📋 Admin: ${adminDep.address}`);
  console.log(`   owner:     ${owner}`);
  console.log(`   multisig:  ${multisig} (fee recipient)`);
  console.log(`   live fee:  ${liveAmount.toString()} raw @ ${liveToken}`);
  if (pendingAt !== 0n) {
    console.log(`   pending:   ${pendingAmount.toString()} raw @ ${pendingToken}, activatable ${fmtWhen(pendingAt)}`);
  } else {
    console.log("   pending:   none");
  }
  console.log(`🎯 Target:   ${fmt(amount)} (${amount.toString()} raw @ ${tokenAddr})`);

  const sameToken = (a: string) => a.toLowerCase() === tokenAddr.toLowerCase();

  if (sameToken(liveToken) && liveAmount === amount) {
    console.log("✅ Live fee already matches — nothing to do");
    return;
  }

  const ownerOk = owner.toLowerCase() === deployer.toLowerCase();
  if (!ownerOk && !dryRun) {
    throw new Error(`Deployer ${deployer} is not Admin owner ${owner} — cannot change the market creation fee`);
  }
  if (!ownerOk) console.log(`⚠️  Deployer is not Admin owner ${owner}; a real run would fail`);

  const pendingMatches = pendingAt !== 0n && sameToken(pendingToken) && pendingAmount === amount;
  const now = BigInt(Math.floor(Date.now() / 1000));

  if (pendingMatches && now < pendingAt) {
    const remaining = Number(pendingAt - now);
    console.log(
      `⏳ Matching fee is queued; timelock elapses ${fmtWhen(pendingAt)} (~${(remaining / 3600).toFixed(1)}h). Re-run then.`,
    );
    return;
  }

  if (pendingMatches) {
    if (dryRun) {
      console.log("🟡 DRY RUN — would call admin.activateMarketCreationFee()");
      return;
    }
    console.log("📤 Sending activateMarketCreationFee()…");
    const tx = await admin.activateMarketCreationFee();
    console.log(`   tx: ${tx.hash}`);
    const rcpt = await tx.wait();
    console.log(`   mined in block ${rcpt?.blockNumber}`);
    const [tokenAfter, amountAfter] = await Promise.all([
      admin.CREATE_MARKET_FEE_TOKEN(),
      admin.CREATE_MARKET_FEE_AMOUNT(),
    ]);
    console.log(`✅ Fee live: ${fmt(amountAfter)} @ ${tokenAfter}`);
    return;
  }

  if (multisig === hre.ethers.ZeroAddress)
    throw new Error("PROTOCOL_MULTISIG is unset — Admin.queueMarketCreationFee would revert");
  if (pendingAt !== 0n) console.log("⚠️  A different fee is pending; queueing replaces it and restarts the timelock");
  if (dryRun) {
    console.log(`🟡 DRY RUN — would call admin.queueMarketCreationFee(${tokenAddr}, ${amount.toString()})`);
    return;
  }
  console.log(`📤 Sending queueMarketCreationFee(${tokenAddr}, ${amount.toString()})…`);
  const tx = await admin.queueMarketCreationFee(tokenAddr, amount);
  console.log(`   tx: ${tx.hash}`);
  const rcpt = await tx.wait();
  console.log(`   mined in block ${rcpt?.blockNumber}`);
  const activateAt = await admin.pendingCreateMarketFeeActivationTime();
  console.log(
    `✅ Queued ${fmt(amount)}. Timelock ${Number(timelock) / 86400} days — re-run this task after ${fmtWhen(activateAt)} to activate.`,
  );
}
