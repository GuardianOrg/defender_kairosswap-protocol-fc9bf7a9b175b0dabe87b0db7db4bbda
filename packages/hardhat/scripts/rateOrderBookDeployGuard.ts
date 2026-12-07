import { HardhatRuntimeEnvironment } from "hardhat/types";
import { Deployment } from "hardhat-deploy/types";

/** Live chains whose deployed books (and their index sources) a re-run keeps: Base and Sepolia. */
const LIVE_CHAIN_IDS = [8453, 11155111];

/**
 * The deployment `name` already has on a live chain (Base, Sepolia), which a re-run keeps. hardhat-deploy would otherwise redeploy
 * whenever the code, the compiler settings or the arguments differ, and point the record (and so the app)
 * at an empty contract while users' collateral stays in the old one.
 *
 * RATE_ORDER_BOOK_REPLACE (comma-separated deployment names) lets a run replace one on purpose: the old
 * record is kept as `<name>_replaced_<address prefix>` first, so its address is never lost, and undefined
 * is returned. Elsewhere (a local fork) nothing is kept and a re-run redeploys as usual.
 */
export async function keptOnLive(
  hre: HardhatRuntimeEnvironment,
  chainId: number,
  name: string,
): Promise<Deployment | undefined> {
  if (!LIVE_CHAIN_IDS.includes(chainId)) return undefined;
  const existing = await hre.deployments.getOrNull(name);
  if (!existing) return undefined;
  const replace = (process.env.RATE_ORDER_BOOK_REPLACE ?? "").split(",").map(s => s.trim());
  if (!replace.includes(name)) {
    console.log(
      `✅ ${name}: already deployed at ${existing.address}, kept (RATE_ORDER_BOOK_REPLACE=${name} replaces it)`,
    );
    return existing;
  }
  const archive = `${name}_replaced_${existing.address.slice(2, 10).toLowerCase()}`;
  await hre.deployments.save(archive, existing);
  console.log(`⚠️  ${name}: replacing ${existing.address}; the old record is kept as ${archive}`);
  return undefined;
}
