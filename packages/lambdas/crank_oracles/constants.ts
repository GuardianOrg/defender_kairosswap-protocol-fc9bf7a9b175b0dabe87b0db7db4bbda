// Re-export NETWORK_CONFIGS from shared so existing imports keep working
export { NETWORK_CONFIGS } from "../shared";

// 0x86473159243118A2a585AB9A0281F34D0274CbeF
export const ORACLE_OWNER_SEED = process.env.INSECURE_TEST_SEED;

export let ST_LOUIS_FED_API_KEY = process.env.ST_LOUIS_FED_API_KEY;

const PYTH_BASE = "0x8250f4aF4B972684F7b336503E2D6dFeDeB1487a";
const PYTH_SEPOLIA = "0x26DD80569a8B23768A1d80869Ed7339e07595E85";

export const PYTH_FEED_SOFR = "0x0f5fd558019a7cad9eaa012cd7228c65f2b7ed31db3f66ec557087a769df0f67";
export const PYTH_FEED_10YR_TREASURY = "0x9c196541230ba421baa2a499214564312a46bb47fb6b61ef63db2f70d3ce34c1";

export const SWAP_CORE_CONTRACTS = {
  // sepolia: "0x652C91cd2356feE8857Dc9FD69Cb036B53741725",
  // TODO: NEEDS NEW ABI BEFORE RUNNING AGAIN
  base: "0x43AA61834a0beBdC2023a0140aCFAb00A675EE90",
};

// SwapCore contract addresses by network
export const ORACLE_CONTRACTS: Record<
  string,
  { oracle: string; type: string; maxAgeSec: number; maxDeltaBps: number; feedId?: string }[]
> = {
  // SOFR Mock
  //   1. KairosOracle_SOFR
  //   Address: 0xDEB63f99cd5A28E8D5fd1eD53C70b42bd189f4c7
  //   Description: Secured Overnight Financing Rate (SOFR)
  //   Gas Used: 489747

  // 2. KairosOracle_US30yrMortgage
  //   Address: 0x76C63eCb07432A68b8E7bae9A9EAd64485353bDD
  //   Description: US 30yr Mortgage Rate
  //   Gas Used: 444901

  // 3. KairosOracle_Aave
  //   Address: 0xBe51A93292Da6358108674B70163B58530cBDCa2
  //   Description: Aave USDC Borrow APR
  //   Gas Used: 444877
  // sepolia: [
  //   {
  //     oracle: PYTH_SEPOLIA,
  //     type: "SOFR",
  //     feedId: PYTH_FEED_SOFR,
  //     maxAgeSec: 60 * 60 * 24,
  //     maxDeltaBps: 25, // 0.25%
  //   },
  //   {
  //     oracle: PYTH_SEPOLIA,
  //     type: "US10YRTreasury",
  //     feedId: PYTH_FEED_10YR_TREASURY,
  //     maxAgeSec: 60 * 10, // ten minutes
  //     maxDeltaBps: 25, // 0.25%
  //   },
  //   // {
  //   //   oracle: "0x384e19879d9797A3F36923265c2EF27d7783E31c",
  //   //   type: "US30yrMortgage",
  //   //   maxAgeSec: 60 * 60 * 24,
  //   //   maxDeltaBps: 25, // 0.25%
  //   // },
  //   // {
  //   //   oracle: "0x78e1D54048F22ccca7c0eA52fB3DF43E0a68fF8a",
  //   //   type: "SOFR",
  //   //   maxAgeSec: 60 * 60 * 24,
  //   //   maxDeltaBps: 25, // 0.25%
  //   // },
  //   {
  //     oracle: "0x76C63eCb07432A68b8E7bae9A9EAd64485353bDD",
  //     type: "US30yrMortgage", // new wrapper
  //     maxAgeSec: 60 * 60 * 24,
  //     maxDeltaBps: 25, // 0.25%
  //   },
  //   {
  //     oracle: "0xDEB63f99cd5A28E8D5fd1eD53C70b42bd189f4c7",
  //     type: "SOFR", // new wrapper
  //     maxAgeSec: 60 * 60 * 24,
  //     maxDeltaBps: 25, // 0.25%
  //   },
  //   {
  //     oracle: "0xBe51A93292Da6358108674B70163B58530cBDCa2",
  //     type: "AAVE",
  //     maxAgeSec: 60 * 60, // 1 hour
  //     maxDeltaBps: 500, // 0.5%
  //   },
  // ],
  base: [
    //     1. KairosOracle_SOFR
    //    Address: 0xF2FB84cC6cfB178EF4c9F559A1beaaD2A698457E
    //    Description: Secured Overnight Financing Rate (SOFR)
    //    Gas Used: 489747
    // 2. KairosOracle_US30yrMortgage
    //    Address: 0x91a42cAEB51C016465A99396aF63cAe2D5Ac8bC0
    //    Description: US 30yr Mortgage Rate
    //    Gas Used: 444901
    // 3. KairosOracle_Aave
    //    Address: 0x6da16D5A9A1d5Cc52bBAA583bE0b02871a391d39
    //    Description: Aave USDC Borrow APR
    //    Gas Used: 444877
    // {
    //   oracle: PYTH_BASE,
    //   type: "SOFR",
    //   feedId: PYTH_FEED_SOFR,
    //   maxAgeSec: 60 * 60 * 24,
    //   maxDeltaBps: 25, // 0.25%
    // },
    // {
    //   oracle: PYTH_BASE,
    //   type: "US10YRTreasury",
    //   feedId: PYTH_FEED_10YR_TREASURY,
    //   maxAgeSec: 60 * 60, // 1 hour — session-based feed, delta check handles intra-session moves
    //   maxDeltaBps: 25, // 0.25%
    // },
    // {
    //   oracle: "0x91a42cAEB51C016465A99396aF63cAe2D5Ac8bC0",
    //   type: "US30yrMortgage", // new wrapper
    //   maxAgeSec: 60 * 60 * 24,
    //   maxDeltaBps: 25, // 0.25%
    // },
    // {
    //   oracle: "0xF2FB84cC6cfB178EF4c9F559A1beaaD2A698457E",
    //   type: "SOFR", // new wrapper
    //   maxAgeSec: 60 * 60 * 24,
    //   maxDeltaBps: 25, // 0.25%
    // },
    // {
    //   oracle: "0x6da16D5A9A1d5Cc52bBAA583bE0b02871a391d39",
    //   type: "AAVE",
    //   maxAgeSec: 60 * 59, // 59min
    //   maxDeltaBps: 25, // 0.25%
    // },
    //     1. KairosOracle_Morpho
    //    Address: 0x74d6E97Fc927A1599dc0488bE768951699960e2C
    //    Description: Morpho USDC/cbBTC Borrow APR
    //    Gas Used: 444973
    // 2. KairosOracle_Compound
    //    Address: 0x4789dC31aa8d22298275292F95b57dd8526c7955
    //    Description: Compound USDC Borrow APR
    //    Gas Used: 444925
    // {
    //   oracle: "0x74d6E97Fc927A1599dc0488bE768951699960e2C",
    //   type: "MORPHO",
    //   maxAgeSec: 60 * 59, // 59min
    //   maxDeltaBps: 25, // 0.25%
    // },
    // {
    //   oracle: "0x4789dC31aa8d22298275292F95b57dd8526c7955",
    //   type: "COMPOUND",
    //   maxAgeSec: 60 * 59, // 59min
    //   maxDeltaBps: 25, // 0.25%
    // },
    // {
    //   oracle: "0x43cc1950F92d651E625B95c3Ed24a100e9DF010d",
    //   type: "ETHENA",
    //   // rate api may be hourly, so we need to update more frequently
    //   maxAgeSec: 60 * 59, // 59min
    //   maxDeltaBps: 25, // 0.25%
    // },
    // {
    //   oracle: "0xe492822Cf8Eb37b6c3CffA905Be02C139237A16c",
    //   type: "HYPERBTC",
    //   maxAgeSec: 60 * 10, // 10 minutes
    //   maxDeltaBps: 10, // 0.01%
    // },
    // {
    //   // TWAP ORACLE
    //   oracle: "0x2B545A6c18413D14938174a687D16FFb89fa3C35",
    //   type: "HYPERBTCTWAR",
    //   maxAgeSec: 60 * 10, // 10 minutes
    //   maxDeltaBps: 10, // 0.01%
    // },
  ],
  // Add other networks as they are deployed
  // mainnet: '0x...',
  // base: '0x...',
  // arbitrum: '0x...',
  // optimism: '0x...'
};

export const SWAP_CORE_ABI = [
  {
    inputs: [
      {
        internalType: "address",
        name: "_whitelist",
        type: "address",
      },
      {
        internalType: "address",
        name: "_admin",
        type: "address",
      },
    ],
    stateMutability: "nonpayable",
    type: "constructor",
  },
  {
    inputs: [
      {
        internalType: "address",
        name: "target",
        type: "address",
      },
    ],
    name: "AddressEmptyCode",
    type: "error",
  },
  {
    inputs: [
      {
        internalType: "address",
        name: "account",
        type: "address",
      },
    ],
    name: "AddressInsufficientBalance",
    type: "error",
  },
  {
    inputs: [],
    name: "E100",
    type: "error",
  },
  {
    inputs: [],
    name: "E101",
    type: "error",
  },
  {
    inputs: [],
    name: "E102",
    type: "error",
  },
  {
    inputs: [],
    name: "E200",
    type: "error",
  },
  {
    inputs: [],
    name: "E201",
    type: "error",
  },
  {
    inputs: [],
    name: "E202",
    type: "error",
  },
  {
    inputs: [],
    name: "E203",
    type: "error",
  },
  {
    inputs: [],
    name: "E204",
    type: "error",
  },
  {
    inputs: [],
    name: "E300",
    type: "error",
  },
  {
    inputs: [],
    name: "E301",
    type: "error",
  },
  {
    inputs: [],
    name: "E302",
    type: "error",
  },
  {
    inputs: [],
    name: "E303",
    type: "error",
  },
  {
    inputs: [],
    name: "E304",
    type: "error",
  },
  {
    inputs: [],
    name: "E305",
    type: "error",
  },
  {
    inputs: [],
    name: "E400",
    type: "error",
  },
  {
    inputs: [],
    name: "E401",
    type: "error",
  },
  {
    inputs: [
      {
        internalType: "uint256",
        name: "balance",
        type: "uint256",
      },
      {
        internalType: "uint256",
        name: "required",
        type: "uint256",
      },
    ],
    name: "E403",
    type: "error",
  },
  {
    inputs: [],
    name: "E404",
    type: "error",
  },
  {
    inputs: [],
    name: "E405",
    type: "error",
  },
  {
    inputs: [],
    name: "E406",
    type: "error",
  },
  {
    inputs: [],
    name: "E407",
    type: "error",
  },
  {
    inputs: [],
    name: "E408",
    type: "error",
  },
  {
    inputs: [],
    name: "E410",
    type: "error",
  },
  {
    inputs: [],
    name: "E411",
    type: "error",
  },
  {
    inputs: [],
    name: "E451",
    type: "error",
  },
  {
    inputs: [],
    name: "E453",
    type: "error",
  },
  {
    inputs: [],
    name: "E454",
    type: "error",
  },
  {
    inputs: [],
    name: "E500",
    type: "error",
  },
  {
    inputs: [],
    name: "E501",
    type: "error",
  },
  {
    inputs: [],
    name: "E502",
    type: "error",
  },
  {
    inputs: [],
    name: "E503",
    type: "error",
  },
  {
    inputs: [],
    name: "E504",
    type: "error",
  },
  {
    inputs: [],
    name: "E505",
    type: "error",
  },
  {
    inputs: [],
    name: "E506",
    type: "error",
  },
  {
    inputs: [],
    name: "E550",
    type: "error",
  },
  {
    inputs: [],
    name: "E551",
    type: "error",
  },
  {
    inputs: [],
    name: "E600",
    type: "error",
  },
  {
    inputs: [],
    name: "E601",
    type: "error",
  },
  {
    inputs: [],
    name: "E602",
    type: "error",
  },
  {
    inputs: [],
    name: "E603",
    type: "error",
  },
  {
    inputs: [],
    name: "E604",
    type: "error",
  },
  {
    inputs: [],
    name: "E605",
    type: "error",
  },
  {
    inputs: [],
    name: "E702",
    type: "error",
  },
  {
    inputs: [],
    name: "FailedInnerCall",
    type: "error",
  },
  {
    inputs: [
      {
        internalType: "uint256",
        name: "have",
        type: "uint256",
      },
      {
        internalType: "uint256",
        name: "need",
        type: "uint256",
      },
    ],
    name: "InsufficientBuyerCollateral",
    type: "error",
  },
  {
    inputs: [
      {
        internalType: "uint256",
        name: "available",
        type: "uint256",
      },
      {
        internalType: "uint256",
        name: "required",
        type: "uint256",
      },
    ],
    name: "InsufficientLiquidity",
    type: "error",
  },
  {
    inputs: [
      {
        internalType: "uint256",
        name: "available",
        type: "uint256",
      },
      {
        internalType: "uint256",
        name: "required",
        type: "uint256",
      },
    ],
    name: "InsufficientTotalLPCollateral",
    type: "error",
  },
  {
    inputs: [
      {
        internalType: "address",
        name: "owner",
        type: "address",
      },
    ],
    name: "OwnableInvalidOwner",
    type: "error",
  },
  {
    inputs: [
      {
        internalType: "address",
        name: "account",
        type: "address",
      },
    ],
    name: "OwnableUnauthorizedAccount",
    type: "error",
  },
  {
    inputs: [],
    name: "ReentrancyGuardReentrantCall",
    type: "error",
  },
  {
    inputs: [
      {
        internalType: "address",
        name: "token",
        type: "address",
      },
    ],
    name: "SafeERC20FailedOperation",
    type: "error",
  },
  {
    anonymous: false,
    inputs: [
      {
        indexed: true,
        internalType: "bytes32",
        name: "marketId",
        type: "bytes32",
      },
      {
        indexed: true,
        internalType: "address",
        name: "token",
        type: "address",
      },
      {
        indexed: true,
        internalType: "address",
        name: "sender",
        type: "address",
      },
      {
        indexed: false,
        internalType: "uint256",
        name: "amount",
        type: "uint256",
      },
      {
        indexed: false,
        internalType: "uint8",
        name: "role",
        type: "uint8",
      },
    ],
    name: "CollateralSupplied",
    type: "event",
  },
  {
    anonymous: false,
    inputs: [
      {
        indexed: true,
        internalType: "bytes32",
        name: "marketId",
        type: "bytes32",
      },
      {
        indexed: true,
        internalType: "address",
        name: "token",
        type: "address",
      },
      {
        indexed: true,
        internalType: "address",
        name: "recipient",
        type: "address",
      },
      {
        indexed: false,
        internalType: "uint256",
        name: "amount",
        type: "uint256",
      },
    ],
    name: "CollateralTokenWithdrawn",
    type: "event",
  },
  {
    anonymous: false,
    inputs: [
      {
        indexed: true,
        internalType: "address",
        name: "sender",
        type: "address",
      },
      {
        indexed: false,
        internalType: "uint256",
        name: "amount",
        type: "uint256",
      },
    ],
    name: "ETHReceived",
    type: "event",
  },
  {
    anonymous: false,
    inputs: [
      {
        indexed: true,
        internalType: "address",
        name: "recipient",
        type: "address",
      },
      {
        indexed: false,
        internalType: "uint256",
        name: "amount",
        type: "uint256",
      },
    ],
    name: "ETHWithdrawn",
    type: "event",
  },
  {
    anonymous: false,
    inputs: [
      {
        indexed: true,
        internalType: "bytes32",
        name: "marketId",
        type: "bytes32",
      },
      {
        indexed: false,
        internalType: "uint256",
        name: "oldValue",
        type: "uint256",
      },
      {
        indexed: false,
        internalType: "uint256",
        name: "newValue",
        type: "uint256",
      },
    ],
    name: "EarlyExitFeeUpdated",
    type: "event",
  },
  {
    anonymous: false,
    inputs: [
      {
        indexed: false,
        internalType: "string",
        name: "controlType",
        type: "string",
      },
      {
        indexed: false,
        internalType: "bool",
        name: "isPaused",
        type: "bool",
      },
    ],
    name: "GlobalAdminChange",
    type: "event",
  },
  {
    anonymous: false,
    inputs: [
      {
        indexed: true,
        internalType: "bytes32",
        name: "marketId",
        type: "bytes32",
      },
      {
        indexed: true,
        internalType: "address",
        name: "lp",
        type: "address",
      },
      {
        indexed: false,
        internalType: "uint256",
        name: "amountClaimed",
        type: "uint256",
      },
    ],
    name: "LpCollateralClaimed",
    type: "event",
  },
  {
    anonymous: false,
    inputs: [
      {
        indexed: true,
        internalType: "bytes32",
        name: "marketId",
        type: "bytes32",
      },
      {
        indexed: false,
        internalType: "uint256",
        name: "amountWad",
        type: "uint256",
      },
    ],
    name: "LpCollateralReleased",
    type: "event",
  },
  {
    anonymous: false,
    inputs: [
      {
        indexed: true,
        internalType: "bytes32",
        name: "marketId",
        type: "bytes32",
      },
      {
        indexed: false,
        internalType: "string",
        name: "controlType",
        type: "string",
      },
      {
        indexed: false,
        internalType: "bool",
        name: "isPaused",
        type: "bool",
      },
    ],
    name: "MarketAdminChange",
    type: "event",
  },
  {
    anonymous: false,
    inputs: [
      {
        indexed: true,
        internalType: "bytes32",
        name: "marketId",
        type: "bytes32",
      },
      {
        indexed: true,
        internalType: "address",
        name: "creator",
        type: "address",
      },
      {
        indexed: false,
        internalType: "address",
        name: "collateralPriceOracle",
        type: "address",
      },
      {
        indexed: false,
        internalType: "address",
        name: "referenceRateOracle",
        type: "address",
      },
      {
        indexed: false,
        internalType: "address",
        name: "baseSwapRateOracle",
        type: "address",
      },
      {
        indexed: true,
        internalType: "address",
        name: "swapToken",
        type: "address",
      },
      {
        indexed: false,
        internalType: "uint64",
        name: "collateralizationRatio",
        type: "uint64",
      },
      {
        indexed: false,
        internalType: "uint32",
        name: "swapTerm",
        type: "uint32",
      },
      {
        indexed: false,
        internalType: "uint32",
        name: "paymentTerm",
        type: "uint32",
      },
      {
        indexed: false,
        internalType: "enum Types.RateType",
        name: "rateType",
        type: "uint8",
      },
      {
        indexed: false,
        internalType: "uint256",
        name: "feeSpread",
        type: "uint256",
      },
      {
        indexed: false,
        internalType: "bytes32",
        name: "correspondingMarketId",
        type: "bytes32",
      },
    ],
    name: "MarketCreated",
    type: "event",
  },
  {
    anonymous: false,
    inputs: [
      {
        indexed: true,
        internalType: "bytes32",
        name: "marketId",
        type: "bytes32",
      },
      {
        indexed: false,
        internalType: "bool",
        name: "earlyExitAllowed",
        type: "bool",
      },
    ],
    name: "MarketEarlyExitChanged",
    type: "event",
  },
  {
    anonymous: false,
    inputs: [
      {
        indexed: true,
        internalType: "bytes32",
        name: "marketId",
        type: "bytes32",
      },
      {
        indexed: false,
        internalType: "bool",
        name: "adjustable",
        type: "bool",
      },
    ],
    name: "MarketFeesAdjustabilityChanged",
    type: "event",
  },
  {
    anonymous: false,
    inputs: [
      {
        indexed: true,
        internalType: "bytes32",
        name: "marketId",
        type: "bytes32",
      },
      {
        indexed: false,
        internalType: "uint256",
        name: "availableLiquidity",
        type: "uint256",
      },
      {
        indexed: false,
        internalType: "uint256",
        name: "additionalLiquidity",
        type: "uint256",
      },
    ],
    name: "MarketLiquidityUpdated",
    type: "event",
  },
  {
    anonymous: false,
    inputs: [
      {
        indexed: true,
        internalType: "bytes32",
        name: "marketId",
        type: "bytes32",
      },
      {
        indexed: false,
        internalType: "address",
        name: "newOwner",
        type: "address",
      },
    ],
    name: "MarketOwnerChanged",
    type: "event",
  },
  {
    anonymous: false,
    inputs: [
      {
        indexed: true,
        internalType: "bytes32",
        name: "marketId",
        type: "bytes32",
      },
      {
        indexed: false,
        internalType: "uint256",
        name: "oldValue",
        type: "uint256",
      },
      {
        indexed: false,
        internalType: "uint256",
        name: "newValue",
        type: "uint256",
      },
    ],
    name: "MaxAdjustmentImpliedBaseRateUpdated",
    type: "event",
  },
  {
    anonymous: false,
    inputs: [
      {
        indexed: true,
        internalType: "bytes32",
        name: "marketId",
        type: "bytes32",
      },
      {
        indexed: false,
        internalType: "uint256",
        name: "oldValue",
        type: "uint256",
      },
      {
        indexed: false,
        internalType: "uint256",
        name: "newValue",
        type: "uint256",
      },
    ],
    name: "MaxUtilFeeWadUpdated",
    type: "event",
  },
  {
    anonymous: false,
    inputs: [
      {
        indexed: true,
        internalType: "bytes32",
        name: "marketId",
        type: "bytes32",
      },
      {
        indexed: false,
        internalType: "uint256",
        name: "oldValue",
        type: "uint256",
      },
      {
        indexed: false,
        internalType: "uint256",
        name: "newValue",
        type: "uint256",
      },
    ],
    name: "MinUtilFeeWadUpdated",
    type: "event",
  },
  {
    anonymous: false,
    inputs: [
      {
        indexed: true,
        internalType: "address",
        name: "previousOwner",
        type: "address",
      },
      {
        indexed: true,
        internalType: "address",
        name: "newOwner",
        type: "address",
      },
    ],
    name: "OwnershipTransferred",
    type: "event",
  },
  {
    anonymous: false,
    inputs: [
      {
        indexed: true,
        internalType: "bytes32",
        name: "marketId",
        type: "bytes32",
      },
      {
        indexed: true,
        internalType: "address",
        name: "user",
        type: "address",
      },
      {
        indexed: false,
        internalType: "uint256",
        name: "buyerCollateralReleased",
        type: "uint256",
      },
      {
        indexed: false,
        internalType: "uint256",
        name: "lpCollateralReleased",
        type: "uint256",
      },
      {
        indexed: false,
        internalType: "uint256",
        name: "amountSettled",
        type: "uint256",
      },
      {
        indexed: false,
        internalType: "uint256",
        name: "claimedAmount",
        type: "uint256",
      },
      {
        indexed: false,
        internalType: "uint256",
        name: "collateralReleased",
        type: "uint256",
      },
    ],
    name: "PaymentSettled",
    type: "event",
  },
  {
    anonymous: false,
    inputs: [
      {
        indexed: true,
        internalType: "bytes32",
        name: "marketId",
        type: "bytes32",
      },
      {
        indexed: true,
        internalType: "address",
        name: "token",
        type: "address",
      },
      {
        indexed: true,
        internalType: "address",
        name: "sender",
        type: "address",
      },
      {
        indexed: false,
        internalType: "uint256",
        name: "amount",
        type: "uint256",
      },
    ],
    name: "PaymentTokenSupplied",
    type: "event",
  },
  {
    anonymous: false,
    inputs: [
      {
        indexed: true,
        internalType: "bytes32",
        name: "marketId",
        type: "bytes32",
      },
      {
        indexed: true,
        internalType: "address",
        name: "token",
        type: "address",
      },
      {
        indexed: true,
        internalType: "address",
        name: "recipient",
        type: "address",
      },
      {
        indexed: false,
        internalType: "uint256",
        name: "amount",
        type: "uint256",
      },
    ],
    name: "PaymentTokenWithdrawn",
    type: "event",
  },
  {
    anonymous: false,
    inputs: [
      {
        indexed: true,
        internalType: "bytes32",
        name: "marketId",
        type: "bytes32",
      },
    ],
    name: "PoolCollateralZeroed",
    type: "event",
  },
  {
    anonymous: false,
    inputs: [
      {
        indexed: true,
        internalType: "bytes32",
        name: "marketId",
        type: "bytes32",
      },
      {
        indexed: true,
        internalType: "address",
        name: "user",
        type: "address",
      },
      {
        indexed: false,
        internalType: "enum Types.MarketRole",
        name: "role",
        type: "uint8",
      },
    ],
    name: "PositionCreated",
    type: "event",
  },
  {
    anonymous: false,
    inputs: [
      {
        indexed: true,
        internalType: "bytes32",
        name: "marketId",
        type: "bytes32",
      },
      {
        indexed: true,
        internalType: "address",
        name: "buyer",
        type: "address",
      },
      {
        indexed: false,
        internalType: "uint256",
        name: "notionalAmount",
        type: "uint256",
      },
      {
        indexed: false,
        internalType: "uint256",
        name: "buyerCollateral",
        type: "uint256",
      },
      {
        indexed: false,
        internalType: "uint256",
        name: "poolCollateralBacking",
        type: "uint256",
      },
    ],
    name: "SwapCreated",
    type: "event",
  },
  {
    anonymous: false,
    inputs: [
      {
        indexed: true,
        internalType: "bytes32",
        name: "marketId",
        type: "bytes32",
      },
      {
        indexed: true,
        internalType: "bytes32",
        name: "swapId",
        type: "bytes32",
      },
      {
        indexed: true,
        internalType: "address",
        name: "liquidatedParty",
        type: "address",
      },
      {
        indexed: false,
        internalType: "bool",
        name: "buyerLiquidated",
        type: "bool",
      },
      {
        indexed: false,
        internalType: "uint256",
        name: "collateralTransferred",
        type: "uint256",
      },
      {
        indexed: false,
        internalType: "address",
        name: "liquidator",
        type: "address",
      },
    ],
    name: "SwapLiquidated",
    type: "event",
  },
  {
    anonymous: false,
    inputs: [
      {
        indexed: true,
        internalType: "bytes32",
        name: "marketId",
        type: "bytes32",
      },
      {
        indexed: true,
        internalType: "address",
        name: "user",
        type: "address",
      },
      {
        indexed: false,
        internalType: "uint256",
        name: "notionalAmount",
        type: "uint256",
      },
    ],
    name: "SwapPositionCreated",
    type: "event",
  },
  {
    inputs: [],
    name: "VERSION",
    outputs: [
      {
        internalType: "uint256",
        name: "",
        type: "uint256",
      },
    ],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [],
    name: "WAD",
    outputs: [
      {
        internalType: "uint256",
        name: "",
        type: "uint256",
      },
    ],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [],
    name: "admin",
    outputs: [
      {
        internalType: "contract Admin",
        name: "",
        type: "address",
      },
    ],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [
      {
        internalType: "uint256",
        name: "",
        type: "uint256",
      },
    ],
    name: "allMarketIds",
    outputs: [
      {
        internalType: "bytes32",
        name: "",
        type: "bytes32",
      },
    ],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [
      {
        internalType: "uint256",
        name: "",
        type: "uint256",
      },
    ],
    name: "allSwapIds",
    outputs: [
      {
        internalType: "bytes32",
        name: "",
        type: "bytes32",
      },
    ],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [
      {
        internalType: "bytes32",
        name: "marketId",
        type: "bytes32",
      },
      {
        internalType: "uint256",
        name: "notionalAmount",
        type: "uint256",
      },
    ],
    name: "buySwap",
    outputs: [],
    stateMutability: "nonpayable",
    type: "function",
  },
  {
    inputs: [
      {
        internalType: "bytes32",
        name: "marketId",
        type: "bytes32",
      },
      {
        internalType: "uint256",
        name: "notionalAmount",
        type: "uint256",
      },
      {
        internalType: "bytes32",
        name: "correspondingMarketId",
        type: "bytes32",
      },
    ],
    name: "calculateSwapRate",
    outputs: [
      {
        internalType: "uint256",
        name: "",
        type: "uint256",
      },
    ],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [
      {
        internalType: "address",
        name: "collateralPriceOracle",
        type: "address",
      },
      {
        internalType: "address",
        name: "referenceRateOracle",
        type: "address",
      },
      {
        internalType: "address",
        name: "baseSwapRateOracle",
        type: "address",
      },
      {
        internalType: "address",
        name: "swapToken",
        type: "address",
      },
      {
        internalType: "uint64",
        name: "collateralizationRatio",
        type: "uint64",
      },
      {
        internalType: "uint32",
        name: "swapTerm",
        type: "uint32",
      },
      {
        internalType: "uint32",
        name: "paymentTerm",
        type: "uint32",
      },
      {
        internalType: "uint256",
        name: "feeSpread",
        type: "uint256",
      },
      {
        internalType: "uint256",
        name: "maxAdjustmentImpliedBaseRate",
        type: "uint256",
      },
      {
        internalType: "uint256",
        name: "minUtilFeeWad",
        type: "uint256",
      },
      {
        internalType: "uint256",
        name: "maxUtilFeeWad",
        type: "uint256",
      },
      {
        internalType: "uint256",
        name: "earlyExitDiscountFactor",
        type: "uint256",
      },
      {
        internalType: "uint256",
        name: "earlyExitFee",
        type: "uint256",
      },
      {
        internalType: "uint256",
        name: "liquidationIncentive",
        type: "uint256",
      },
    ],
    name: "createMarket",
    outputs: [
      {
        internalType: "bytes32",
        name: "fixedMarketId",
        type: "bytes32",
      },
      {
        internalType: "bytes32",
        name: "floatingMarketId",
        type: "bytes32",
      },
    ],
    stateMutability: "nonpayable",
    type: "function",
  },
  {
    inputs: [
      {
        internalType: "bytes32",
        name: "marketId",
        type: "bytes32",
      },
    ],
    name: "disableMarketEarlyExit",
    outputs: [],
    stateMutability: "nonpayable",
    type: "function",
  },
  {
    inputs: [
      {
        internalType: "bytes32",
        name: "marketId",
        type: "bytes32",
      },
    ],
    name: "disableMarketFeeAdjustments",
    outputs: [],
    stateMutability: "nonpayable",
    type: "function",
  },
  {
    inputs: [
      {
        internalType: "bytes32[]",
        name: "swapIds",
        type: "bytes32[]",
      },
      {
        internalType: "address",
        name: "onBehalfOf",
        type: "address",
      },
    ],
    name: "exitSwapEarly",
    outputs: [],
    stateMutability: "nonpayable",
    type: "function",
  },
  {
    inputs: [],
    name: "getAllMarketIds",
    outputs: [
      {
        internalType: "bytes32[]",
        name: "",
        type: "bytes32[]",
      },
    ],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [],
    name: "getAllSwapIds",
    outputs: [
      {
        internalType: "bytes32[]",
        name: "",
        type: "bytes32[]",
      },
    ],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [
      {
        internalType: "bytes32",
        name: "correspondingMarketId",
        type: "bytes32",
      },
      {
        internalType: "uint256",
        name: "tradeSize",
        type: "uint256",
      },
    ],
    name: "getBaseRate",
    outputs: [
      {
        internalType: "uint256",
        name: "",
        type: "uint256",
      },
    ],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [
      {
        internalType: "bytes32",
        name: "marketId",
        type: "bytes32",
      },
    ],
    name: "getCalculatedAvailableLiquidity",
    outputs: [
      {
        internalType: "uint256",
        name: "",
        type: "uint256",
      },
    ],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [
      {
        internalType: "bytes32",
        name: "marketId",
        type: "bytes32",
      },
    ],
    name: "getCurrentUnvested",
    outputs: [
      {
        internalType: "uint256",
        name: "",
        type: "uint256",
      },
    ],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [
      {
        internalType: "bytes32",
        name: "marketId",
        type: "bytes32",
      },
      {
        internalType: "uint256",
        name: "maxToCheck",
        type: "uint256",
      },
    ],
    name: "getLiquidatableSwaps",
    outputs: [
      {
        internalType: "bytes32[]",
        name: "liquidatableIds",
        type: "bytes32[]",
      },
    ],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [
      {
        internalType: "bytes32",
        name: "marketId",
        type: "bytes32",
      },
      {
        internalType: "address",
        name: "lpAddress",
        type: "address",
      },
    ],
    name: "getLpShares",
    outputs: [
      {
        internalType: "uint256",
        name: "",
        type: "uint256",
      },
    ],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [
      {
        internalType: "bytes32",
        name: "marketId",
        type: "bytes32",
      },
      {
        internalType: "address",
        name: "lpAddress",
        type: "address",
      },
    ],
    name: "getLpValue",
    outputs: [
      {
        internalType: "uint256",
        name: "",
        type: "uint256",
      },
    ],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [],
    name: "getOpenSwapIds",
    outputs: [
      {
        internalType: "bytes32[]",
        name: "",
        type: "bytes32[]",
      },
    ],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [
      {
        internalType: "bytes32",
        name: "marketId",
        type: "bytes32",
      },
    ],
    name: "getPoolMetrics",
    outputs: [
      {
        internalType: "uint256",
        name: "totalShares",
        type: "uint256",
      },
      {
        internalType: "uint256",
        name: "totalCollateral",
        type: "uint256",
      },
      {
        internalType: "uint256",
        name: "totalValue",
        type: "uint256",
      },
      {
        internalType: "uint256",
        name: "lockedCollateral",
        type: "uint256",
      },
    ],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [
      {
        internalType: "bytes32",
        name: "marketId",
        type: "bytes32",
      },
    ],
    name: "getPoolSharePrice",
    outputs: [
      {
        internalType: "uint256",
        name: "",
        type: "uint256",
      },
    ],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [
      {
        internalType: "bytes32",
        name: "marketId",
        type: "bytes32",
      },
      {
        internalType: "address",
        name: "account",
        type: "address",
      },
      {
        internalType: "uint8",
        name: "role",
        type: "uint8",
      },
    ],
    name: "getPosition",
    outputs: [
      {
        internalType: "uint256",
        name: "collateral",
        type: "uint256",
      },
    ],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [
      {
        internalType: "bytes32",
        name: "swapId",
        type: "bytes32",
      },
    ],
    name: "getSwapNetAmount",
    outputs: [
      {
        internalType: "uint256",
        name: "netAmount",
        type: "uint256",
      },
      {
        internalType: "uint8",
        name: "netRecipient",
        type: "uint8",
      },
    ],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [
      {
        internalType: "bytes32",
        name: "marketId",
        type: "bytes32",
      },
      {
        internalType: "address",
        name: "user",
        type: "address",
      },
    ],
    name: "getUserSwapIds",
    outputs: [
      {
        internalType: "bytes32[]",
        name: "",
        type: "bytes32[]",
      },
    ],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [
      {
        internalType: "bytes32",
        name: "marketId",
        type: "bytes32",
      },
    ],
    name: "getVestingState",
    outputs: [
      {
        internalType: "uint256",
        name: "unvestedAmount",
        type: "uint256",
      },
      {
        internalType: "uint256",
        name: "totalQueued",
        type: "uint256",
      },
      {
        internalType: "uint256",
        name: "lastUpdate",
        type: "uint256",
      },
    ],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [
      {
        internalType: "address",
        name: "",
        type: "address",
      },
      {
        internalType: "address",
        name: "",
        type: "address",
      },
    ],
    name: "globalBuyerBalance",
    outputs: [
      {
        internalType: "uint256",
        name: "",
        type: "uint256",
      },
    ],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [
      {
        internalType: "bytes32",
        name: "swapId",
        type: "bytes32",
      },
    ],
    name: "isSwapActive",
    outputs: [
      {
        internalType: "bool",
        name: "",
        type: "bool",
      },
    ],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [
      {
        internalType: "bytes32",
        name: "marketId",
        type: "bytes32",
      },
      {
        internalType: "bytes32",
        name: "swapId",
        type: "bytes32",
      },
    ],
    name: "isSwapLiquidatable",
    outputs: [
      {
        internalType: "bool",
        name: "isBuyerLiquidatable",
        type: "bool",
      },
      {
        internalType: "bool",
        name: "isPoolLiquidatable",
        type: "bool",
      },
      {
        internalType: "uint256",
        name: "liquidatorReward",
        type: "uint256",
      },
    ],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [
      {
        internalType: "bytes32",
        name: "marketId",
        type: "bytes32",
      },
      {
        internalType: "address",
        name: "userAddress",
        type: "address",
      },
    ],
    name: "isUserLpInMarket",
    outputs: [
      {
        internalType: "bool",
        name: "",
        type: "bool",
      },
    ],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [
      {
        internalType: "bytes32",
        name: "swapId",
        type: "bytes32",
      },
    ],
    name: "liquidateSwap",
    outputs: [],
    stateMutability: "nonpayable",
    type: "function",
  },
  {
    inputs: [
      {
        internalType: "bytes32",
        name: "marketId",
        type: "bytes32",
      },
    ],
    name: "makePayment",
    outputs: [
      {
        components: [
          {
            internalType: "uint256",
            name: "buyerCollateralReleased",
            type: "uint256",
          },
          {
            internalType: "uint256",
            name: "lpCollateralReleased",
            type: "uint256",
          },
          {
            internalType: "uint256",
            name: "claimedAmount",
            type: "uint256",
          },
          {
            internalType: "uint256",
            name: "amountSettled",
            type: "uint256",
          },
          {
            internalType: "uint256",
            name: "collateralReleased",
            type: "uint256",
          },
        ],
        internalType: "struct Types.PaymentSettlementResult",
        name: "result",
        type: "tuple",
      },
    ],
    stateMutability: "nonpayable",
    type: "function",
  },
  {
    inputs: [
      {
        internalType: "bytes32",
        name: "",
        type: "bytes32",
      },
    ],
    name: "markets",
    outputs: [
      {
        internalType: "address",
        name: "baseSwapRateOracle",
        type: "address",
      },
      {
        internalType: "address",
        name: "referenceRateOracle",
        type: "address",
      },
      {
        internalType: "address",
        name: "swapToken",
        type: "address",
      },
      {
        internalType: "uint64",
        name: "leverageMultiplier",
        type: "uint64",
      },
      {
        internalType: "uint32",
        name: "swapTerm",
        type: "uint32",
      },
      {
        internalType: "enum Types.RateType",
        name: "rateType",
        type: "uint8",
      },
      {
        internalType: "uint32",
        name: "numBuckets",
        type: "uint32",
      },
      {
        internalType: "bool",
        name: "exists",
        type: "bool",
      },
      {
        internalType: "bytes32",
        name: "correspondingMarketId",
        type: "bytes32",
      },
      {
        components: [
          {
            internalType: "uint256",
            name: "totalShares",
            type: "uint256",
          },
          {
            internalType: "uint256",
            name: "totalCollateral",
            type: "uint256",
          },
          {
            internalType: "uint256",
            name: "lockedCollateral",
            type: "uint256",
          }
        ],
        internalType: "struct Types.Pool",
        name: "pool",
        type: "tuple",
      },
      {
        internalType: "uint256",
        name: "utilFeeSlopeWad",
        type: "uint256",
      },
      {
        internalType: "uint256",
        name: "kinkUtilization",
        type: "uint256",
      },
      {
        internalType: "uint256",
        name: "maxKinkFeeWad",
        type: "uint256",
      },
      {
        internalType: "bool",
        name: "earlyExitAllowed",
        type: "bool",
      },
      {
        internalType: "uint256",
        name: "earlyExitFee",
        type: "uint256",
      },
      {
        internalType: "uint256",
        name: "liquidationIncentive",
        type: "uint256",
      },
      {
        internalType: "bool",
        name: "terminated",
        type: "bool",
      },
      {
        internalType: "address",
        name: "marketOwner",
        type: "address",
      },
      {
        internalType: "uint32",
        name: "bucketInterval",
        type: "uint32",
      },
      {
        internalType: "address",
        name: "riskPremiumOracle",
        type: "address",
      },
      {
        internalType: "bool",
        name: "lpWhitelistEnabled",
        type: "bool",
      },
      {
        internalType: "uint88",
        name: "minCollateral",
        type: "uint88",
      }
    ],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [
      {
        internalType: "uint256",
        name: "",
        type: "uint256",
      },
    ],
    name: "openSwaps",
    outputs: [
      {
        internalType: "bytes32",
        name: "",
        type: "bytes32",
      },
    ],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [],
    name: "owner",
    outputs: [
      {
        internalType: "address",
        name: "",
        type: "address",
      },
    ],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [
      {
        internalType: "bytes32",
        name: "marketId",
        type: "bytes32",
      },
      {
        internalType: "bool",
        name: "isPaused",
        type: "bool",
      },
    ],
    name: "pauseMarket",
    outputs: [],
    stateMutability: "nonpayable",
    type: "function",
  },
  {
    inputs: [
      {
        internalType: "bytes32",
        name: "marketId",
        type: "bytes32",
      },
      {
        internalType: "bool",
        name: "isPaused",
        type: "bool",
      },
    ],
    name: "pauseMarketBuySwaps",
    outputs: [],
    stateMutability: "nonpayable",
    type: "function",
  },
  {
    inputs: [
      {
        internalType: "bytes32",
        name: "swapId",
        type: "bytes32",
      },
    ],
    name: "previewEarlyExitSettlement",
    outputs: [
      {
        internalType: "uint256",
        name: "netObligation",
        type: "uint256",
      },
      {
        internalType: "bool",
        name: "buyerOwes",
        type: "bool",
      },
    ],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [],
    name: "renounceOwnership",
    outputs: [],
    stateMutability: "nonpayable",
    type: "function",
  },
  {
    inputs: [
      {
        internalType: "bytes32",
        name: "marketId",
        type: "bytes32",
      },
      {
        internalType: "uint256",
        name: "_newValue",
        type: "uint256",
      },
    ],
    name: "setEarlyExitFee",
    outputs: [],
    stateMutability: "nonpayable",
    type: "function",
  },
  {
    inputs: [
      {
        internalType: "bytes32",
        name: "marketId",
        type: "bytes32",
      },
      {
        internalType: "uint256",
        name: "_newValue",
        type: "uint256",
      },
    ],
    name: "setMarketMaxAdjustmentImpliedBaseRate",
    outputs: [],
    stateMutability: "nonpayable",
    type: "function",
  },
  {
    inputs: [
      {
        internalType: "bytes32",
        name: "marketId",
        type: "bytes32",
      },
      {
        internalType: "address",
        name: "newOwner",
        type: "address",
      },
    ],
    name: "setMarketOwner",
    outputs: [],
    stateMutability: "nonpayable",
    type: "function",
  },
  {
    inputs: [
      {
        internalType: "bytes32",
        name: "marketId",
        type: "bytes32",
      },
      {
        internalType: "uint256",
        name: "_newMin",
        type: "uint256",
      },
      {
        internalType: "uint256",
        name: "_newMax",
        type: "uint256",
      },
    ],
    name: "setMarketUtilFeeWad",
    outputs: [],
    stateMutability: "nonpayable",
    type: "function",
  },
  {
    inputs: [],
    name: "settleAllMarketsLP",
    outputs: [],
    stateMutability: "nonpayable",
    type: "function",
  },
  {
    inputs: [],
    name: "settleAllSwapsBuyer",
    outputs: [],
    stateMutability: "nonpayable",
    type: "function",
  },
  {
    inputs: [
      {
        internalType: "bytes32",
        name: "marketId",
        type: "bytes32",
      },
      {
        internalType: "uint8",
        name: "role",
        type: "uint8",
      },
      {
        internalType: "uint256",
        name: "collateralAmount",
        type: "uint256",
      },
    ],
    name: "supplyCollateral",
    outputs: [],
    stateMutability: "nonpayable",
    type: "function",
  },
  {
    inputs: [
      {
        internalType: "bytes32",
        name: "",
        type: "bytes32",
      },
    ],
    name: "swapExists",
    outputs: [
      {
        internalType: "bool",
        name: "",
        type: "bool",
      },
    ],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [
      {
        internalType: "bytes32",
        name: "",
        type: "bytes32",
      },
    ],
    name: "swapPositions",
    outputs: [
      {
        internalType: "bytes32",
        name: "swapId",
        type: "bytes32",
      },
      {
        internalType: "bytes32",
        name: "marketId",
        type: "bytes32",
      },
      {
        internalType: "address",
        name: "userAddress",
        type: "address",
      },
      {
        internalType: "uint256",
        name: "collateralBalance",
        type: "uint256",
      },
      {
        internalType: "uint256",
        name: "notionalAmount",
        type: "uint256",
      },
      {
        internalType: "uint256",
        name: "baseRate",
        type: "uint256",
      },
      {
        internalType: "uint256",
        name: "swapRate",
        type: "uint256",
      },
      {
        internalType: "uint256",
        name: "entryTimestamp",
        type: "uint256",
      },
      {
        internalType: "uint256",
        name: "lastSettlementTimestamp",
        type: "uint256",
      },
      {
        internalType: "uint256",
        name: "entryFloatingIndex",
        type: "uint256",
      },
      {
        internalType: "uint256",
        name: "totalPaymentsMade",
        type: "uint256",
      },
      {
        internalType: "uint256",
        name: "poolCollateralBacking",
        type: "uint256",
      },
      {
        internalType: "bool",
        name: "lpClaimed",
        type: "bool",
      },
      {
        internalType: "bool",
        name: "settled",
        type: "bool",
      },
      {
        internalType: "uint8",
        name: "netRecipient",
        type: "uint8",
      },
      {
        internalType: "bool",
        name: "buyerClaimed",
        type: "bool",
      },
      {
        internalType: "uint256",
        name: "earlyExitTimestamp",
        type: "uint256",
      },
      {
        internalType: "uint256",
        name: "floatingPayment",
        type: "uint256",
      },
      {
        internalType: "uint256",
        name: "fixedPayment",
        type: "uint256",
      },
      {
        internalType: "uint256",
        name: "updatedIndex",
        type: "uint256",
      },
      {
        internalType: "uint256",
        name: "timeElapsedSinceSwapOpened",
        type: "uint256",
      },
      {
        internalType: "uint256",
        name: "derivedFloatingPaymentRate",
        type: "uint256",
      },
      {
        internalType: "uint256",
        name: "utilFee",
        type: "uint256",
      },
      {
        internalType: "bool",
        name: "underPayment",
        type: "bool",
      },
      {
        internalType: "bool",
        name: "liquidated",
        type: "bool",
      },
    ],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [
      {
        internalType: "bytes32",
        name: "marketId",
        type: "bytes32",
      },
    ],
    name: "totalLPAvailableCollateral",
    outputs: [
      {
        internalType: "uint256",
        name: "",
        type: "uint256",
      },
    ],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [
      {
        internalType: "address",
        name: "newOwner",
        type: "address",
      },
    ],
    name: "transferOwnership",
    outputs: [],
    stateMutability: "nonpayable",
    type: "function",
  },
  {
    inputs: [
      {
        internalType: "bytes32",
        name: "marketId",
        type: "bytes32",
      },
    ],
    name: "updateMarketRateIndex",
    outputs: [
      {
        internalType: "bool",
        name: "",
        type: "bool",
      },
    ],
    stateMutability: "nonpayable",
    type: "function",
  },
  {
    inputs: [
      {
        internalType: "bytes32",
        name: "",
        type: "bytes32",
      },
      {
        internalType: "address",
        name: "",
        type: "address",
      },
      {
        internalType: "uint256",
        name: "",
        type: "uint256",
      },
    ],
    name: "userSwaps",
    outputs: [
      {
        internalType: "bytes32",
        name: "",
        type: "bytes32",
      },
    ],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [],
    name: "whitelistAddress",
    outputs: [
      {
        internalType: "address",
        name: "",
        type: "address",
      },
    ],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [
      {
        internalType: "bytes32",
        name: "marketId",
        type: "bytes32",
      },
      {
        internalType: "uint8",
        name: "role",
        type: "uint8",
      },
      {
        internalType: "uint256",
        name: "amount",
        type: "uint256",
      },
      {
        internalType: "bool",
        name: "fullAmount",
        type: "bool",
      },
    ],
    name: "withdrawCollateral",
    outputs: [
      {
        internalType: "uint256",
        name: "",
        type: "uint256",
      },
    ],
    stateMutability: "nonpayable",
    type: "function",
  },
];
