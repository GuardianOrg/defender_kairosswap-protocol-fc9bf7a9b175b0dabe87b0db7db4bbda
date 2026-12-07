// import { expect } from "chai";
// import { ethers } from "hardhat";
// import { SwapCore } from "../typechain-types";

// describe("SwapCore", function () {
//   // We define a fixture to reuse the same setup in every test.

//   let SwapCore: SwapCore;
//   before(async () => {
//     const [owner] = await ethers.getSigners();
//     const SwapCoreFactory = await ethers.getContractFactory("SwapCore");
//     SwapCore = (await SwapCoreFactory.deploy(owner.address)) as SwapCore;
//     await SwapCore.waitForDeployment();
//   });

//   describe("Deployment", function () {
//     it("Should have the right message on deploy", async function () {
//       expect(await SwapCore.greeting()).to.equal("Building Unstoppable Apps!!!");
//     });

//     it("Should allow setting a new message", async function () {
//       const newGreeting = "Learn Scaffold-ETH 2! :)";

//       await SwapCore.setGreeting(newGreeting);
//       expect(await SwapCore.greeting()).to.equal(newGreeting);
//     });
//   });
// });
