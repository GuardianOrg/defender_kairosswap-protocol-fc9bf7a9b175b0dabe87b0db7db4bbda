import { HardhatRuntimeEnvironment } from "hardhat/types";
import { DeployFunction } from "hardhat-deploy/types";

const deployOracles: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const { deploy } = hre.deployments;

  console.log("🚀 Deploying Reference Rate Oracle...");
  console.log("Deployer:", deployer);

  // Deploy Reference Rate Oracle
  const referenceRateOracle = await deploy("ReferenceRate", {
    from: deployer,
    args: [],
    log: true,
    autoMine: true,
    waitConfirmations: 1, // Wait for 1 confirmation on live networks
    proxy: false, // Don't use proxy, only deploy if contract changed
  });

  // Deploy Forward Curve Oracle
  // const forwardCurveOracle = await deploy("ForwardCurve", {
  //   from: deployer,
  //   args: [],
  //   log: true,
  //   autoMine: true,
  //   waitConfirmations: 1, // Wait for 1 confirmation on live networks
  //   proxy: false, // Don't use proxy, only deploy if contract changed
  // });

  // // Deploy Discount Curve Oracle
  // const discountCurveOracle = await deploy("DiscountCurve", {
  //   from: deployer,
  //   args: [],
  //   log: true,
  //   autoMine: true,
  //   waitConfirmations: 1, // Wait for 1 confirmation on live networks
  //   proxy: false, // Don't use proxy, only deploy if contract changed
  // });

  // // Deploy Base Swap Rate Oracle
  // const baseSwapRateOracle = await deploy("BaseSwapRate", {
  //   from: deployer,
  //   args: [],
  //   log: true,
  //   autoMine: true,
  //   waitConfirmations: 1, // Wait for 1 confirmation on live networks
  //   proxy: false, // Don't use proxy, only deploy if contract changed
  // });

  console.log("✅ Deployed all oracles!");
  console.log("Reference Rate Oracle:", referenceRateOracle.address);
  // console.log("Base Swap Rate Oracle:", baseSwapRateOracle.address);
};

export default deployOracles;

// Tags are useful if you have multiple deploy files and only want to run one of them.
// e.g. yarn deploy --tags Oracles
deployOracles.tags = ["Oracles"];

// This is the first script, no dependencies needed
deployOracles.dependencies = [];
