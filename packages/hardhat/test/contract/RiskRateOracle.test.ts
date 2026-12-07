/* eslint-disable @typescript-eslint/no-unused-expressions */
import { expect } from "chai";
import { ethers, network } from "hardhat";
import { parseUnits, Signer } from "ethers";

const TENOR_7D = 7 * 86400;
const TENOR_14D = 14 * 86400;
const TENOR_30D = 30 * 86400;
const TENOR_90D = 90 * 86400;
const TENOR_365D = 365 * 86400;
const DEFAULT_TENORS = [TENOR_7D, TENOR_14D, TENOR_30D, TENOR_90D, TENOR_365D];

const DAY = 86400;
const HOUR = 3600;

describe("RiskRateOracle", function () {
  this.timeout(120000);

  let oracle: any;
  let upWrapper7d: any;
  let loWrapper7d: any;
  let upWrapper30d: any;
  let signer1: Signer;
  let other: Signer;
  let signer1Address: string;
  let deployer: Signer;
  let deployerAddress: string;

  const defaultConfig = {
    description: "Test Risk Rate Oracle",
    maxAgeSec: 24 * HOUR,
    maxRateChangeWad: parseUnits("0.02", 18), // 2%
    maxRateBoundWad: parseUnits("0.10", 18), // 10%
    minRateBoundWad: 0n,
    absoluteMaxRate: parseUnits("0.20", 18), // 20%
    absoluteMinRate: 0n,
    minUpdateIntervalSec: 1, // minimal for testing
    tenorBuckets: DEFAULT_TENORS,
  };

  async function deployOracle(signers?: string[], requiredSigs?: number) {
    const signerAddresses = signers || [signer1Address];
    const reqSigs = requiredSigs || 1;

    const Factory = await ethers.getContractFactory("RiskRateOracle");
    return Factory.deploy(
      defaultConfig.description,
      defaultConfig.maxAgeSec,
      defaultConfig.maxRateChangeWad,
      defaultConfig.maxRateBoundWad,
      defaultConfig.minRateBoundWad,
      defaultConfig.absoluteMaxRate,
      defaultConfig.absoluteMinRate,
      defaultConfig.minUpdateIntervalSec,
      defaultConfig.tenorBuckets,
      signerAddresses,
      reqSigs,
      true, // isPausable
    );
  }

  async function signRiskPremiumUpdate(
    oracleAddr: string,
    chainId: number,
    nonce: bigint,
    deadline: bigint,
    observedAt: bigint,
    tenors: number[],
    upRates: bigint[],
    loRates: bigint[],
    signerWallet: any,
  ): Promise<string> {
    const domain = {
      name: "KairosRiskPremiumOracle",
      version: "1",
      chainId: chainId,
      verifyingContract: oracleAddr,
    };

    // H-02: digest binds `observedAt`, not the on-chain nonce. `nonce` param is
    // retained (unused) so callers compile unchanged; it is not part of the digest.
    void nonce;
    const types = {
      RiskPremiumUpdate: [
        { name: "deadline", type: "uint256" },
        { name: "observedAt", type: "uint256" },
        { name: "tenorsHash", type: "bytes32" },
        { name: "upRatesHash", type: "bytes32" },
        { name: "loRatesHash", type: "bytes32" },
      ],
    };

    const tenorsHash = ethers.keccak256(
      ethers.solidityPacked(
        tenors.map(() => "uint256"),
        tenors,
      ),
    );
    const upRatesHash = ethers.keccak256(
      ethers.solidityPacked(
        upRates.map(() => "int256"),
        upRates,
      ),
    );
    const loRatesHash = ethers.keccak256(
      ethers.solidityPacked(
        loRates.map(() => "int256"),
        loRates,
      ),
    );

    const value = {
      deadline: deadline,
      observedAt: observedAt,
      tenorsHash: tenorsHash,
      upRatesHash: upRatesHash,
      loRatesHash: loRatesHash,
    };

    return signerWallet.signTypedData(domain, types, value);
  }

  async function postPremiums(tenors: number[], upRates: bigint[], loRates: bigint[], observedAt?: bigint) {
    const nonce = await oracle.forecastNonce();
    const block = await ethers.provider.getBlock("latest");
    const deadline = BigInt(block!.timestamp) + 3600n;
    const obs = observedAt ?? BigInt(block!.timestamp);
    const chainId = (await ethers.provider.getNetwork()).chainId;

    const sig = await signRiskPremiumUpdate(
      await oracle.getAddress(),
      Number(chainId),
      nonce,
      deadline,
      obs,
      tenors,
      upRates,
      loRates,
      signer1,
    );

    return oracle.postRiskPremiums(tenors, upRates, loRates, obs, deadline, [sig]);
  }

  beforeEach(async function () {
    [deployer, signer1, other] = await ethers.getSigners();
    signer1Address = await signer1.getAddress();
    deployerAddress = await deployer.getAddress();
    oracle = await deployOracle();
  });

  describe("Constructor", function () {
    it("should set description and config", async function () {
      expect(await oracle.description()).to.equal("Test Risk Rate Oracle");
      expect(await oracle.maxAgeSec()).to.equal(defaultConfig.maxAgeSec);
      expect(await oracle.tenorBucketCount()).to.equal(DEFAULT_TENORS.length);
    });

    it("should register initial signer", async function () {
      expect(await oracle.isSigner(signer1Address)).to.be.true;
      expect(await oracle.signerCount()).to.equal(1);
      expect(await oracle.requiredSignatures()).to.equal(1);
    });

    it("should advertise IDualSidedPremiumOracle and IOracleMetadata via ERC-165", async function () {
      // IDualSidedPremiumOracle interfaceId
      const iface = new ethers.Interface([
        "function getUpRateByTenor(uint256) view returns (int256, bool)",
        "function getLoRateByTenor(uint256) view returns (int256, bool)",
        "function getUpRates(uint256[]) view returns (int256[], bool)",
        "function getLoRates(uint256[]) view returns (int256[], bool)",
        "function decimals() view returns (uint8)",
        "function description() view returns (string)",
      ]);
      // ERC-165 interfaceId is XOR of selectors of the interface's own methods,
      // excluding inherited methods. The full set of IDualSidedPremiumOracle methods
      // is: getUpRateByTenor, getLoRateByTenor, getUpRates, getLoRates (decimals/description
      // come from IOracleMetadata which is its own interfaceId).
      const sidedSelectors = [
        iface.getFunction("getUpRateByTenor")!.selector,
        iface.getFunction("getLoRateByTenor")!.selector,
        iface.getFunction("getUpRates")!.selector,
        iface.getFunction("getLoRates")!.selector,
      ];
      const sidedId = sidedSelectors.reduce(
        (acc, s) => "0x" + (BigInt(acc) ^ BigInt(s)).toString(16).padStart(8, "0"),
        "0x00000000",
      );
      const metadataSelectors = [iface.getFunction("decimals")!.selector, iface.getFunction("description")!.selector];
      const metadataId = metadataSelectors.reduce(
        (acc, s) => "0x" + (BigInt(acc) ^ BigInt(s)).toString(16).padStart(8, "0"),
        "0x00000000",
      );
      expect(await oracle.supportsInterface(sidedId)).to.be.true;
      expect(await oracle.supportsInterface(metadataId)).to.be.true;
      // ERC-165 itself
      expect(await oracle.supportsInterface("0x01ffc9a7")).to.be.true;
    });

    it("should revert with zero maxAge", async function () {
      const Factory = await ethers.getContractFactory("RiskRateOracle");
      await expect(
        Factory.deploy(
          "",
          0,
          defaultConfig.maxRateChangeWad,
          defaultConfig.maxRateBoundWad,
          0n,
          defaultConfig.absoluteMaxRate,
          0n,
          1,
          DEFAULT_TENORS,
          [signer1Address],
          1,
          true,
        ),
      ).to.be.revertedWithCustomError(oracle, "InvalidMaxAge");
    });

    it("should revert with unsorted tenors", async function () {
      const Factory = await ethers.getContractFactory("RiskRateOracle");
      await expect(
        Factory.deploy(
          "",
          24 * HOUR,
          defaultConfig.maxRateChangeWad,
          defaultConfig.maxRateBoundWad,
          0n,
          defaultConfig.absoluteMaxRate,
          0n,
          1,
          [TENOR_30D, TENOR_7D],
          [signer1Address],
          1,
          true,
        ),
      ).to.be.revertedWithCustomError(oracle, "TenorBucketsNotSorted");
    });
  });

  describe("Posting and Reading", function () {
    it("should post and read up/lo premiums independently for all tenors", async function () {
      const upRates = DEFAULT_TENORS.map((_, i) => parseUnits(String(0.02 + i * 0.005), 18));
      const loRates = DEFAULT_TENORS.map((_, i) => parseUnits(String(0.01 + i * 0.005), 18));
      await postPremiums(DEFAULT_TENORS, upRates, loRates);

      for (let i = 0; i < DEFAULT_TENORS.length; i++) {
        const [up, upValid] = await oracle.getUpRateByTenor(DEFAULT_TENORS[i]);
        expect(up).to.equal(upRates[i]);
        expect(upValid).to.be.true;

        const [lo, loValid] = await oracle.getLoRateByTenor(DEFAULT_TENORS[i]);
        expect(lo).to.equal(loRates[i]);
        expect(loValid).to.be.true;
      }
    });

    it("inherited getRateByTenor returns the up rate (BUY_FIXED default)", async function () {
      const upRates = DEFAULT_TENORS.map(() => parseUnits("0.03", 18));
      const loRates = DEFAULT_TENORS.map(() => parseUnits("0.01", 18));
      await postPremiums(DEFAULT_TENORS, upRates, loRates);

      const [rate] = await oracle.getRateByTenor(TENOR_30D);
      expect(rate).to.equal(upRates[0]);
    });

    it("should increment nonce after post", async function () {
      const nonceBefore = await oracle.forecastNonce();
      const rates = DEFAULT_TENORS.map(() => parseUnits("0.01", 18));
      await postPremiums(DEFAULT_TENORS, rates, rates);
      expect(await oracle.forecastNonce()).to.equal(nonceBefore + 1n);
    });

    it("should emit RiskPremiumPosted events", async function () {
      const upRates = DEFAULT_TENORS.map(() => parseUnits("0.03", 18));
      const loRates = DEFAULT_TENORS.map(() => parseUnits("0.02", 18));
      const tx = await postPremiums(DEFAULT_TENORS, upRates, loRates);
      const receipt = await tx.wait();
      const events = receipt.logs.filter((l: any) => {
        try {
          return oracle.interface.parseLog(l)?.name === "RiskPremiumPosted";
        } catch {
          return false;
        }
      });
      expect(events.length).to.equal(DEFAULT_TENORS.length);
    });

    it("should reject mismatched up array length", async function () {
      const upRates = DEFAULT_TENORS.slice(0, -1).map(() => parseUnits("0.01", 18));
      const loRates = DEFAULT_TENORS.map(() => parseUnits("0.01", 18));
      const nonce = await oracle.forecastNonce();
      const block = await ethers.provider.getBlock("latest");
      const deadline = BigInt(block!.timestamp) + 3600n;
      const observedAt = BigInt(block!.timestamp);
      const chainId = (await ethers.provider.getNetwork()).chainId;
      const sig = await signRiskPremiumUpdate(
        await oracle.getAddress(),
        Number(chainId),
        nonce,
        deadline,
        observedAt,
        DEFAULT_TENORS,
        upRates,
        loRates,
        signer1,
      );
      await expect(
        oracle.postRiskPremiums(DEFAULT_TENORS, upRates, loRates, observedAt, deadline, [sig]),
      ).to.be.revertedWithCustomError(oracle, "ArrayLengthMismatch");
    });
  });

  describe("Tenor Interpolation", function () {
    it("should interpolate between tenor buckets on both sides", async function () {
      const upRates = DEFAULT_TENORS.map((_, i) => parseUnits(String(0.02 + i * 0.01), 18));
      const loRates = DEFAULT_TENORS.map((_, i) => parseUnits(String(0.01 + i * 0.005), 18));
      await postPremiums(DEFAULT_TENORS, upRates, loRates);

      // 14d is an exact bucket
      const [rate14dUp] = await oracle.getUpRateByTenor(TENOR_14D);
      expect(rate14dUp).to.equal(upRates[1]);

      // 21d sits between 14d and 30d — should interpolate within that range
      const tenor21d = 21 * DAY;
      const [up21d, upValid] = await oracle.getUpRateByTenor(tenor21d);
      expect(upValid).to.be.true;
      expect(up21d).to.be.gt(upRates[1]);
      expect(up21d).to.be.lt(upRates[2]);

      const [lo21d, loValid] = await oracle.getLoRateByTenor(tenor21d);
      expect(loValid).to.be.true;
      expect(lo21d).to.be.gt(loRates[1]);
      expect(lo21d).to.be.lt(loRates[2]);
    });

    it("should flat-extrapolate below shortest tenor on both sides", async function () {
      const upRates = DEFAULT_TENORS.map(() => parseUnits("0.04", 18));
      const loRates = DEFAULT_TENORS.map(() => parseUnits("0.02", 18));
      upRates[0] = parseUnits("0.025", 18);
      loRates[0] = parseUnits("0.015", 18);
      await postPremiums(DEFAULT_TENORS, upRates, loRates);

      const [up3d] = await oracle.getUpRateByTenor(3 * DAY);
      expect(up3d).to.equal(upRates[0]);
      const [lo3d] = await oracle.getLoRateByTenor(3 * DAY);
      expect(lo3d).to.equal(loRates[0]);
    });

    it("should fail closed above the longest tenor instead of flat-extrapolating", async function () {
      const upRates = DEFAULT_TENORS.map(() => parseUnits("0.04", 18));
      const loRates = DEFAULT_TENORS.map(() => parseUnits("0.02", 18));
      await postPremiums(DEFAULT_TENORS, upRates, loRates);

      // The exact longest bucket (365d) is a real data point — still valid.
      const [upMax, upMaxValid] = await oracle.getUpRateByTenor(TENOR_365D);
      expect(upMaxValid).to.be.true;
      expect(upMax).to.equal(upRates[upRates.length - 1]);

      // One second past the longest bucket: no posted data, so no quote.
      const [up366, up366Valid] = await oracle.getUpRateByTenor(TENOR_365D + 1);
      expect(up366Valid).to.be.false;
      expect(up366).to.equal(0);

      const [lo366, lo366Valid] = await oracle.getLoRateByTenor(TENOR_365D + 1);
      expect(lo366Valid).to.be.false;
      expect(lo366).to.equal(0);

      // The inherited ITenorRateOracle surface fails closed too.
      const [, rateValid] = await oracle.getRateByTenor(TENOR_365D + 1);
      expect(rateValid).to.be.false;
    });

    it("invalidates the whole batch if any requested tenor exceeds the longest bucket", async function () {
      const upRates = DEFAULT_TENORS.map(() => parseUnits("0.04", 18));
      const loRates = DEFAULT_TENORS.map(() => parseUnits("0.02", 18));
      await postPremiums(DEFAULT_TENORS, upRates, loRates);

      // All requested tenors within range → valid batch.
      const [, validAll] = await oracle.getUpRates(DEFAULT_TENORS);
      expect(validAll).to.be.true;

      // A single over-long tenor poisons the entire batch (same semantics as
      // the existing staleness / bounds checks).
      const [, validMixed] = await oracle.getUpRates([TENOR_7D, TENOR_365D + 1]);
      expect(validMixed).to.be.false;
    });

    it("should batch-read up and lo rates", async function () {
      const upRates = DEFAULT_TENORS.map((_, i) => parseUnits(String(0.02 + i * 0.005), 18));
      const loRates = DEFAULT_TENORS.map((_, i) => parseUnits(String(0.01 + i * 0.005), 18));
      await postPremiums(DEFAULT_TENORS, upRates, loRates);

      const [upBatch, upValid] = await oracle.getUpRates(DEFAULT_TENORS);
      expect(upValid).to.be.true;
      for (let i = 0; i < DEFAULT_TENORS.length; i++) expect(upBatch[i]).to.equal(upRates[i]);

      const [loBatch, loValid] = await oracle.getLoRates(DEFAULT_TENORS);
      expect(loValid).to.be.true;
      for (let i = 0; i < DEFAULT_TENORS.length; i++) expect(loBatch[i]).to.equal(loRates[i]);
    });
  });

  describe("Staleness", function () {
    it("should return isValid=false when data is stale", async function () {
      const rates = DEFAULT_TENORS.map(() => parseUnits("0.02", 18));
      await postPremiums(DEFAULT_TENORS, rates, rates);

      await network.provider.send("evm_increaseTime", [25 * HOUR]);
      await network.provider.send("evm_mine");

      const [, upValid] = await oracle.getUpRateByTenor(TENOR_7D);
      expect(upValid).to.be.false;
      const [, loValid] = await oracle.getLoRateByTenor(TENOR_7D);
      expect(loValid).to.be.false;
    });

    it("should return isValid=false when no data posted", async function () {
      const [up, upValid] = await oracle.getUpRateByTenor(TENOR_7D);
      expect(up).to.equal(0);
      expect(upValid).to.be.false;
      const [lo, loValid] = await oracle.getLoRateByTenor(TENOR_7D);
      expect(lo).to.equal(0);
      expect(loValid).to.be.false;
    });
  });

  describe("Circuit Breakers", function () {
    it("should reject up rate exceeding maxRateBound", async function () {
      const upRates = DEFAULT_TENORS.map(() => parseUnits("0.15", 18)); // 15% > 10%
      const loRates = DEFAULT_TENORS.map(() => parseUnits("0.01", 18));
      await expect(postPremiums(DEFAULT_TENORS, upRates, loRates)).to.be.revertedWithCustomError(
        oracle,
        "RateExceedsBounds",
      );
    });

    it("should reject lo rate exceeding maxRateBound", async function () {
      const upRates = DEFAULT_TENORS.map(() => parseUnits("0.02", 18));
      const loRates = DEFAULT_TENORS.map(() => parseUnits("0.15", 18));
      await expect(postPremiums(DEFAULT_TENORS, upRates, loRates)).to.be.revertedWithCustomError(
        oracle,
        "RateExceedsBounds",
      );
    });

    it("rate-change delta is enforced per side independently", async function () {
      const small = DEFAULT_TENORS.map(() => parseUnits("0.01", 18));
      await postPremiums(DEFAULT_TENORS, small, small);

      // up jumps by 4% (delta > maxRateChange of 2%) — should revert even if lo unchanged.
      const upJump = DEFAULT_TENORS.map(() => parseUnits("0.05", 18));
      await expect(postPremiums(DEFAULT_TENORS, upJump, small)).to.be.revertedWithCustomError(
        oracle,
        "RateChangeTooLarge",
      );

      // Symmetric: lo jumps, up unchanged.
      await expect(postPremiums(DEFAULT_TENORS, small, upJump)).to.be.revertedWithCustomError(
        oracle,
        "RateChangeTooLarge",
      );
    });

    it("cadence is enforced once per post (both sides validate without double-trip)", async function () {
      // Default minUpdateIntervalSec is 1; bump deeper to validate cadence behavior.
      const FactoryOracle = await ethers.getContractFactory("RiskRateOracle");
      const tightOracle: any = await FactoryOracle.deploy(
        "Tight cadence",
        24 * HOUR,
        defaultConfig.maxRateChangeWad,
        defaultConfig.maxRateBoundWad,
        0n,
        defaultConfig.absoluteMaxRate,
        0n,
        60 * 60, // 1h cadence
        DEFAULT_TENORS,
        [signer1Address],
        1,
        true,
      );

      const post = async (oracleInst: any, up: bigint[], lo: bigint[]) => {
        const nonce = await oracleInst.forecastNonce();
        const block = await ethers.provider.getBlock("latest");
        const deadline = BigInt(block!.timestamp) + 3600n;
        const observedAt = BigInt(block!.timestamp);
        const chainId = (await ethers.provider.getNetwork()).chainId;
        const sig = await signRiskPremiumUpdate(
          await oracleInst.getAddress(),
          Number(chainId),
          nonce,
          deadline,
          observedAt,
          DEFAULT_TENORS,
          up,
          lo,
          signer1,
        );
        return oracleInst.postRiskPremiums(DEFAULT_TENORS, up, lo, observedAt, deadline, [sig]);
      };

      const rates = DEFAULT_TENORS.map(() => parseUnits("0.01", 18));
      await post(tightOracle, rates, rates); // first post succeeds

      // Second post within 1h cadence should fail UpdateTooFrequent — and crucially,
      // the failure happens once (cadence helper) not twice (once per side).
      await expect(post(tightOracle, rates, rates)).to.be.revertedWithCustomError(tightOracle, "UpdateTooFrequent");
    });

    it("should allow rate change if previous data is stale", async function () {
      const rates1 = DEFAULT_TENORS.map(() => parseUnits("0.01", 18));
      await postPremiums(DEFAULT_TENORS, rates1, rates1);

      await network.provider.send("evm_increaseTime", [25 * HOUR]);
      await network.provider.send("evm_mine");

      const rates2 = DEFAULT_TENORS.map(() => parseUnits("0.05", 18));
      await expect(postPremiums(DEFAULT_TENORS, rates2, rates2)).to.not.be.reverted;
    });
  });

  describe("Signature Verification", function () {
    it("should reject expired deadline", async function () {
      const nonce = await oracle.forecastNonce();
      const block = await ethers.provider.getBlock("latest");
      const deadline = BigInt(block!.timestamp) - 1n;
      const observedAt = BigInt(block!.timestamp);
      const chainId = (await ethers.provider.getNetwork()).chainId;
      const upRates = DEFAULT_TENORS.map(() => parseUnits("0.01", 18));
      const loRates = upRates;

      const sig = await signRiskPremiumUpdate(
        await oracle.getAddress(),
        Number(chainId),
        nonce,
        deadline,
        observedAt,
        DEFAULT_TENORS,
        upRates,
        loRates,
        signer1,
      );

      await expect(
        oracle.postRiskPremiums(DEFAULT_TENORS, upRates, loRates, observedAt, deadline, [sig]),
      ).to.be.revertedWithCustomError(oracle, "DeadlineExpired");
    });

    it("should reject unauthorized signer", async function () {
      const nonce = await oracle.forecastNonce();
      const block = await ethers.provider.getBlock("latest");
      const deadline = BigInt(block!.timestamp) + 3600n;
      const observedAt = BigInt(block!.timestamp);
      const chainId = (await ethers.provider.getNetwork()).chainId;
      const rates = DEFAULT_TENORS.map(() => parseUnits("0.01", 18));

      const sig = await signRiskPremiumUpdate(
        await oracle.getAddress(),
        Number(chainId),
        nonce,
        deadline,
        observedAt,
        DEFAULT_TENORS,
        rates,
        rates,
        other,
      );

      await expect(
        oracle.postRiskPremiums(DEFAULT_TENORS, rates, rates, observedAt, deadline, [sig]),
      ).to.be.revertedWithCustomError(oracle, "UnauthorizedSigner");
    });

    it("should reject replay of a landed observation (H-02: observedAt, not nonce)", async function () {
      const rates = DEFAULT_TENORS.map(() => parseUnits("0.01", 18));
      const nonce = await oracle.forecastNonce();
      const block = await ethers.provider.getBlock("latest");
      const deadline = BigInt(block!.timestamp) + 3600n;
      const observedAt = BigInt(block!.timestamp);
      const chainId = (await ethers.provider.getNetwork()).chainId;

      const sig = await signRiskPremiumUpdate(
        await oracle.getAddress(),
        Number(chainId),
        nonce,
        deadline,
        observedAt,
        DEFAULT_TENORS,
        rates,
        rates,
        signer1,
      );

      await oracle.postRiskPremiums(DEFAULT_TENORS, rates, rates, observedAt, deadline, [sig]);
      // H-02: the digest no longer binds the nonce, so an identical replay produces the
      // SAME (still-valid) signature — it is rejected by the observation-cadence gate
      // (observedAt is not strictly newer than the stored one), not by signature recovery.
      await expect(
        oracle.postRiskPremiums(DEFAULT_TENORS, rates, rates, observedAt, deadline, [sig]),
      ).to.be.revertedWithCustomError(oracle, "UpdateTooFrequent");
    });
  });

  describe("UpgradableSidedPremiumOracle", function () {
    beforeEach(async function () {
      const WrapperFactory = await ethers.getContractFactory("UpgradableSidedPremiumOracle");
      const oracleAddr = await oracle.getAddress();
      // up wrappers (BUY_FIXED side)
      upWrapper7d = await WrapperFactory.deploy(true, TENOR_7D, oracleAddr, deployerAddress);
      upWrapper30d = await WrapperFactory.deploy(true, TENOR_30D, oracleAddr, deployerAddress);
      // lo wrapper (BUY_FLOATING side)
      loWrapper7d = await WrapperFactory.deploy(false, TENOR_7D, oracleAddr, deployerAddress);
    });

    it("up wrapper returns the up rate; lo wrapper returns the lo rate", async function () {
      const upRates = DEFAULT_TENORS.map((_, i) => parseUnits(String(0.03 + i * 0.005), 18));
      const loRates = DEFAULT_TENORS.map((_, i) => parseUnits(String(0.01 + i * 0.005), 18));
      await postPremiums(DEFAULT_TENORS, upRates, loRates);

      const [rateUp7d, validUp7d] = await upWrapper7d.getRate();
      expect(rateUp7d).to.equal(upRates[0]);
      expect(validUp7d).to.be.true;

      const [rateLo7d, validLo7d] = await loWrapper7d.getRate();
      expect(rateLo7d).to.equal(loRates[0]);
      expect(validLo7d).to.be.true;

      const [rateUp30d] = await upWrapper30d.getRate();
      expect(rateUp30d).to.equal(upRates[2]); // 30d index
    });

    it("propagates staleness", async function () {
      const rates = DEFAULT_TENORS.map(() => parseUnits("0.02", 18));
      await postPremiums(DEFAULT_TENORS, rates, rates);

      await network.provider.send("evm_increaseTime", [25 * HOUR]);
      await network.provider.send("evm_mine");

      const [, upValid] = await upWrapper7d.getRate();
      expect(upValid).to.be.false;
      const [, loValid] = await loWrapper7d.getRate();
      expect(loValid).to.be.false;
    });

    it("getRate returns isValid=false when oracle has no data", async function () {
      const [rate, isValid] = await upWrapper7d.getRate();
      expect(rate).to.equal(0);
      expect(isValid).to.be.false;
    });

    it("decimals and description forward to the downstream oracle", async function () {
      expect(await upWrapper7d.decimals()).to.equal(18);
      expect(await upWrapper7d.description()).to.equal("Test Risk Rate Oracle");
    });

    it("emergency cutoff forces isValid=false on both sides", async function () {
      const rates = DEFAULT_TENORS.map(() => parseUnits("0.02", 18));
      await postPremiums(DEFAULT_TENORS, rates, rates);

      await upWrapper7d.connect(deployer).engageEmergencyCutoff();
      const [, upValid] = await upWrapper7d.getRate();
      expect(upValid).to.be.false;
      // lo wrapper is independent and unaffected
      const [, loValid] = await loWrapper7d.getRate();
      expect(loValid).to.be.true;
    });

    it("constructor reverts if defaultTenorSeconds is zero", async function () {
      const WrapperFactory = await ethers.getContractFactory("UpgradableSidedPremiumOracle");
      await expect(
        WrapperFactory.deploy(true, 0, await oracle.getAddress(), deployerAddress),
      ).to.be.revertedWithCustomError(upWrapper7d, "InvalidTenor");
    });
  });

  describe("Observation Timestamp (L-11)", function () {
    it("rejects an observedAt in the future", async function () {
      const rates = DEFAULT_TENORS.map(() => parseUnits("0.02", 18));
      const block = await ethers.provider.getBlock("latest");
      const future = BigInt(block!.timestamp) + 3600n;
      await expect(postPremiums(DEFAULT_TENORS, rates, rates, future)).to.be.revertedWithCustomError(
        oracle,
        "ObservedAtInFuture",
      );
    });

    it("rejects an observedAt older than maxAgeSec", async function () {
      const rates = DEFAULT_TENORS.map(() => parseUnits("0.02", 18));
      const block = await ethers.provider.getBlock("latest");
      const stale = BigInt(block!.timestamp) - BigInt(25 * HOUR);
      await expect(postPremiums(DEFAULT_TENORS, rates, rates, stale)).to.be.revertedWithCustomError(
        oracle,
        "ObservedAtTooStale",
      );
    });

    it("stores observedAt — not the relay block — as the data freshness timestamp", async function () {
      const rates = DEFAULT_TENORS.map(() => parseUnits("0.02", 18));
      const block = await ethers.provider.getBlock("latest");
      // Observed 20h ago: in-range for the 24h maxAge, so the post lands.
      const observedAt = BigInt(block!.timestamp) - BigInt(20 * HOUR);
      await postPremiums(DEFAULT_TENORS, rates, rates, observedAt);

      const premium = await oracle.riskPremiums(TENOR_7D);
      expect(premium.updatedAt).to.equal(observedAt);

      const [, validBefore] = await oracle.getUpRateByTenor(TENOR_7D);
      expect(validBefore).to.be.true;

      // 5h later the data is 25h old by observation time — stale — even though the
      // relay block is only 5h old. A relay-stamped timestamp would still read fresh.
      await network.provider.send("evm_increaseTime", [5 * HOUR]);
      await network.provider.send("evm_mine");
      const [, validAfter] = await oracle.getUpRateByTenor(TENOR_7D);
      expect(validAfter).to.be.false;
    });
  });
});
