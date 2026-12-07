import { ethers } from "hardhat";

/**
 * One-off deploy script for contracts/oracles/SofrMock.sol
 * Note: The contract inside SofrMock.sol is named `ReferenceRate`.
 * There is another `ReferenceRate.sol` in the repo, so we use the fully-qualified
 * contract name to avoid ambiguity during factory resolution.
 */
async function main() {
  // Fully-qualified name: <relative path from contracts/>:<ContractName>
  const fullyQualifiedName = "contracts/oracles/SofrMock.sol:SofrMock";

  const ReferenceRateFactory = await ethers.getContractFactory(fullyQualifiedName);
  const referenceRate = await ReferenceRateFactory.deploy();
  await referenceRate.waitForDeployment();

  const address = await referenceRate.getAddress();
  console.log("SofrMock (ReferenceRate) deployed to:", address);
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
