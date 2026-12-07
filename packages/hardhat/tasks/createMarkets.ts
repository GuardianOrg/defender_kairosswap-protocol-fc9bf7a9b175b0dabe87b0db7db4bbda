import { task, types } from "hardhat/config";
import { HardhatRuntimeEnvironment } from "hardhat/types";
import type { ContractTransactionReceipt, ContractTransactionResponse, FunctionFragment } from "ethers";
import type { SwapCore } from "../typechain-types/contracts/SwapCore";
import { PROD_MARKETS } from "./prodMarkets.config";

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

const isAddress = (s: string): boolean => /^0x[a-fA-F0-9]{40}$/.test(s);

async function resolveAddress(hre: HardhatRuntimeEnvironment, ref: string): Promise<string> {
  if (isAddress(ref)) return ref;
  try {
    const dep = await hre.deployments.get(ref);
    return dep.address;
  } catch {
    throw new Error(`Could not resolve "${ref}" — not a 0x-address and no deployment with that name`);
  }
}

// Bucket-geometry bounds from Utils.validateMarketParams. Mirrored here so a bad row is
// named and skipped instead of throwing out of the row loop at estimateGas.
const MIN_BUCKET_INTERVAL = 1200; // E704 floor
const MAX_ACTIVE_WINDOWS = 6; // Utils.MAX_ACTIVE_WINDOWS (E729)
const MAX_NUM_BUCKETS = 181; // Utils.MAX_NUM_BUCKETS (E703)

function bucketParamsError(swapTerm: number, bucketInterval: number, numBuckets: number): string | null {
  if (!Number.isInteger(bucketInterval) || bucketInterval < MIN_BUCKET_INTERVAL || bucketInterval > swapTerm) {
    return `bucketInterval=${bucketInterval} outside [${MIN_BUCKET_INTERVAL}, swapTerm=${swapTerm}] (E704)`;
  }
  if (bucketInterval * MAX_ACTIVE_WINDOWS < swapTerm) {
    return `bucketInterval=${bucketInterval} too fine: interval * ${MAX_ACTIVE_WINDOWS} must cover swapTerm=${swapTerm} (E729)`;
  }
  if (!Number.isInteger(numBuckets) || numBuckets < 1 || numBuckets > MAX_NUM_BUCKETS) {
    return `numBuckets=${numBuckets} outside [1, ${MAX_NUM_BUCKETS}] (E703)`;
  }
  const minNumBuckets = Math.ceil(swapTerm / bucketInterval) + 1;
  if (numBuckets < minNumBuckets) {
    return `numBuckets=${numBuckets} below the minimum ${minNumBuckets} for swapTerm=${swapTerm} / bucketInterval=${bucketInterval} (E705)`;
  }
  return null;
}

// Mirrors the premium branch of Utils.probeOraclesForMarketCreation: a wrapper whose
// getRate() reads invalid (e.g. a fresh RiskRateOracle before its first post) reverts
// createMarket with E605. address(0) means "no premium" and is not probed on-chain either.
async function premiumReadsValid(hre: HardhatRuntimeEnvironment, slot: string, addr: string): Promise<boolean> {
  if (addr === ZERO_ADDRESS) return true;
  try {
    const [, isValid] = await (await hre.ethers.getContractAt("IRateOracle", addr)).getRate();
    if (isValid) return true;
    console.log(`   ⚠️  ${slot} ${addr} reports !isValid (no premium posted yet?) — skipping`);
  } catch (err) {
    console.log(`   ⚠️  ${slot} ${addr} getRate() failed: ${(err as Error).message} — skipping`);
  }
  return false;
}

// Names a createMarket revert. Errors raised inside the linked Utils library (E6xx/E7xx)
// are not in SwapCore's ABI, so decode against the Errors artifact; fall back to the selector.
export async function describeRevert(hre: HardhatRuntimeEnvironment, err: unknown): Promise<string> {
  const data = (err as { data?: unknown }).data;
  if (typeof data !== "string" || !data.startsWith("0x") || data.length < 10) return (err as Error).message;
  try {
    const errors = new hre.ethers.Interface((await hre.artifacts.readArtifact("Errors")).abi);
    const parsed = errors.parseError(data);
    if (parsed) return `reverted ${parsed.name}`;
  } catch {
    // artifact missing or unknown selector — fall through
  }
  return `reverted with selector ${data.slice(0, 10)}`;
}

// Detects whether `oracleAddr` is a BaseUpgradableOracleWrapper-family wrapper by
// probing the `downstream()` getter every wrapper exposes — no first-party adapter
// or mock has one, so a successful address-decoding call is a reliable discriminator
// (ERC-165 is not: raw adapters advertise the same oracle interfaces as the wrapper).
// Returns the downstream address if `oracleAddr` is a wrapper, null otherwise.
export async function detectUpgradableWrapper(
  hre: HardhatRuntimeEnvironment,
  oracleAddr: string,
): Promise<string | null> {
  try {
    const probe = new hre.ethers.Contract(
      oracleAddr,
      ["function downstream() view returns (address)"],
      hre.ethers.provider,
    );
    const ds: string = await probe.downstream();
    return isAddress(ds) ? ds : null;
  } catch {
    // no downstream() getter — not an upgradable wrapper
    return null;
  }
}

// Idempotent LP seed for a single market: supplies `humanAmount` of `swapToken`
// from `deployer` if the deployer has no existing LP position in this market.
// Returns "seeded" | "skipped-existing" | "skipped-no-mint" | "would-seed".
const SEED_SUPPLY_GAS_LIMIT = 600_000n;

async function seedMarketLp(
  hre: HardhatRuntimeEnvironment,
  SwapCore: SwapCore,
  deployer: string,
  marketId: string,
  swapTokenAddr: string,
  humanAmount: string,
  dryRun: boolean,
): Promise<"seeded" | "skipped-existing" | "skipped-no-mint" | "would-seed"> {
  const lpPos = await SwapCore.getLpPosition(marketId, deployer);
  if (lpPos.shares > 0n) {
    console.log(`      💤 ${marketId} — deployer already has ${lpPos.shares} LP shares; skipping seed`);
    return "skipped-existing";
  }

  const token = await hre.ethers.getContractAt("MockERC20", swapTokenAddr);
  const decimals = await token.decimals();
  const amount = hre.ethers.parseUnits(humanAmount, decimals);

  if (dryRun) {
    console.log(`      🟡 would seed ${humanAmount} (${amount} atoms) into ${marketId}`);
    return "would-seed";
  }

  // Top up deployer balance via mintOwner if short. Only works for MockERC20 mocks
  // where the deployer is the owner; for real ERC20s on a real network we'd skip this.
  const balance = await token.balanceOf(deployer);
  if (balance < amount) {
    const shortfall = amount - balance;
    try {
      const mintTx = await token.mintOwner(deployer, shortfall);
      await mintTx.wait();
      console.log(`      🪙 minted ${shortfall} atoms to deployer (balance was short)`);
    } catch (err) {
      console.log(`      ⚠️  could not mint shortfall (${(err as Error).message}); skipping seed`);
      return "skipped-no-mint";
    }
  }

  // Bump allowance only if insufficient, to avoid an extra approve tx per run.
  const allowance = await token.allowance(deployer, await SwapCore.getAddress());
  if (allowance < amount) {
    const approveTx = await token.approve(await SwapCore.getAddress(), amount);
    await approveTx.wait();
  }

  // Pin gas: supplyCollateral's cost is state-dependent (mark-to-market path), and
  // eth_estimateGas has landed a few thousand gas short on Base (tx mined, OOG revert).
  // Same fix as fund-test-markets' SUPPLY_GAS_LIMIT.
  const tx = await SwapCore.supplyCollateral(marketId, amount, deployer, 0, { gasLimit: SEED_SUPPLY_GAS_LIMIT });
  const receipt = await tx.wait();
  console.log(`      💰 seeded ${humanAmount} (${amount} atoms) into ${marketId} (tx ${receipt?.hash})`);
  return "seeded";
}

task("create-markets", "Create prod markets defined in tasks/prodMarkets.config.ts (idempotent)")
  .addOptionalParam("market", "Restrict to a single market id from the config", undefined, types.string)
  .addOptionalParam(
    "seedLp",
    "Seed LP collateral into each market pair using `deployer` as the LP. Amount is in human units of the swap token (e.g. '50' = 50 kETH). Idempotent: skipped per-market when deployer already holds LP shares.",
    undefined,
    types.string,
  )
  .addFlag("dryRun", "Print what would be created without sending transactions")
  .setAction(async ({ market: marketFilter, dryRun, seedLp }, hre) => {
    const { deployer } = await hre.getNamedAccounts();
    const chainId = Number(await hre.getChainId());
    console.log(`🌐 Network: ${hre.network.name} (chainId ${chainId})`);
    console.log(`👤 Deployer: ${deployer}`);
    if (dryRun) console.log(`🟡 DRY RUN — no transactions will be sent`);

    const configured = PROD_MARKETS[chainId] ?? [];
    if (configured.length === 0) {
      console.log(`ℹ️  No markets configured for chainId ${chainId} in tasks/prodMarkets.config.ts`);
      return;
    }

    const wanted = marketFilter ? configured.filter(m => m.id === marketFilter) : configured;
    if (marketFilter && wanted.length === 0) {
      throw new Error(`No market with id="${marketFilter}" found for chainId ${chainId}`);
    }

    let SwapCore: SwapCore;
    try {
      SwapCore = await hre.ethers.getContract<SwapCore>("SwapCore", deployer);
    } catch {
      throw new Error(
        `SwapCore deployment not found on ${hre.network.name}. Deploy it first with: pnpm deploy --network ${hre.network.name}`,
      );
    }

    // The deployment's ABI is the implementation it was saved with. One without the early-exit
    // gain cap (#1366) also predates the buy-rate limit (#1362): its createMarket takes neither
    // argument, so rows asking for them are refused below rather than created without them.
    const legacyCreate = (SwapCore.interface.getFunction("earlyExitGainCapped") as FunctionFragment | null) === null;
    if (legacyCreate) {
      console.log(`ℹ️  SwapCore predates buyRateLimitWad / capEarlyExitGain — using the 22-arg createMarket`);
    }

    // Fee acceptance bounds for createMarket: accept exactly the live Admin fee config,
    // valid for 1 hour — stale calldata cannot pay a fee activated after this read.
    const adminForFeeBounds = await hre.ethers.getContractAt("Admin", (await hre.deployments.get("Admin")).address);
    const expectedFeeToken = await adminForFeeBounds.CREATE_MARKET_FEE_TOKEN();
    const maxFeeAmount = await adminForFeeBounds.CREATE_MARKET_FEE_AMOUNT();
    const feeDeadline = BigInt((await hre.ethers.provider.getBlock("latest"))!.timestamp) + 3600n;
    if (maxFeeAmount > 0n) {
      console.log(`💰 Live market-creation fee: ${maxFeeAmount} of ${expectedFeeToken} (accepted, deadline +1h)`);
    }

    // Each createMarket call creates 2 markets (BUY_FIXED + BUY_FLOATING). Pair identity
    // for idempotency is (referenceRateOracle, fixedBaseOracle, floatingBaseOracle,
    // swapToken, swapTerm, both premium wrappers, exit policy) — the base and premium oracles are
    // included so a config that reroutes either side isn't falsely treated as a duplicate, and the
    // exit policy so a row recreated with early exit flipped or capped mints a new pair. The policy
    // is "off" whenever early exit is disabled, so the payout cap only distinguishes pairs where it
    // can apply. The on-chain rebuild is pair-aware:
    // each market only stores its OWN base oracle, so the pair's two oracles are joined via
    // correspondingMarketId and both legs are registered under one key — this keeps
    // --seed-lp seeding BOTH legs when create is skipped.
    const existingIds = await SwapCore.getAllMarketIds();
    const existingByTuple = new Map<string, string[]>();
    // The premium wrappers are part of the identity too: a pair on a different
    // RiskRateOracle (e.g. the dedicated 1d signal-engine oracle vs the shared 6-tenor
    // one) is a different market, not a re-run of the same row.
    const tupleOf = (
      refOracle: string,
      fixedBaseOracle: string,
      floatingBaseOracle: string,
      swapToken: string,
      swapTerm: string | number,
      fixedPremiumOracle: string,
      floatingPremiumOracle: string,
      earlyExitAllowed: boolean,
      capEarlyExitGain: boolean,
    ) =>
      [
        refOracle,
        fixedBaseOracle,
        floatingBaseOracle,
        swapToken,
        String(swapTerm),
        fixedPremiumOracle,
        floatingPremiumOracle,
        earlyExitAllowed ? (capEarlyExitGain ? "capped" : "full") : "off",
      ]
        .map(x => x.toLowerCase())
        .join("|");
    for (const id of existingIds) {
      const m = await SwapCore.markets(id);
      if (Number(m.rateType) !== 0) continue; // visit each pair once, from its BUY_FIXED leg
      const partner = await SwapCore.markets(m.correspondingMarketId);
      const k = tupleOf(
        m.referenceRateOracle,
        m.baseSwapRateOracle,
        partner.baseSwapRateOracle,
        m.swapToken,
        m.swapTerm.toString(),
        m.riskPremiumOracle,
        partner.riskPremiumOracle,
        m.earlyExitAllowed,
        legacyCreate ? false : await SwapCore.earlyExitGainCapped(id),
      );
      existingByTuple.set(k, [id, m.correspondingMarketId]);
    }
    console.log(`📊 ${existingIds.length} existing market entries (${existingByTuple.size} unique pairs)`);

    let created = 0;
    let skipped = 0;
    let failed = 0;
    // Ids of every row that did not get created, re-listed at the end. A per-row skip prints a
    // warning mid-run, which is easy to lose in a long log — and a row silently not created is
    // indistinguishable from one that was never targeted.
    const failedIds: string[] = [];
    const failRow = (id: string) => {
      failed++;
      failedIds.push(id);
    };
    let seededLp = 0;
    let skippedLp = 0;
    for (const cfg of wanted) {
      console.log(`\n🔧 [${cfg.id}]`);

      // Resolve all deployment references up front; a missing deployment (e.g. a raw-twin
      // wrapper not yet deployed on this network) skips THIS row rather than aborting the
      // whole run, so unrelated markets still get created.
      let referenceRateOracle: string;
      let baseSwapRateOracle: string;
      let floatingBaseSwapRateOracle: string;
      let swapToken: string;
      let fixedRiskPremiumOracle: string;
      let floatingRiskPremiumOracle: string;
      try {
        referenceRateOracle = await resolveAddress(hre, cfg.referenceRateOracle);
        baseSwapRateOracle =
          cfg.baseSwapRateOracle === ZERO_ADDRESS ? ZERO_ADDRESS : await resolveAddress(hre, cfg.baseSwapRateOracle);
        // Per-side base oracle: Cumulative markets (rateConvention 0) must supply a distinct
        // floating-side oracle — the on-chain quote-semantics gate requires a compounded-
        // equivalent attestation on the fixed slot (E613) and rejects one on the floating
        // slot (E614), so one oracle can never serve both. The fallback keeps Spot markets
        // (which may share one un-bumped oracle) working unchanged.
        floatingBaseSwapRateOracle = cfg.floatingBaseSwapRateOracle
          ? await resolveAddress(hre, cfg.floatingBaseSwapRateOracle)
          : baseSwapRateOracle;
        swapToken = await resolveAddress(hre, cfg.swapToken);
        // A premium slot is optional ON-CHAIN (Utils.probeOraclesForMarketCreation skips the probe
        // at address(0)), but "" is not how to say so — it would otherwise reach resolveAddress and
        // fail as an unresolvable deployment NAME, which reads like a deploy that has not run yet.
        // Demand the explicit zero address for a genuinely premium-less market so the two cases
        // cannot be confused: a row parked with "" until its wrappers exist, and one deliberately
        // priced without a premium.
        for (const [slot, ref] of [
          ["fixedRiskPremiumOracle", cfg.fixedRiskPremiumOracle],
          ["floatingRiskPremiumOracle", cfg.floatingRiskPremiumOracle],
        ] as const) {
          if (ref === "") {
            throw new Error(
              `${slot} is not configured for ${cfg.id} — deploy its sided premium wrapper and name ` +
                `it here, or set ${ZERO_ADDRESS} to create this market with no risk premium`,
            );
          }
        }
        fixedRiskPremiumOracle = await resolveAddress(hre, cfg.fixedRiskPremiumOracle);
        floatingRiskPremiumOracle = await resolveAddress(hre, cfg.floatingRiskPremiumOracle);
      } catch (err) {
        console.log(`   ⚠️  ${(err as Error).message} — skipping`);
        failRow(cfg.id);
        continue;
      }
      if (cfg.rateConvention === 0 && floatingBaseSwapRateOracle.toLowerCase() === baseSwapRateOracle.toLowerCase()) {
        console.log(
          `   ⚠️  Cumulative market without a distinct floatingBaseSwapRateOracle — ` +
            `createMarket will revert E613/E614. Add a raw-quote (un-bumped) oracle for the floating slot. Skipping.`,
        );
        failRow(cfg.id);
        continue;
      }

      const tupleKey = tupleOf(
        referenceRateOracle,
        baseSwapRateOracle,
        floatingBaseSwapRateOracle,
        swapToken,
        cfg.swapTerm,
        fixedRiskPremiumOracle,
        floatingRiskPremiumOracle,
        cfg.earlyExitAllowed,
        // No pair on a legacy SwapCore is capped, so a row created there matches uncapped.
        legacyCreate ? false : cfg.capEarlyExitGain,
      );
      // A row asking for a protection this SwapCore lacks still matches its existing pair (which
      // lacks it too), but that pair is never seeded: the LP funds would land without it.
      const unsupportedPolicy =
        legacyCreate &&
        ((cfg.earlyExitAllowed && cfg.capEarlyExitGain) || hre.ethers.parseUnits(cfg.buyRateLimitWad, 18) !== 0n);
      if (existingByTuple.has(tupleKey)) {
        console.log(
          `   ⏭  already exists — skipping create` +
            (unsupportedPolicy ? ` (the pair has no gain cap / buy-rate limit; the row asks for them)` : ""),
        );
        skipped++;
        if (seedLp && unsupportedPolicy) {
          console.log(`   ⚠️  not seeding LP into a pair without the row's gain cap / buy-rate limit`);
          skippedLp += existingByTuple.get(tupleKey)!.length;
        } else if (seedLp) {
          for (const id of existingByTuple.get(tupleKey)!) {
            const result = await seedMarketLp(hre, SwapCore, deployer, id, swapToken, seedLp, dryRun);
            if (result === "seeded") seededLp++;
            else skippedLp++;
          }
        }
        continue;
      }

      if (unsupportedPolicy) {
        console.log(
          `   ⚠️  row sets capEarlyExitGain or a non-zero buyRateLimitWad, which this SwapCore cannot take — ` +
            `set them to false / "0" to create it without them. Skipping.`,
        );
        failRow(cfg.id);
        continue;
      }

      // Bucket geometry is pure config — check it before any RPC probe. The default interval is
      // the finest E729-legal one; an explicit numBuckets may only ADD slots beyond the E705 minimum.
      const bucketInterval =
        cfg.bucketInterval ?? Math.max(MIN_BUCKET_INTERVAL, Math.ceil(cfg.swapTerm / MAX_ACTIVE_WINDOWS));
      const numBuckets = cfg.numBuckets ?? Math.ceil(cfg.swapTerm / bucketInterval) + 1;
      const bucketError = bucketParamsError(cfg.swapTerm, bucketInterval, numBuckets);
      if (bucketError) {
        console.log(`   ⚠️  ${bucketError} — skipping`);
        failRow(cfg.id);
        continue;
      }

      // POLICY (audit finding): a Cumulative-convention reference oracle must be the
      // raw first-party cumulative adapter — NEVER an upgradable wrapper. RateIndexLib
      // keys history on the oracle address and stores the absolute index level, so
      // repointing a wrapper's downstream would splice two unrelated accumulators
      // (phantom accrual up, clamp-frozen index down), and the wrapper's emergency
      // cutoff would brick settlement (E606).
      if (cfg.rateConvention === 0) {
        const wrapperDownstream = await detectUpgradableWrapper(hre, referenceRateOracle);
        if (wrapperDownstream !== null) {
          console.log(
            `   ⚠️  referenceRateOracle ${referenceRateOracle} is an upgradable oracle wrapper ` +
              `(downstream() = ${wrapperDownstream}). Cumulative reference rates must point ` +
              `DIRECTLY at the first-party cumulative adapter (audit finding). Fix the config — skipping.`,
          );
          failRow(cfg.id);
          continue;
        }
      }

      // Reference oracles use one of two interfaces depending on rateConvention:
      //   - Cumulative (0): ICumulativeRateOracle.getCumulativeIndex()
      //   - SpotRate (1) / SpotCompoundRate (2): IRateOracle.getRate()
      // Calling the wrong one reverts, so dispatch by convention.
      try {
        let isValid: boolean;
        if (cfg.rateConvention === 0) {
          const oracle = await hre.ethers.getContractAt("ICumulativeRateOracle", referenceRateOracle);
          [, isValid] = await oracle.getCumulativeIndex();
        } else {
          const oracle = await hre.ethers.getContractAt("IRateOracle", referenceRateOracle);
          [, isValid] = await oracle.getRate();
        }
        if (!isValid) {
          console.log(`   ⚠️  reference oracle reports !isValid — skipping`);
          failRow(cfg.id);
          continue;
        }
      } catch (err) {
        console.log(`   ⚠️  oracle sanity check failed: ${(err as Error).message} — skipping`);
        failRow(cfg.id);
        continue;
      }

      if (
        !(await premiumReadsValid(hre, "fixedRiskPremiumOracle", fixedRiskPremiumOracle)) ||
        !(await premiumReadsValid(hre, "floatingRiskPremiumOracle", floatingRiskPremiumOracle))
      ) {
        failRow(cfg.id);
        continue;
      }

      const params = {
        referenceRateOracle,
        baseSwapRateOracle,
        floatingBaseSwapRateOracle,
        swapToken,
        leverageMultiplier: hre.ethers.parseUnits(cfg.leverageMultiplier, 18),
        swapTerm: cfg.swapTerm,
        utilFeeSlopeWad: hre.ethers.parseUnits(cfg.utilFeeSlopeWad, 18),
        kinkUtilization: hre.ethers.parseUnits(cfg.kinkUtilization, 18),
        maxKinkFeeWad: hre.ethers.parseUnits(cfg.maxKinkFeeWad, 18),
        earlyExitAllowed: cfg.earlyExitAllowed,
        earlyExitFee: hre.ethers.parseUnits(cfg.earlyExitFee, 18),
        liquidationIncentive: hre.ethers.parseUnits(cfg.liquidationIncentive, 18),
        numBuckets,
        bucketInterval,
        fixedRiskPremiumOracle,
        floatingRiskPremiumOracle,
        lpWhitelistEnabled: cfg.lpWhitelistEnabled,
        minCollateral: BigInt(cfg.minCollateral),
        rateConvention: cfg.rateConvention,
        buyRateLimitWad: hre.ethers.parseUnits(cfg.buyRateLimitWad, 18),
        capEarlyExitGain: cfg.capEarlyExitGain,
      };

      if (dryRun) {
        console.log(`   would call SwapCore.createMarket with:`);
        for (const [k, v] of Object.entries(params)) console.log(`      ${k}: ${v}`);
        continue;
      }

      // Live networks run with gas "auto", so a revert surfaces at estimateGas and the tx is
      // never broadcast — but it would throw out of this loop. Name it and move on to the next row.
      let receipt: ContractTransactionReceipt | null;
      try {
        // createMarket pulls the fee from msg.sender into SwapCore. Approve exactly the fee per
        // row (each create consumes it); zero a short non-zero allowance first for USDT-style tokens.
        if (maxFeeAmount > 0n) {
          const feeToken = await hre.ethers.getContractAt(
            [
              "function allowance(address,address) view returns (uint256)",
              "function approve(address,uint256) returns (bool)",
            ],
            expectedFeeToken,
            await hre.ethers.getSigner(deployer),
          );
          const spender = await SwapCore.getAddress();
          const feeAllowance: bigint = await feeToken.allowance(deployer, spender);
          if (feeAllowance < maxFeeAmount) {
            if (feeAllowance > 0n) await (await feeToken.approve(spender, 0n)).wait();
            await (await feeToken.approve(spender, maxFeeAmount)).wait();
            console.log(`   ✅ approved ${maxFeeAmount} of ${expectedFeeToken} to SwapCore for the creation fee`);
          }
        }

        // The typechain signature is the current 24-arg one; the legacy call drops two of them.
        const createMarket = SwapCore.getFunction("createMarket") as unknown as (
          ...args: unknown[]
        ) => Promise<ContractTransactionResponse>;
        const tx = await createMarket(
          params.referenceRateOracle,
          params.baseSwapRateOracle, // fixedBaseSwapRateOracle
          params.floatingBaseSwapRateOracle, // floatingBaseSwapRateOracle
          params.swapToken,
          params.leverageMultiplier,
          params.swapTerm,
          params.utilFeeSlopeWad,
          params.kinkUtilization,
          params.maxKinkFeeWad,
          params.earlyExitAllowed,
          params.earlyExitFee,
          params.liquidationIncentive,
          params.numBuckets,
          params.bucketInterval,
          params.fixedRiskPremiumOracle,
          params.floatingRiskPremiumOracle,
          params.lpWhitelistEnabled,
          params.minCollateral,
          params.rateConvention,
          ...(legacyCreate ? [] : [params.buyRateLimitWad, params.capEarlyExitGain]),
          expectedFeeToken, // expectedFeeToken (live Admin config, read above)
          maxFeeAmount, // maxFeeAmount
          feeDeadline, // deadline
        );
        receipt = await tx.wait();
      } catch (err) {
        console.log(`   ⚠️  createMarket ${await describeRevert(hre, err)} — skipping`);
        failRow(cfg.id);
        continue;
      }
      // Parse MarketCreated events from this tx — createMarket emits one per leg
      // (BUY_FIXED then BUY_FLOATING). This is robust against concurrent creators
      // or other market activity racing with this tx.
      const createdMarkets = (receipt?.logs ?? [])
        .map(log => {
          try {
            return SwapCore.interface.parseLog({ topics: [...log.topics], data: log.data });
          } catch {
            return null;
          }
        })
        .filter((parsed): parsed is NonNullable<typeof parsed> => parsed?.name === "MarketCreated")
        .map(parsed => ({
          marketId: parsed.args.marketId as string,
          rateType: Number(parsed.args.rateType),
        }));

      const fixedId = createdMarkets.find(m => m.rateType === 0)?.marketId;
      const floatingId = createdMarkets.find(m => m.rateType === 1)?.marketId;
      console.log(`   ✅ created in tx ${receipt?.hash}`);
      console.log(`      fixed:    ${fixedId ?? "<MarketCreated event not found>"}`);
      console.log(`      floating: ${floatingId ?? "<MarketCreated event not found>"}`);

      const createdIds = [fixedId, floatingId].filter((id): id is string => !!id);
      existingByTuple.set(tupleKey, createdIds);
      created++;

      if (seedLp) {
        for (const id of createdIds) {
          const result = await seedMarketLp(hre, SwapCore, deployer, id, swapToken, seedLp, dryRun);
          if (result === "seeded") seededLp++;
          else skippedLp++;
        }
      }
    }

    const seedSummary = seedLp ? `, lp-seeded=${seededLp}, lp-skipped=${skippedLp}` : "";
    console.log(
      `\n📊 Summary: created=${created}, skipped(existing)=${skipped}, failed(sanity-check)=${failed}, total-targeted=${wanted.length}${seedSummary}`,
    );
    // Re-list the rows that did not get created. Each printed a warning where it failed, but that
    // scrolls away; without this a targeted market silently missing from the run looks identical to
    // one that was never in the config.
    if (failedIds.length > 0) {
      console.log(`   ⚠️  NOT created (see the warning above each): ${failedIds.join(", ")}`);
    }
  });
