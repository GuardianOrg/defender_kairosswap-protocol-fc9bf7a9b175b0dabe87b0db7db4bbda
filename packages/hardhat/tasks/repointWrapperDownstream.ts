import { task, types } from "hardhat/config";
import { HardhatRuntimeEnvironment } from "hardhat/types";

const isAddress = (s: string): boolean => /^0x[a-fA-F0-9]{40}$/.test(s);

async function resolveRef(hre: HardhatRuntimeEnvironment, ref: string, label: string): Promise<string> {
  if (isAddress(ref)) return ref;
  try {
    const dep = await hre.deployments.get(ref);
    return dep.address;
  } catch {
    throw new Error(
      `--${label} "${ref}" is not a 0x-address and no hardhat-deploy artifact with that name exists on ${hre.network.name}`,
    );
  }
}

function parseRefList(raw: string, label: string): string[] {
  const items = raw
    .split(",")
    .map(s => s.trim())
    .filter(Boolean);
  if (items.length === 0) throw new Error(`--${label} must list at least one wrapper (name or 0x-address)`);
  return items;
}

type Action = "queue" | "activate" | "cancel" | "engage-cutoff" | "release-cutoff";
const ACTIONS: Action[] = ["queue", "activate", "cancel", "engage-cutoff", "release-cutoff"];

const RING_ABI = ["function baseRateRing() view returns (address)"];

/** The base-rate ring an oracle resolves to, or null when it advertises none. */
async function ringOf(hre: HardhatRuntimeEnvironment, addr: string): Promise<string | null> {
  try {
    const ring: string = await new hre.ethers.Contract(addr, RING_ABI, hre.ethers.provider).baseRateRing();
    return ring && ring !== hre.ethers.ZeroAddress ? ring.toLowerCase() : null;
  } catch {
    return null;
  }
}

// Timelocked downstream re-pointing for any BaseUpgradableOracleWrapper (sided premium
// wrappers, tenor wrappers). `queue` starts the 3-day DOWNSTREAM_TIMELOCK; `activate`
// applies it after the delay (re-validates the new downstream's health); `cancel`
// drops a pending change. Owner-only — the deployer EOA must own the wrappers.
//
// `engage-cutoff` / `release-cutoff` toggle the instant emergency cutoff. They exist here for
// the base-ring retarget bracket: a market pair's fixed and floating base wrappers must never
// spend a block reading different rings (H-02), and an EOA cannot activate two wrappers
// atomically — so engage on both, activate both, release both. See tasks/README.md
// "Retargeting a base-rate ring pair".
task("repoint-wrapper-downstream", "Queue/activate/cancel a timelocked downstream pointer change on oracle wrappers")
  .addParam(
    "wrappers",
    "Comma-separated wrapper refs (hardhat-deploy artifact names or 0x-addresses), e.g. " +
      "UpgradableSidedPremiumOracle_aave_v3_usdc_borrow_30d_up,..._lo",
    undefined,
    types.string,
  )
  .addOptionalParam("action", `${ACTIONS.join(" | ")} (default: queue)`, "queue", types.string)
  .addOptionalParam(
    "downstream",
    "New downstream oracle(s) (names or 0x-addresses). Required for --action queue. One value applies to " +
      "every wrapper; a comma-separated list is matched to --wrappers positionally (e.g. the compounded " +
      "ring for the fixed wrapper, its raw twin for the _raw wrapper).",
    undefined,
    types.string,
  )
  .addFlag("dryRun", "Print intended calls without sending transactions")
  .setAction(async ({ wrappers, action, downstream, dryRun }, hre) => {
    const act = String(action).toLowerCase() as Action;
    if (!ACTIONS.includes(act)) {
      throw new Error(`--action must be one of ${ACTIONS.join("|")} (got "${action}")`);
    }

    const { deployer } = await hre.getNamedAccounts();
    const chainId = Number(await hre.getChainId());
    console.log(`🌐 Network: ${hre.network.name} (chainId ${chainId})`);
    console.log(`👤 Deployer: ${deployer}`);
    console.log(`🎬 Action:   ${act}`);

    const wrapperRefs = parseRefList(wrappers, "wrappers");
    const wrapperAddrs = await Promise.all(wrapperRefs.map(r => resolveRef(hre, r, "wrappers")));

    // Per-wrapper downstream: a single value fans out; a list must line up with --wrappers.
    let downstreamAddrs: string[] = [];
    if (act === "queue") {
      if (!downstream) throw new Error("--downstream is required for --action queue");
      const refs = parseRefList(downstream, "downstream");
      if (refs.length !== 1 && refs.length !== wrapperRefs.length) {
        throw new Error(
          `--downstream lists ${refs.length} oracle(s) but --wrappers lists ${wrapperRefs.length}; give one downstream for all, or one per wrapper in the same order`,
        );
      }
      const addrs = await Promise.all(refs.map(r => resolveRef(hre, r, "downstream")));
      downstreamAddrs = refs.length === 1 ? wrapperRefs.map(() => addrs[0]) : addrs;
      refs.forEach((r, i) =>
        console.log(
          `🔗 New downstream${refs.length > 1 ? ` [${i}]` : ""}: ${addrs[i]}${isAddress(r) ? "" : ` (resolved from "${r}")`}`,
        ),
      );
      // Base-ring pairs must move together (H-02). When the candidates resolve to a ring, every
      // wrapper in this run must land on the SAME ring — a lone wrapper (its pair queued in a
      // separate run) or a mixed list is exactly the split the runbook exists to prevent.
      const rings = await Promise.all(downstreamAddrs.map(a => ringOf(hre, a)));
      const distinct = new Set(rings.filter((r): r is string => r !== null));
      if (distinct.size > 1) {
        throw new Error(
          `the candidates resolve to ${distinct.size} different base-rate rings (${[...distinct].join(", ")}); ` +
            `a market pair's fixed and floating wrappers must be moved onto ONE ring in the same run`,
        );
      }
      if (distinct.size === 1 && wrapperRefs.length === 1) {
        console.log(
          `⚠️  ring-backed candidate but only ONE wrapper listed — its pair (the other side's wrapper) must be ` +
            `queued onto the same ring pair and activated in the same cutoff bracket, or new markets fail E615.`,
        );
      }
    }

    for (let i = 0; i < wrapperAddrs.length; i++) {
      const ref = wrapperRefs[i];
      const addr = wrapperAddrs[i];
      const wrapper = await hre.ethers.getContractAt("UpgradableSidedPremiumOracle", addr);
      console.log(`\n📦 ${ref} @ ${addr}`);

      const owner: string = await wrapper.owner();
      if (owner.toLowerCase() !== deployer.toLowerCase()) {
        throw new Error(`Deployer ${deployer} is not wrapper owner ${owner} — cannot ${act}`);
      }

      const current: string = await wrapper.downstream();
      const pending: string = await wrapper.pendingDownstream();
      const activation: bigint = await wrapper.pendingDownstreamActivation();
      console.log(`   current downstream: ${current}`);
      if (activation !== 0n) {
        console.log(
          `   pending:            ${pending} (activates ${new Date(Number(activation) * 1000).toISOString()})`,
        );
      }

      if (act === "queue") {
        const downstreamAddr = downstreamAddrs[i];
        if (current.toLowerCase() === downstreamAddr.toLowerCase()) {
          console.log("   ✅ already points at the requested downstream — skipping");
          continue;
        }
        if (activation !== 0n) {
          throw new Error(
            `   a downstream change is already pending (${pending}); cancel it first or wait to activate`,
          );
        }
        if (dryRun) {
          console.log(`   🟡 DRY RUN — would queueDownstream(${downstreamAddr})`);
          continue;
        }
        const tx = await wrapper.queueDownstream(downstreamAddr);
        console.log(`   📤 queueDownstream tx: ${tx.hash}`);
        const rcpt = await tx.wait();
        const newActivation: bigint = await wrapper.pendingDownstreamActivation();
        console.log(
          `   ✅ queued in block ${rcpt?.blockNumber} — activate after ${new Date(Number(newActivation) * 1000).toISOString()}`,
        );
      } else if (act === "activate") {
        if (activation === 0n) {
          console.log("   ⚠️  no pending downstream change — skipping");
          continue;
        }
        const now = BigInt(Math.floor(Date.now() / 1000));
        if (now < activation) {
          throw new Error(`   timelock not elapsed: activates at ${new Date(Number(activation) * 1000).toISOString()}`);
        }
        if (dryRun) {
          console.log(`   🟡 DRY RUN — would activateDownstream() → ${pending}`);
          continue;
        }
        const tx = await wrapper.activateDownstream();
        console.log(`   📤 activateDownstream tx: ${tx.hash}`);
        const rcpt = await tx.wait();
        console.log(`   ✅ activated in block ${rcpt?.blockNumber} — downstream now ${await wrapper.downstream()}`);
      } else if (act === "cancel") {
        if (activation === 0n) {
          console.log("   ⚠️  no pending downstream change — skipping");
          continue;
        }
        if (dryRun) {
          console.log(`   🟡 DRY RUN — would cancelPendingDownstream() (drops ${pending})`);
          continue;
        }
        const tx = await wrapper.cancelPendingDownstream();
        console.log(`   📤 cancelPendingDownstream tx: ${tx.hash}`);
        const rcpt = await tx.wait();
        console.log(`   ✅ cancelled in block ${rcpt?.blockNumber}`);
      } else {
        // engage-cutoff / release-cutoff
        const engaged: boolean = await wrapper.emergencyCutoff();
        const wantEngaged = act === "engage-cutoff";
        if (engaged === wantEngaged) {
          console.log(`   ✅ cutoff already ${engaged ? "engaged" : "released"} — skipping`);
          continue;
        }
        if (dryRun) {
          console.log(`   🟡 DRY RUN — would ${wantEngaged ? "engageEmergencyCutoff()" : "releaseEmergencyCutoff()"}`);
          continue;
        }
        const tx = wantEngaged ? await wrapper.engageEmergencyCutoff() : await wrapper.releaseEmergencyCutoff();
        console.log(`   📤 ${wantEngaged ? "engageEmergencyCutoff" : "releaseEmergencyCutoff"} tx: ${tx.hash}`);
        const rcpt = await tx.wait();
        console.log(`   ✅ cutoff ${wantEngaged ? "engaged" : "released"} in block ${rcpt?.blockNumber}`);
      }
    }
  });
