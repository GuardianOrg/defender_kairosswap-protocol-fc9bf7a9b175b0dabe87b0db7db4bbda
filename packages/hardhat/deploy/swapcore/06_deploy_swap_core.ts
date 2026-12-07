import { HardhatRuntimeEnvironment } from "hardhat/types";
import { DeployFunction } from "hardhat-deploy/types";
import * as chains from "wagmi/chains";
import { planSwapStoreDeploy } from "../../scripts/swapStoreDeployGate";

// Comp Wrapped Ether Contract
// See https://docs.compound.finance/#networks
export const WETHContract: { [key: number]: `0x${string}` } = {
  [chains.mainnet.id]: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
  [chains.sepolia.id]: "0x2D5ee574e710219a521449679A4A7f2B43f046ad",
  [chains.base.id]: "0x4200000000000000000000000000000000000006",
  [chains.arbitrum.id]: "0x82af49447d8a07e3bd95bd0d56f35241523fbab1",
  [chains.optimism.id]: "0x4200000000000000000000000000000000000006",
  [chains.polygon.id]: "0x7ceB23fD6bC0adD59E62ac25578270cFf1b9f619",
  // use base for local forking
  [1337]: "0x4200000000000000000000000000000000000006",
  [31337]: "0x4200000000000000000000000000000000000006",
};

// const WETH_ADDRESS_MAINNET = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
// const WETH_ADDRESS_BASE = "0x4200000000000000000000000000000000000006";
// const USDC_ADDRESS_BASE = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";

/**
 * Deploys a contract named "SwapCore" using the deployer account and
 * constructor arguments set to the deployer address
 *
 * @param hre HardhatRuntimeEnvironment object.
 */
const deploySwapCore: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  /*
    On localhost, the deployer account is the one that comes with Hardhat, which is already funded.

    When deploying to live networks (e.g `yarn deploy --network sepolia`), the deployer account
    should have sufficient balance to pay for the gas fees for contract creation.

    You can generate a random account with `yarn generate` or `yarn account:import` to import your
    existing PK which will fill DEPLOYER_PRIVATE_KEY_ENCRYPTED in the .env file (then used on hardhat.config.ts)
    You can run the `yarn account` command to check your balance in every network.
  */
  const { deployer } = await hre.getNamedAccounts();
  const { deploy, get } = hre.deployments;
  const id = await hre.getChainId();
  const chainId = Number(id);
  console.log("🔍 Chain ID:", chainId);

  // Get the deployed library addresses
  const swapFormulas = await get("SwapFormulas");
  const utils = await get("Utils");
  const virtualShareLib = await get("VirtualShareLib");
  const rateIndexLib = await get("RateIndexLib");

  // Resolve USDC address for market creation fee (set via constructor)
  const USDC_ADDRESSES: { [key: number]: string } = {
    [chains.mainnet.id]: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
    [chains.sepolia.id]: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238",
    [chains.base.id]: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
    [chains.arbitrum.id]: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
    [chains.optimism.id]: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85",
    [chains.polygon.id]: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359",
  };

  let usdcAddress = USDC_ADDRESSES[chainId] ?? "";

  // For local networks, get MockERC20 address
  if (chainId === 31337 || chainId === 1337) {
    try {
      const mockUSDC = await get("MockERC20");
      usdcAddress = mockUSDC.address;
    } catch {
      console.log("⚠️ MockERC20 not found, deploying Admin without market creation fee");
    }
  }

  // Resolve multisig address (required by constructor when fees are set)
  const isLocal = chainId === 31337 || chainId === 1337;
  const multisigAddress = isLocal ? deployer : process.env.PROTOCOL_MULTISIG;

  const hasMarketFee = usdcAddress !== "" && !!multisigAddress;
  const marketFeeToken = hasMarketFee ? usdcAddress : hre.ethers.ZeroAddress;
  const marketFeeAmount = hasMarketFee ? hre.ethers.parseUnits("50", 6) : 0;
  const constructorMultisig = hasMarketFee ? multisigAddress : hre.ethers.ZeroAddress;

  // 1 confirmation on local (autoMine guarantees correctness); 3 on live networks
  // to guard against load-balanced RPC nonce drift. Using >1 on hardhat node
  // deadlocks since it only mines one auto-mine block per deploy.
  const waitConfirmations = isLocal ? 1 : 3;

  // Deploy Admin contract (market creation fee set via constructor, changes require timelock).
  // Once a live store exists its governor pins the Admin every implementation must bind to, so
  // the recorded Admin is reused as is: redeploying it whenever the constructor args drift (e.g.
  // PROTOCOL_MULTISIG in .env differs from the one it was built with) would bind the new
  // SwapCoreImpl to an Admin the governor rejects (AdminMismatch).
  const liveAdmin =
    !isLocal && (await hre.deployments.getOrNull("SwapStoreGovernor"))
      ? await hre.deployments.getOrNull("Admin")
      : null;
  if (liveAdmin) {
    console.log("🔒 Reusing the live store's Admin:", liveAdmin.address);
  } else {
    await deploy("Admin", {
      args: [constructorMultisig, 0, marketFeeToken, marketFeeAmount],
      from: deployer,
      log: true,
      autoMine: true,
      waitConfirmations,
      proxy: false, // Don't use proxy, only deploy if contract changed
    });
  }

  // Get the deployed Admin contract address
  const admin = await get("Admin");

  // Deploy the SwapCore LOGIC module with libraries linked. It is stateless: all storage
  // and all funds live in the SwapStore below, which delegatecalls into this implementation.
  await deploy("SwapCoreImpl", {
    contract: "SwapCore",
    from: deployer,
    // Contract constructor arguments
    args: [admin.address],
    log: true,
    autoMine: true,
    waitConfirmations,
    proxy: false, // The store IS the proxy layer; hardhat-deploy proxies stay off.
    libraries: {
      SwapFormulas: swapFormulas.address,
      Utils: utils.address,
      VirtualShareLib: virtualShareLib.address,
      RateIndexLib: rateIndexLib.address,
    },
  });
  const impl = await get("SwapCoreImpl");

  // Deploy the governor, which deploys the SwapStore in its constructor.
  // Production logic upgrades NEVER rerun this deploy path — they go through
  // `queueImplementation` (3-day timelock) on the live governor. On live networks a
  // governor+store redeploy would create an EMPTY store and repoint all tooling at it
  // while user funds remain in the old one, so an existing live governor is a hard stop
  // unless it already points at exactly this implementation (idempotent re-run).
  const governorOwner = isLocal ? deployer : process.env.PROTOCOL_MULTISIG;
  if (!governorOwner) {
    throw new Error("PROTOCOL_MULTISIG env var is required as SwapStoreGovernor owner on live networks");
  }

  // On live networks the git-tracked deployments/<network>/SwapStoreGovernor.json record
  // is the proof this chain was already bootstrapped: when it exists, the run targets that
  // stack (verified on-chain below) and SwapStore deployment is skipped. planSwapStoreDeploy
  // resolves the record + env flags (SWAP_STORE_GOVERNOR / SWAP_STORE_ALLOW_NEW_DEPLOY /
  // SWAP_STORE_FORCE_REDEPLOY) into a single decision and fails closed on any conflict —
  // a lingering ALLOW_NEW_DEPLOY=true can never birth a second empty store next to a
  // recorded one.
  let governorAddress: string;
  let storeAddress: string;
  const forceRedeploy = process.env.SWAP_STORE_FORCE_REDEPLOY === "true";
  const recordedGovernor = isLocal ? undefined : (await hre.deployments.getOrNull("SwapStoreGovernor"))?.address;
  const plan = planSwapStoreDeploy({
    chainId,
    isLocal,
    envGovernor: process.env.SWAP_STORE_GOVERNOR,
    allowNewDeploy: process.env.SWAP_STORE_ALLOW_NEW_DEPLOY === "true",
    forceRedeploy,
    recordedGovernor,
  });
  if (plan.action === "use-existing") {
    const liveGovernorAddress = plan.governor;
    if ((await hre.ethers.provider.getCode(liveGovernorAddress)) === "0x") {
      throw new Error(`Governor ${liveGovernorAddress} has no code on this network`);
    }
    const liveGovernor = await hre.ethers.getContractAt("SwapStoreGovernor", liveGovernorAddress);
    const liveStore: string = await liveGovernor.store();
    const liveStoreContract = await hre.ethers.getContractAt("SwapStore", liveStore);
    const boundGovernor: string = await liveStoreContract.KAIROS_GOVERNOR();
    if (boundGovernor.toLowerCase() !== liveGovernorAddress.toLowerCase()) {
      throw new Error(`Store ${liveStore} reports governor ${boundGovernor}, not ${liveGovernorAddress}`);
    }
    const liveImpl: string = await liveStoreContract.kairosImplementation();
    if (liveImpl.toLowerCase() !== impl.address.toLowerCase()) {
      throw new Error(
        `Live store ${liveStore} runs implementation ${liveImpl}, but the compiled SwapCoreImpl ` +
          `is ${impl.address}. Refusing to touch the stack: upgrade on the LIVE governor via ` +
          `queueImplementation(${impl.address}) -> 3-day timelock -> activateImplementation, ` +
          `then rerun this script to refresh the deployment records.`,
      );
    }
    // Verified live stack already on this implementation: refresh records only.
    governorAddress = liveGovernorAddress;
    storeAddress = liveStore;
    await hre.deployments.save("SwapStoreGovernor", {
      address: governorAddress,
      abi: (await hre.deployments.getArtifact("SwapStoreGovernor")).abi,
    });
  } else {
    // Guardian: the independent cancel-only veto key. Explicit on live networks — a
    // deployment without an independent veto must be a visible choice (pass the owner
    // address), never an accidental default.
    const governorGuardian = isLocal ? deployer : process.env.SWAP_STORE_GUARDIAN;
    if (!governorGuardian) {
      throw new Error(
        "SWAP_STORE_GUARDIAN env var is required to bootstrap SwapStoreGovernor on a live network " +
          "(the cancel-only veto key; pass the owner address to explicitly forgo an independent veto)",
      );
    }
    // A force-redeploy must not be silently skipped by hardhat-deploy's "unchanged
    // bytecode+args" reuse of the stale record — drop the record so deploy() runs fresh.
    if (forceRedeploy && recordedGovernor) {
      await hre.deployments.delete("SwapStoreGovernor");
    }
    await deploy("SwapStoreGovernor", {
      from: deployer,
      args: [impl.address, governorOwner, governorGuardian],
      log: true,
      autoMine: true,
      waitConfirmations,
      proxy: false,
    });
    const governorDep = await get("SwapStoreGovernor");
    const governor = await hre.ethers.getContractAt("SwapStoreGovernor", governorDep.address);
    governorAddress = governorDep.address;
    storeAddress = await governor.store();
    if (!isLocal) {
      console.log(
        "🚨 Bootstrap complete. Commit the deployments/" +
          hre.network.name +
          "/ records — deployments/<network>/SwapStoreGovernor.json is what stops a later run " +
          "from bootstrapping a second empty store on this chain.",
      );
    }
  }

  // Record the store under its own name (store ABI, for governance tooling).
  const storeArtifact = await hre.deployments.getArtifact("SwapStore");
  await hre.deployments.save("SwapStore", { address: storeAddress, abi: storeArtifact.abi });

  // Save "SwapCore" = SwapCore ABI + metadata at the STORE address. Every
  // deployments.get("SwapCore") consumer (Views, wrapper, adapter factories, market
  // scripts, tasks, the nextjs codegen) transparently resolves to the store.
  // `etherscan-verify` cannot match this synthetic record — verify SwapCoreImpl and
  // SwapStoreGovernor normally; verify SwapStore once manually (explorers then
  // proxy-detect it via the ERC-1967 Upgraded event and surface the SwapCore ABI).
  await hre.deployments.save("SwapCore", {
    ...impl,
    address: storeAddress,
    implementation: impl.address,
  });

  console.log("✅ Deployed Admin" + (hasMarketFee ? " (market creation fee: 50 USDC)" : ""));
  console.log("✅ Deployed SwapCore logic (SwapCoreImpl):", impl.address);
  console.log("✅ SwapStoreGovernor:", governorAddress, "(owner:", governorOwner + ")");
  console.log("✅ SwapStore (protocol address, saved as 'SwapCore'):", storeAddress);

  // Ensure protocol multisig is set (may already be set via constructor)
  const adminContract = await hre.ethers.getContractAt("Admin", admin.address);
  const currentMultisig = await adminContract.getProtocolMultisig();
  if (currentMultisig === hre.ethers.ZeroAddress) {
    if (!multisigAddress) {
      throw new Error("PROTOCOL_MULTISIG env var is required for non-local deployments");
    }
    const setMultisigTx = await adminContract.setProtocolMultisig(multisigAddress);
    await setMultisigTx.wait();
    console.log("✅ Protocol multisig set to:", multisigAddress);
  }
};

export default deploySwapCore;

// Tags are useful if you have multiple deploy files and only want to run one of them.
// e.g. yarn deploy --tags SwapCore
deploySwapCore.tags = ["SwapCore", "Admin"];

// Add dependencies to ensure required contracts are deployed first
deploySwapCore.dependencies = ["SwapFormulas", "Utils", "VirtualShareLib", "RateIndexLib"];
