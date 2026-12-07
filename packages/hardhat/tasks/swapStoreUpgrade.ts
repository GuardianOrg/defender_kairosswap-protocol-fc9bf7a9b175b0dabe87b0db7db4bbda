import { task, types } from "hardhat/config";
import { HardhatRuntimeEnvironment } from "hardhat/types";

const fmtWhen = (ts: bigint) => new Date(Number(ts) * 1000).toISOString();
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const ADMIN_PROBE = ["function admin() view returns (address)"];

// Upgrades the SwapCore logic behind the live SwapStore (docs/UPGRADE_SAFETY.md). SwapStoreGovernor
// enforces queueImplementation -> IMPLEMENTATION_TIMELOCK (3 days) -> activateImplementation within
// ACTIVATION_WINDOW (14 days). This task is a state machine over that flow — run it once to queue,
// run it again after the timelock to activate. The candidate defaults to the SwapCoreImpl record
// (written by deploy/swapcore/06_deploy_swap_core.ts). When the deployer is not the governor owner
// (mainnet: the protocol Safe) it prints the call for the owner to submit instead of sending it.
task("swapstore-upgrade", "Queue, then (after the 3-day timelock) activate a new SwapCore implementation")
  .addOptionalParam("impl", "Candidate implementation (default: the SwapCoreImpl record)", undefined, types.string)
  .addFlag("cancel", "Cancel the pending implementation instead")
  .addFlag("dryRun", "Print the intended call without sending a transaction")
  .setAction(async ({ impl, cancel, dryRun }: { impl?: string; cancel: boolean; dryRun: boolean }, hre) => {
    await run(hre, impl, cancel, dryRun);
  });

async function run(hre: HardhatRuntimeEnvironment, implArg: string | undefined, cancel: boolean, dryRun: boolean) {
  const { deployer } = await hre.getNamedAccounts();
  const chainId = Number(await hre.getChainId());
  console.log(`🌐 Network: ${hre.network.name} (chainId ${chainId})`);
  console.log(`👤 Deployer: ${deployer}`);

  const governorDep = await hre.deployments.get("SwapStoreGovernor");
  const governor = await hre.ethers.getContractAt("SwapStoreGovernor", governorDep.address);
  const storeAddress: string = await governor.store();
  const store = await hre.ethers.getContractAt("SwapStore", storeAddress);
  const [owner, guardian, liveImpl, pendingImpl, pendingAt, generation, renounced, window] = await Promise.all([
    governor.owner(),
    governor.guardian(),
    store.kairosImplementation(),
    governor.pendingImplementation(),
    governor.pendingImplementationActivation(),
    governor.implementationGeneration(),
    governor.upgradabilityRenounced(),
    governor.ACTIVATION_WINDOW(),
  ]);

  console.log(`📋 SwapStoreGovernor: ${governorDep.address}`);
  console.log(`   store:      ${storeAddress}`);
  console.log(`   owner:      ${owner}`);
  console.log(`   guardian:   ${guardian}`);
  console.log(`   live impl:  ${liveImpl} (generation ${generation})`);
  if (pendingAt !== 0n) {
    console.log(`   pending:    ${pendingImpl}, activatable ${fmtWhen(pendingAt)} – ${fmtWhen(pendingAt + window)}`);
  } else {
    console.log("   pending:    none");
  }
  if (renounced) throw new Error("Upgradability is renounced — the implementation is frozen");

  const isOwner = same(owner, deployer);
  // Sends the call when the deployer may make it, else prints it for the owner (a Safe) to submit.
  const send = async (
    method: "queueImplementation" | "activateImplementation" | "cancelPendingImplementation",
    args: string[],
    allowed: boolean,
  ) => {
    const data = governor.interface.encodeFunctionData(method, args);
    if (dryRun || !allowed) {
      console.log(`🟡 ${dryRun ? "DRY RUN — would call" : `Deployer cannot call this; have ${owner} submit`}:`);
      console.log(`   ${method}(${args.join(", ")})`);
      console.log(`   to:   ${governorDep.address}`);
      console.log(`   data: ${data}`);
      return false;
    }
    console.log(`📤 Sending ${method}(${args.join(", ")})…`);
    const tx = await governor.getFunction(method)(...args);
    console.log(`   tx: ${tx.hash}`);
    const rcpt = await tx.wait();
    console.log(`   mined in block ${rcpt?.blockNumber}`);
    return true;
  };

  if (cancel) {
    if (pendingAt === 0n) {
      console.log("✅ Nothing pending — nothing to cancel");
      return;
    }
    if (await send("cancelPendingImplementation", [], isOwner || same(guardian, deployer))) {
      console.log(`✅ Cancelled ${pendingImpl}`);
    }
    return;
  }

  const candidate = implArg ?? (await hre.deployments.get("SwapCoreImpl")).address;
  console.log(`🎯 Candidate:  ${candidate}${implArg ? "" : " (SwapCoreImpl record)"}`);

  if (same(candidate, liveImpl)) {
    console.log("✅ Store already runs the candidate — nothing to do");
    return;
  }

  // The governor pins Admin at queue AND activate; fail here with a readable message instead.
  const [liveAdmin, candidateAdmin] = await Promise.all([
    new hre.ethers.Contract(liveImpl, ADMIN_PROBE, hre.ethers.provider).admin(),
    new hre.ethers.Contract(candidate, ADMIN_PROBE, hre.ethers.provider).admin(),
  ]);
  if (!same(liveAdmin, candidateAdmin)) {
    throw new Error(`Candidate admin ${candidateAdmin} != live admin ${liveAdmin} — the governor would revert`);
  }
  console.log(`   admin:      ${candidateAdmin} (matches live)`);

  const now = BigInt((await hre.ethers.provider.getBlock("latest"))!.timestamp);

  if (pendingAt !== 0n && same(pendingImpl, candidate)) {
    if (now < pendingAt) {
      const remaining = Number(pendingAt - now);
      console.log(
        `⏳ Candidate is queued; timelock elapses ${fmtWhen(pendingAt)} (~${(remaining / 3600).toFixed(1)}h). Re-run then.`,
      );
      return;
    }
    if (now > pendingAt + window) {
      throw new Error(
        `Activation window closed ${fmtWhen(pendingAt + window)} — re-run with --cancel, then queue again`,
      );
    }
    if (await send("activateImplementation", [], isOwner)) {
      const [implAfter, generationAfter] = await Promise.all([
        store.kairosImplementation(),
        governor.implementationGeneration(),
      ]);
      console.log(`✅ Store now runs ${implAfter} (generation ${generationAfter})`);
      console.log("   Re-run deploy/swapcore (--tags SwapCore) to refresh the SwapCore/SwapStore records.");
    }
    return;
  }

  if (pendingAt !== 0n) {
    throw new Error(`A different implementation (${pendingImpl}) is pending — re-run with --cancel first`);
  }
  if (await send("queueImplementation", [candidate], isOwner)) {
    const activateAt = await governor.pendingImplementationActivation();
    console.log(`✅ Queued ${candidate}. Re-run this task after ${fmtWhen(activateAt)} to activate.`);
  }
}
