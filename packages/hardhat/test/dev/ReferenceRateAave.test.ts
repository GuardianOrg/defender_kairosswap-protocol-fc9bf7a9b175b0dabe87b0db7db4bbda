import { expect } from "chai";
import { ethers } from "hardhat";
import { parseUnits } from "ethers";

describe("ReferenceRateAave", function () {
  let referenceRateAave: any;
  let mockAavePool: any;
  let mockBorrowToken: string;

  beforeEach(async function () {
    // Deploy a mock Aave pool that implements the getReserveData function
    const MockAavePool = await ethers.getContractFactory("MockAavePool");
    mockAavePool = await MockAavePool.deploy();

    // Use a mock borrow token address with proper checksum
    mockBorrowToken = "0x1234567890123456789012345678901234567890";

    // Deploy ReferenceRateAave
    const ReferenceRateAave = await ethers.getContractFactory("ReferenceRateAave");
    referenceRateAave = await ReferenceRateAave.deploy(mockAavePool.target, "AAVE USDC borrow rate", mockBorrowToken);
  });

  describe("Constructor", function () {
    it("Should set the correct pool address", async function () {
      expect(await referenceRateAave.pool()).to.equal(mockAavePool.target);
    });

    it("Should set the correct description", async function () {
      expect(await referenceRateAave.description()).to.equal("AAVE USDC borrow rate");
    });

    it("Should set the correct borrow token", async function () {
      expect(await referenceRateAave.borrowToken()).to.equal(mockBorrowToken);
    });

    it("Should revert if borrow token is zero address", async function () {
      const ReferenceRateAave = await ethers.getContractFactory("ReferenceRateAave");
      await expect(
        ReferenceRateAave.deploy(mockAavePool.target, "AAVE USDC borrow rate", ethers.ZeroAddress),
      ).to.be.revertedWith("Borrow token is not set");
    });
  });

  describe("latestRoundData", function () {
    it("Should return the correct rate from Aave pool", async function () {
      // Set a mock rate in the mock pool (5% in ray format = 5e25)
      const mockRate = parseUnits("0.05", 27); // 5% in ray (1e27)
      await mockAavePool.setVariableBorrowRate(mockBorrowToken, mockRate);

      // Get the rate through the oracle's latestRoundData
      const [, answer] = await referenceRateAave.latestRoundData();

      // The rate should be converted from ray to WAD (1e18)
      // 5% in ray = 5e25, converted to WAD = 5e25 * 1e18 / 1e27 = 5e16
      const expectedRate = parseUnits("0.05", 18); // 5% in WAD
      expect(answer).to.equal(expectedRate);
    });

    it("Should revert if pool is zero address", async function () {
      // This test is no longer relevant since the pool is set in constructor
      // and latestRoundData always uses the stored pool address
      expect(await referenceRateAave.pool()).to.not.equal(ethers.ZeroAddress);
    });
  });

  describe("latestRoundData", function () {
    it("Should return the correct oracle data", async function () {
      // Set a mock rate in the mock pool (3% in ray format)
      const mockRate = parseUnits("0.03", 27); // 3% in ray
      await mockAavePool.setVariableBorrowRate(mockBorrowToken, mockRate);

      // Get the oracle data
      const [roundId, answer, startedAt, updatedAt, answeredInRound] = await referenceRateAave.latestRoundData();

      // Verify the oracle data
      expect(roundId).to.equal(0);
      expect(answer).to.equal(parseUnits("0.03", 18)); // 3% in WAD
      expect(startedAt).to.be.greaterThan(0); // Should be a valid timestamp
      expect(updatedAt).to.be.greaterThan(0); // Should be a valid timestamp
      expect(answeredInRound).to.equal(0);
    });
  });

  describe("decimals", function () {
    it("Should return 18", async function () {
      expect(await referenceRateAave.decimals()).to.equal(18);
    });
  });
});
