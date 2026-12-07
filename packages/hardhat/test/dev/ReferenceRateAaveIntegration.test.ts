import { expect } from "chai";
import { ethers } from "hardhat";
import { parseUnits } from "ethers";

describe("ReferenceRateAave Integration", function () {
  let referenceRateAave: any;
  let mockAaveDataProvider: any;
  let mockBorrowToken: string;

  beforeEach(async function () {
    // Deploy a mock Aave Protocol Data Provider that implements the getReserveData function
    const MockAaveDataProvider = await ethers.getContractFactory("MockAaveDataProvider");
    mockAaveDataProvider = await MockAaveDataProvider.deploy();

    // Use a mock borrow token address with proper checksum
    mockBorrowToken = "0x1234567890123456789012345678901234567890";

    // Deploy ReferenceRateAave
    const ReferenceRateAave = await ethers.getContractFactory("ReferenceRateAave");
    referenceRateAave = await ReferenceRateAave.deploy(
      mockAaveDataProvider.target,
      "AAVE USDC borrow rate",
      mockBorrowToken,
    );
  });

  describe("Integration with Aave Protocol Data Provider", function () {
    it("Should successfully call getReserveData and return rate", async function () {
      // Set a mock rate in the mock data provider (5% in ray format = 5e25)
      const mockRate = parseUnits("0.05", 27); // 5% in ray (1e27)
      await mockAaveDataProvider.setVariableBorrowRate(mockBorrowToken, mockRate);

      // Get the rate through latestRoundData
      const [, answer] = await referenceRateAave.latestRoundData();

      // The rate should be converted from ray to WAD (1e18)
      // 5% in ray = 5e25, converted to WAD = 5e25 * 1e18 / 1e27 = 5e16
      const expectedRate = parseUnits("0.05", 18); // 5% in WAD
      expect(answer).to.equal(expectedRate);
    });

    it("Should successfully call latestRoundData without reverting", async function () {
      // Set a mock rate in the mock data provider (3% in ray format)
      const mockRate = parseUnits("0.03", 27); // 3% in ray
      await mockAaveDataProvider.setVariableBorrowRate(mockBorrowToken, mockRate);

      // This should not revert
      const [roundId, answer, startedAt, updatedAt, answeredInRound] = await referenceRateAave.latestRoundData();

      // Verify the oracle data
      expect(roundId).to.equal(0);
      expect(answer).to.equal(parseUnits("0.03", 18)); // 3% in WAD
      expect(startedAt).to.be.greaterThan(0); // Should be a valid timestamp
      expect(updatedAt).to.be.greaterThan(0); // Should be a valid timestamp
      expect(answeredInRound).to.equal(0);
    });

    it("Should handle zero rate correctly", async function () {
      // Set a zero rate
      const mockRate = 0;
      await mockAaveDataProvider.setVariableBorrowRate(mockBorrowToken, mockRate);

      // Get the rate through latestRoundData
      const [, rate] = await referenceRateAave.latestRoundData();
      expect(rate).to.equal(0);
    });

    it("Should handle very small rates correctly", async function () {
      // Set a very small rate (0.1% in ray format)
      const mockRate = parseUnits("0.001", 27); // 0.1% in ray
      await mockAaveDataProvider.setVariableBorrowRate(mockBorrowToken, mockRate);

      // Get the rate through latestRoundData
      const [, rate] = await referenceRateAave.latestRoundData();

      // The rate should be converted correctly
      const expectedRate = parseUnits("0.001", 18); // 0.1% in WAD
      expect(rate).to.equal(expectedRate);
    });
  });
});
