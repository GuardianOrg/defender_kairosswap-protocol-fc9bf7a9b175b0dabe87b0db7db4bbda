import { task, types } from "hardhat/config";

// One-shot funder for existing test markets. Mints the swap token (assumed
// MockERC20 — i.e. the dev/sepolia path), approves SwapCore, then supplies LP
// collateral for every market returned by `getAllMarketIds()`.
//
// Idempotent-ish: skips markets whose pool already holds at least `--min` token
// units. Defaults to a random 10k–100k per market (matches what the original
// deploy script intended).
//
// Usage (encrypted-PK flow):
//   pnpm run deploy fund-test-markets --network sepolia
//   pnpm run deploy fund-test-markets --network sepolia --amount 50000 --dry-run

task("fund-test-markets", "Supply LP collateral to every existing market on SwapCore")
  .addOptionalParam(
    "amount",
    "Fixed amount per market in whole token units (e.g. 50000 = 50k USDC). Omit for randomized 10k–100k.",
    undefined,
    types.string,
  )
  .addOptionalParam(
    "min",
    "Skip markets whose pool already holds at least this amount (whole units)",
    "1",
    types.string,
  )
  .addFlag("dryRun", "Print what would happen without sending transactions")
  .setAction(async ({ amount, min, dryRun }, hre) => {
    const { deployer } = await hre.getNamedAccounts();
    const chainId = Number(await hre.getChainId());
    console.log(`🌐 Network: ${hre.network.name} (chainId ${chainId})`);
    console.log(`👤 Deployer: ${deployer}`);
    if (dryRun) console.log(`🟡 DRY RUN — no transactions will be sent`);

    const swapCoreDep = await hre.deployments.get("SwapCore");
    const swapCore = await hre.ethers.getContractAt("SwapCore", swapCoreDep.address);

    const ids = await swapCore.getAllMarketIds();
    if (ids.length === 0) {
      console.log("ℹ️  No markets on SwapCore — nothing to fund.");
      return;
    }
    console.log(`📊 Found ${ids.length} markets`);

    // Group markets by swap token so we mint/approve once per token.
    const byToken = new Map<string, string[]>();
    const marketSwapToken = new Map<string, string>();
    for (const id of ids) {
      const m = await swapCore.markets(id);
      const tok = m.swapToken.toLowerCase();
      marketSwapToken.set(id, tok);
      if (!byToken.has(tok)) byToken.set(tok, []);
      byToken.get(tok)!.push(id);
    }

    for (const [tokenAddr, marketIds] of byToken.entries()) {
      const token = await hre.ethers.getContractAt("MockERC20", tokenAddr);
      const decimals = Number(await token.decimals());
      const symbol = await token.symbol().catch(() => "?");
      const minUnits = hre.ethers.parseUnits(min, decimals);
      console.log(`\n💱 Token ${symbol} (${tokenAddr}, ${decimals}d) — ${marketIds.length} markets`);

      // Filter out markets that already hold >= min
      const toFund: { id: string; amount: bigint }[] = [];
      for (const id of marketIds) {
        const lpAvail = await swapCore.totalLPAvailableCollateral(id);
        if (lpAvail >= minUnits) {
          console.log(
            `   ⏭  ${id.slice(0, 18)}…  already has ${hre.ethers.formatUnits(lpAvail, decimals)} — skipping`,
          );
          continue;
        }
        let amt: bigint;
        if (amount) {
          amt = hre.ethers.parseUnits(amount, decimals);
        } else {
          const rand = Math.floor(Math.random() * 90_000) + 10_000; // 10k–100k
          amt = hre.ethers.parseUnits(String(rand), decimals);
        }
        toFund.push({ id, amount: amt });
      }
      if (toFund.length === 0) {
        console.log("   (all markets already funded above --min)");
        continue;
      }

      const total = toFund.reduce((s, x) => s + x.amount, 0n);
      console.log(
        `   total needed: ${hre.ethers.formatUnits(total, decimals)} ${symbol} across ${toFund.length} markets`,
      );

      if (dryRun) {
        for (const { id, amount: amt } of toFund) {
          console.log(`   would supply ${hre.ethers.formatUnits(amt, decimals)} ${symbol} to ${id.slice(0, 18)}…`);
        }
        continue;
      }

      // Ensure deployer balance + allowance
      const balance = await token.balanceOf(deployer);
      if (balance < total) {
        const shortfall = total - balance;
        console.log(`   💰 Minting ${hre.ethers.formatUnits(shortfall, decimals)} ${symbol} to deployer`);
        const tx = await token.mintOwner(deployer, shortfall);
        await tx.wait();
      }
      const allowance = await token.allowance(deployer, swapCore.target);
      if (allowance < total) {
        console.log(`   🔐 Approving SwapCore for ${hre.ethers.formatUnits(total, decimals)} ${symbol}`);
        const tx = await token.approve(swapCore.target, hre.ethers.MaxUint256);
        await tx.wait();
      }

      // Supply per market.
      //
      // Paired (BUY_FIXED, BUY_FLOATING) markets share a pool: once the first side is
      // seeded, supplying the second side takes the mark-to-market path (~317k gas, with
      // inner oracle staticcalls) instead of the empty-pool path (~179k). Auto gas
      // estimation can race the first deposit and estimate the cheap path, starving the
      // inner oracle call (EIP-150 63/64 rule) → it returns empty → `FailedInnerCall`.
      // Pin an explicit limit well above the MtM-path cost to make seeding deterministic.
      const SUPPLY_GAS_LIMIT = 600_000n;
      for (const { id, amount: amt } of toFund) {
        try {
          const tx = await swapCore.supplyCollateral(id, amt, deployer, 0, { gasLimit: SUPPLY_GAS_LIMIT });
          await tx.wait();
          console.log(`   ✅ ${hre.ethers.formatUnits(amt, decimals)} ${symbol} → ${id.slice(0, 18)}…`);
        } catch (e: any) {
          console.log(`   ❌ ${id.slice(0, 18)}… — ${e.shortMessage ?? e.message?.slice(0, 80) ?? "supply reverted"}`);
        }
      }
    }
  });
