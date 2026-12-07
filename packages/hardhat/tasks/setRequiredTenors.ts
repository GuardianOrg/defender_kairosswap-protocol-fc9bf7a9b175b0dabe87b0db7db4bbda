import { task, types } from "hardhat/config";
import { HardhatRuntimeEnvironment } from "hardhat/types";

const isAddress = (s: string): boolean => /^0x[a-fA-F0-9]{40}$/.test(s);

async function resolveRef(hre: HardhatRuntimeEnvironment, ref: string): Promise<string> {
  if (isAddress(ref)) return ref;
  try {
    const dep = await hre.deployments.get(ref);
    return dep.address;
  } catch {
    throw new Error(
      `--wrappers entry "${ref}" is not a 0x-address and no hardhat-deploy artifact with that name exists on ${hre.network.name}`,
    );
  }
}

function parseList(raw: string, label: string): string[] {
  const items = raw
    .split(",")
    .map(s => s.trim())
    .filter(Boolean);
  if (items.length === 0) throw new Error(`--${label} must list at least one entry`);
  return items;
}

// Sets the required-tenor coverage set on UpgradableTenorRateOracle wrappers. The set only
// widens the wrapper's downstream health probe (construction / queue / activate / this call):
// each listed tenor must read valid on the live downstream or the call reverts. It is NOT a
// createMarket gate, but prodMarkets.config.ts records it as a go-live precondition for every
// tenor a market reads through the wrapper — otherwise a future downstream swap is only
// health-checked at `defaultTenorSeconds`. Owner-only, immediate (no timelock), idempotent.
task("set-required-tenors", "Set requiredTenors on UpgradableTenorRateOracle wrappers (owner-only, no timelock)")
  .addParam(
    "wrappers",
    "Comma-separated wrapper refs (hardhat-deploy artifact names or 0x-addresses), e.g. " +
      "UpgradableTenorRateOracle_aave_v3_usdc_borrow,UpgradableTenorRateOracle_aave_v3_usdc_borrow_raw",
    undefined,
    types.string,
  )
  .addParam("tenorDays", "Comma-separated tenors in days, e.g. 30 or 30,60,90", undefined, types.string)
  .addFlag("dryRun", "Print intended calls without sending transactions")
  .setAction(async ({ wrappers, tenorDays, dryRun }, hre) => {
    const { deployer } = await hre.getNamedAccounts();
    const chainId = Number(await hre.getChainId());
    console.log(`🌐 Network: ${hre.network.name} (chainId ${chainId})`);
    console.log(`👤 Deployer: ${deployer}`);

    const tenors = parseList(tenorDays, "tenor-days").map(d => {
      const n = Number(d);
      if (!Number.isInteger(n) || n <= 0) throw new Error(`--tenor-days entry "${d}" must be a positive integer`);
      return BigInt(n) * 86_400n;
    });
    console.log(`⏱  Tenors:   ${tenors.map(t => `${t / 86_400n}d (${t}s)`).join(", ")}`);
    const wanted = tenors.map(String).join(",");

    for (const ref of parseList(wrappers, "wrappers")) {
      const addr = await resolveRef(hre, ref);
      const wrapper = await hre.ethers.getContractAt("UpgradableTenorRateOracle", addr);
      const owner: string = await wrapper.owner();
      const count: bigint = await wrapper.requiredTenorsCount();
      const current: bigint[] = [];
      for (let i = 0n; i < count; i++) current.push(await wrapper.requiredTenors(i));
      console.log(`\n🔧 ${ref}${isAddress(ref) ? "" : ` → ${addr}`}`);
      console.log(`   owner:           ${owner}`);
      console.log(`   requiredTenors:  [${current.map(t => `${t / 86_400n}d`).join(", ")}]`);

      if (owner.toLowerCase() !== deployer.toLowerCase()) {
        const msg = `Deployer ${deployer} is not the owner of ${addr} (${owner}) — setRequiredTenors would revert`;
        if (!dryRun) throw new Error(msg);
        console.log(`   ⚠️  ${msg}`);
      }
      if (current.map(String).join(",") === wanted) {
        console.log(`   ✅ already set — nothing to do`);
        continue;
      }
      for (const t of tenors) {
        const [rate, isValid]: [bigint, boolean] = await wrapper.getRateByTenor(t);
        console.log(`   probe ${t / 86_400n}d: rate=${rate} isValid=${isValid}`);
        if (!isValid) throw new Error(`${addr} reads !isValid at ${t}s — setRequiredTenors would revert`);
      }
      if (dryRun) {
        console.log(`   🟡 DRY RUN — would call setRequiredTenors([${tenors.join(", ")}])`);
        continue;
      }
      console.log(`   📤 Sending setRequiredTenors([${tenors.join(", ")}])…`);
      const tx = await wrapper.setRequiredTenors(tenors);
      console.log(`   tx: ${tx.hash}`);
      const rcpt = await tx.wait();
      console.log(`   mined in block ${rcpt?.blockNumber}`);
      const after: bigint = await wrapper.requiredTenorsCount();
      console.log(`   ✅ requiredTenorsCount = ${after}`);
    }
  });
