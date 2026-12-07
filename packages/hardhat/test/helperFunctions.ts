import { BuyerPosition, LpPosition, Market, marketPositions, MarketRole, swapPositions, userSwaps } from "./Types";

const WAD = BigInt(1e18); // Standard WAD precision for all internal math

export function getLpSharesInMarket(marketId: string, lpAddress: string): bigint {
  const lpPosition = marketPositions[marketId]?.[lpAddress]?.[MarketRole.LP] as LpPosition;
  return lpPosition?.marketShares?.[marketId] || 0n;
}

export function generateSwapId(marketId: string, userAddress: string): string {
  const timestamp = Date.now();
  const random = Math.random().toString(36).substr(2, 9);
  return `${marketId}_${userAddress}_${timestamp}_${random}`;
}

export function isUserLpInMarket(market: Market, userAddress: string): boolean {
  const lpPosition = marketPositions[market.id]?.[userAddress]?.[MarketRole.LP] as LpPosition;

  if (!lpPosition) {
    return false;
  }

  // Check if LP has active market shares
  const hasActiveShares = (lpPosition.marketShares?.[market.id] || 0n) > 0n;

  // Check if LP has outstanding obligation shares
  const hasObligationShares = (lpPosition.obligationShares?.[market.id] || 0n) > 0n;

  // User is an LP if they have ANY of: active shares, obligation shares, or active swaps
  return hasActiveShares || hasObligationShares;
}

// Helper functions
export function ensureUserPaymentBalance(market: Market, userAddress: string): void {
  // Create market entry if needed
  if (!marketPositions[market.id]) {
    marketPositions[market.id] = {};
  }

  // Create user entry if needed
  if (!marketPositions[market.id][userAddress]) {
    marketPositions[market.id][userAddress] = {};
  }

  // Initialize payment balance if needed
  if (marketPositions[market.id][userAddress].paymentTokenBalance === undefined) {
    marketPositions[market.id][userAddress].paymentTokenBalance = 0n;
  }

  // Ensure both position types exist for payment tracking
  if (!marketPositions[market.id][userAddress][MarketRole.Buyer]) {
    marketPositions[market.id][userAddress][MarketRole.Buyer] = new BuyerPosition();
  }

  if (!marketPositions[market.id][userAddress][MarketRole.LP]) {
    marketPositions[market.id][userAddress][MarketRole.LP] = new LpPosition();
  }
}

// Placeholder for the transferTokensToUser function
export function transferTokensToUser(
  tokenAddress: string,
  fromAddress: string,
  toAddress: string,
  amount: bigint,
): void {
  // Implementation will be added later
  console.log(`Transferring ${amount} tokens from ${fromAddress} to ${toAddress}`);
}

// Placeholder for the transferCollateralTokenFrom function
export function transferCollateralTokenFrom(
  tokenAddress: string,
  fromAddress: string,
  toAddress: string,
  amount: bigint,
): void {
  // Implementation will be added later
  console.log(`Transferring ${amount} tokens from ${fromAddress} to ${toAddress}`);
}

// Function to initialize application state
export function initializeApp(markets: Record<string, Market>): void {
  loadMarketPositions();

  // Initialize tracking arrays for any existing markets
  Object.values(markets).forEach(market => {
    if (!market.cumulativePaymentHistory) {
      market.cumulativePaymentHistory = [];
    }
    if (!market.cumulativeLpObligationHistory) {
      market.cumulativeLpObligationHistory = [];
    }
  });
}

// Function to load market positions from storage or API
export function loadMarketPositions(): void {
  // Example: Load from localStorage
  const storedPositions = localStorage.getItem("marketPositions");
  if (storedPositions) {
    const parsedPositions = JSON.parse(storedPositions);

    Object.keys(parsedPositions).forEach(marketId => {
      marketPositions[marketId] = {};

      Object.keys(parsedPositions[marketId]).forEach(userAddress => {
        marketPositions[marketId][userAddress] = {};

        // Check if there are buyer positions
        if (parsedPositions[marketId][userAddress][MarketRole.Buyer]) {
          const buyerData = parsedPositions[marketId][userAddress][MarketRole.Buyer];
          marketPositions[marketId][userAddress][MarketRole.Buyer] = new BuyerPosition();
          marketPositions[marketId][userAddress][MarketRole.Buyer].collateralBalance = BigInt(
            buyerData.collateralBalance,
          );
        }

        // Check if there are LP positions
        if (parsedPositions[marketId][userAddress][MarketRole.LP]) {
          const lpData = parsedPositions[marketId][userAddress][MarketRole.LP];
          marketPositions[marketId][userAddress][MarketRole.LP] = new LpPosition();
          marketPositions[marketId][userAddress][MarketRole.LP].collateralBalance = BigInt(lpData.collateralBalance);
        }
      });
    });
  }
}

// Add new function to update cumulative collateral release:
export function updateCumulativeCollateralRelease(market: Market, collateralAmount: bigint): void {
  console.log("updateCumulativeCollateralRelease called with:", collateralAmount.toString());
  console.log("market.totalLpShares:", market.totalLpShares.toString());
  if (collateralAmount <= 0n || market.totalLpShares === 0n) return;

  // Calculate collateral release per LP share (using WAD precision)
  const collateralPerShare = (collateralAmount * WAD) / market.totalLpShares;

  // Update cumulative collateral release per share
  market.cumulativeReleasableCollateralPerShare += collateralPerShare;

  // Record this update in the collateral release history
  market.cumulativeCollateralReleaseHistory.push({
    index: market.collateralReleaseIndex,
    timestamp: BigInt(Math.floor(Date.now() / 1000)),
    cumulativeReleasableCollateralPerShare: market.cumulativeReleasableCollateralPerShare,
  });

  market.collateralReleaseIndex += 1n;
  console.log(
    "Updated cumulativeReleasableCollateralPerShare to:",
    market.cumulativeReleasableCollateralPerShare.toString(),
  );
}

export function cleanupExpiredSwaps(market: Market, userAddress: string): number {
  const userSwapIds = userSwaps[market.id]?.[userAddress] || [];
  const activeSwapIds = userSwapIds.filter(swapId => {
    const swap = swapPositions[swapId];
    return swap && (swap.duePaymentObligation > 0n || swap.collateralBalance > 0n);
  });

  // Remove expired swaps from swapPositions
  userSwapIds.forEach(swapId => {
    if (!activeSwapIds.includes(swapId)) {
      delete swapPositions[swapId];
    }
  });

  // Update userSwaps array
  userSwaps[market.id][userAddress] = activeSwapIds;

  return userSwapIds.length - activeSwapIds.length; // cleaned count
}
