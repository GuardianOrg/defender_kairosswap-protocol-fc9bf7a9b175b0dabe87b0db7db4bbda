import { updateRateIndex } from "./accrueSwapPayments";
import { generateSwapId } from "./helperFunctions";
import { calculateBuyerCollateral, calculateLPCollateral, calculateSwapInterestRate } from "./SwapFormulas";
import {
  BuyerPosition,
  LpPosition,
  Market,
  marketIds,
  MarketRole,
  SwapPosition,
  marketPositions,
  swapPositions,
  userSwaps,
} from "./Types";

const POOL_FEE = BigInt("10000");
const BASE_RATE = BigInt("67800");

function buySwap(market: Market, notionalAmount: bigint, userAddress: string): void {
  if (!marketIds[market.id]) throw new Error("Market not created");
  if (notionalAmount <= 0) throw new Error("Zero assets");
  if (notionalAmount > market.availableLiquidity) {
    console.log("insuff liq", notionalAmount, market.availableLiquidity);
    throw new Error("Insufficient liquidity");
  }

  // Get buyer position and validate
  const buyerPosition = marketPositions[market.id]?.[userAddress]?.[MarketRole.Buyer] as BuyerPosition;
  if (!buyerPosition) throw new Error("No buyer position found");

  // Calculate required collateral and rates
  const poolFee = POOL_FEE;
  const baseRate = BASE_RATE;
  const swapRate = calculateSwapInterestRate(baseRate, poolFee, market.feeSpread);
  // New signature: calculateBuyerCollateral(notional, baseRate, utilFee, feeSpread, riskPremium, term, leverageMultiplier)
  const riskPremium = BigInt(0);
  const buyerCollateral = calculateBuyerCollateral(
    notionalAmount,
    baseRate,
    poolFee,
    market.feeSpread,
    riskPremium,
    market.swapTerm,
    market.leverageMultiplier,
  );

  // Validate buyer has enough collateral
  if (buyerCollateral > buyerPosition.collateralBalance) {
    throw new Error("Insufficient buyer collateral");
  }

  // Accrue swap payments
  updateRateIndex(market);

  // Calculate total LP collateral requirement for this swap
  const totalLpCollateralRequired = calculateLPCollateral(
    notionalAmount,
    baseRate,
    market.swapTerm,
    market.leverageMultiplier,
  );

  // Get all qualifying LPs and calculate total available collateral
  const allLPs = Object.entries(marketPositions[market.id] || {}).filter(([addr, user]) => {
    const lpPos = user[MarketRole.LP] as LpPosition;
    return addr !== userAddress && lpPos && lpPos.collateralBalance > 0n;
  });

  if (allLPs.length === 0) {
    throw new Error("No LPs with sufficient collateral found");
  }

  const totalAvailableCollateral = allLPs.reduce((sum, [, user]) => {
    const lpPos = user[MarketRole.LP] as LpPosition;
    return sum + lpPos.collateralBalance;
  }, 0n);

  // Validate total LP collateral is sufficient
  if (totalLpCollateralRequired > totalAvailableCollateral) {
    throw new Error("Insufficient total LP collateral across all LPs");
  }

  // Initialize pool collateral tracking if needed
  if (!market.totalPoolCollateralLocked) {
    market.totalPoolCollateralLocked = 0n;
  }

  // Generate unique swap ID and set up data structures
  const swapId = generateSwapId(market.id, userAddress);

  // Initialize userSwaps structure if needed
  if (!userSwaps[market.id]) {
    userSwaps[market.id] = {};
  }
  if (!userSwaps[market.id][userAddress]) {
    userSwaps[market.id][userAddress] = [];
  }

  // Create buyer swap position
  const currentTimestamp = BigInt(Math.floor(Date.now() / 1000));

  const buyerSwapPosition = new SwapPosition();
  buyerSwapPosition.swapId = swapId;
  buyerSwapPosition.userAddress = userAddress;
  buyerSwapPosition.collateralBalance = buyerCollateral;
  buyerSwapPosition.notionalAmount = notionalAmount;
  buyerSwapPosition.swapRate = swapRate;
  buyerSwapPosition.entryTimestamp = currentTimestamp;
  buyerSwapPosition.swapTerm = market.swapTerm;
  buyerSwapPosition.entryFloatingIndex = market.cumulativeFloatingIndex;
  buyerSwapPosition.entryFixedIndex = market.cumulativeFixedIndex;
  buyerSwapPosition.totalLpCollateralBacking = totalLpCollateralRequired;

  // Store in both data structures
  swapPositions[swapId] = buyerSwapPosition;
  userSwaps[market.id][userAddress].push(swapId);

  // Update buyer position
  buyerPosition.collateralBalance -= buyerCollateral;

  // Update LP market shares proportionally (for collateral release tracking)
  allLPs.forEach(([lpAddress, user]) => {
    const lpPos = user[MarketRole.LP] as LpPosition;
    const lpProportion = lpPos.collateralBalance / totalAvailableCollateral;
    const lpNotionalShare = notionalAmount * lpProportion;

    // Initialize market shares if needed
    if (!lpPos.marketShares) lpPos.marketShares = {};
    if (!lpPos.marketShares[market.id]) lpPos.marketShares[market.id] = 0n;

    // Update LP's market shares (for collateral release tracking)
    lpPos.marketShares[market.id] += lpNotionalShare;

    console.log(
      `LP ${lpAddress} allocated ${lpNotionalShare.toString()} shares (total: ${lpPos.marketShares[market.id].toString()})`,
    );
  });

  // Pool-based collateral allocation
  market.totalPoolCollateralLocked += totalLpCollateralRequired;
  market.totalLpShares += notionalAmount;
  market.totalNotionalAmount += notionalAmount;
  market.availableLiquidity -= notionalAmount;

  console.log(`Swap created: ${notionalAmount.toString()} notional allocated to pool (swap ID: ${swapId})`);
}
export { buySwap, swapPositions };
