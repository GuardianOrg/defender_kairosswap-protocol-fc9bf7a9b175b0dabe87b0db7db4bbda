import { HardhatRuntimeEnvironment } from "hardhat/types";
import { DeployFunction } from "hardhat-deploy/types";

/** ERC-1967 implementation slot: bytes32(uint256(keccak256("eip1967.proxy.implementation")) - 1). */
const ERC1967_IMPL_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";

/**
 * Entry points KairosMarketAdapter hard-depends on. `withdrawCollateralWithValuation` carries every
 * deallocate; `supplyCollateral` must return (sharesMinted, positionValue), which allocate
 * destructures — against an implementation that returns nothing, the ABI decoder reverts on the
 * empty returndata. So an adapter built against a pre-upgrade SwapCore fails at BOTH allocate and
 * deallocate, not just on exit.
 */
const REQUIRED_FUNCTIONS = ["withdrawCollateralWithValuation"] as const;

/**
 * Refuses to deploy the factory against a SwapCore implementation that predates the adapter's
 * entry points.
 *
 * Why this guard exists: SwapCore upgrades run through SwapStoreGovernor's 3-day timelock, so if
 * the factory ships first there is no quick fix — every adapter minted in the gap is inert until
 * the implementation swap activates. The failure is fail-closed (no funds can enter a market
 * through a broken adapter), but it is a live-ops incident that costs days, and the deployment
 * record is git-tracked, so a stale factory address outlives the mistake.
 *
 * The record saved as "SwapCore" is the SwapStore (the protocol address); the logic sits behind its
 * ERC-1967 slot, so the selector has to be looked for in the implementation's code, not the
 * store's. Selector presence is a heuristic — it cannot prove the function behaves — but the case
 * this guards against is the function being absent entirely, which it detects exactly.
 */
async function requireSwapCoreSupportsAdapterEntries(hre: HardhatRuntimeEnvironment, storeAddress: string) {
  const { ethers } = hre;
  const iface = (await ethers.getContractAt("SwapCore", storeAddress)).interface;

  const slot = await ethers.provider.getStorage(storeAddress, ERC1967_IMPL_SLOT);
  const implFromSlot = ethers.getAddress("0x" + slot.slice(-40));
  // A non-proxy deployment (local fixtures, mocks) leaves the slot empty — check the store itself.
  const target = implFromSlot === ethers.ZeroAddress ? storeAddress : implFromSlot;

  const code = await ethers.provider.getCode(target);
  if (code === "0x") {
    throw new Error(`SwapCore logic at ${target} has no code — refusing to deploy KairosMarketAdapterFactory.`);
  }

  const missing = REQUIRED_FUNCTIONS.filter(name => {
    const selector = iface.getFunction(name)!.selector.slice(2);
    return !code.includes(selector);
  });

  if (missing.length > 0) {
    throw new Error(
      `SwapCore implementation at ${target} is missing ${missing.join(", ")}. ` +
        `KairosMarketAdapter calls these on every allocate/deallocate, so adapters created from this ` +
        `factory would be inert. Activate the SwapCore upgrade (SwapStoreGovernor, 3-day timelock) ` +
        `first, then deploy the factory.`,
    );
  }
}

/**
 * Deploys the KairosMarketAdapterFactory contract
 *
 * This factory creates KairosMarketAdapter instances that allow
 * Morpho Vault V2 to allocate funds to Kairos IRS markets.
 *
 * @param hre HardhatRuntimeEnvironment object.
 */
const deployKairosAdapterFactory: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const { deploy, get } = hre.deployments;

  // Get the deployed SwapCore contract address (the SwapStore — the protocol address)
  const swapCore = await get("SwapCore");

  await requireSwapCoreSupportsAdapterEntries(hre, swapCore.address);

  await deploy("KairosMarketAdapterFactory", {
    from: deployer,
    args: [swapCore.address],
    log: true,
    autoMine: true,
    waitConfirmations: 1,
  });

  console.log("✅ Deployed KairosMarketAdapterFactory");
};

export default deployKairosAdapterFactory;

deployKairosAdapterFactory.tags = ["KairosAdapterFactory"];
deployKairosAdapterFactory.dependencies = ["SwapCore"];
