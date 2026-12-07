/**
 * Minimal ABIs for the Aave V3 reads/writes the fixed-rate loan flow needs, and the router's own surface.
 */
import { type Abi, parseAbi } from "viem";

export const AAVE_POOL_ABI = parseAbi([
  "struct ReserveConfigurationMap { uint256 data; }",
  "struct ReserveDataLegacy { ReserveConfigurationMap configuration; uint128 liquidityIndex; uint128 currentLiquidityRate; uint128 variableBorrowIndex; uint128 currentVariableBorrowRate; uint128 currentStableBorrowRate; uint40 lastUpdateTimestamp; uint16 id; address aTokenAddress; address stableDebtTokenAddress; address variableDebtTokenAddress; address interestRateStrategyAddress; uint128 accruedToTreasury; uint128 unbacked; uint128 isolationModeTotalDebt; }",
  "function getReserveData(address asset) view returns (ReserveDataLegacy)",
  "function getUserAccountData(address user) view returns (uint256 totalCollateralBase, uint256 totalDebtBase, uint256 availableBorrowsBase, uint256 currentLiquidationThreshold, uint256 ltv, uint256 healthFactor)",
  "function getUserEMode(address user) view returns (uint256)",
  "function getVirtualUnderlyingBalance(address asset) view returns (uint128)",
]);

export const AAVE_DATA_PROVIDER_ABI = parseAbi([
  "function getReserveConfigurationData(address asset) view returns (uint256 decimals, uint256 ltv, uint256 liquidationThreshold, uint256 liquidationBonus, uint256 reserveFactor, bool usageAsCollateralEnabled, bool borrowingEnabled, bool stableBorrowRateEnabled, bool isActive, bool isFrozen)",
  "function getReserveCaps(address asset) view returns (uint256 borrowCap, uint256 supplyCap)",
  "function getPaused(address asset) view returns (bool)",
  "function getSiloedBorrowing(address asset) view returns (bool)",
  "function getDebtCeiling(address asset) view returns (uint256)",
  "function getATokenTotalSupply(address asset) view returns (uint256)",
  "function getTotalDebt(address asset) view returns (uint256)",
  "function getUserReserveData(address asset, address user) view returns (uint256 currentATokenBalance, uint256 currentStableDebt, uint256 currentVariableDebt, uint256 principalStableDebt, uint256 scaledVariableDebt, uint256 stableBorrowRate, uint256 liquidityRate, uint40 stableRateLastUpdated, bool usageAsCollateralEnabled)",
]);

export const AAVE_ORACLE_ABI = parseAbi(["function getAssetsPrices(address[] assets) view returns (uint256[])"]);

/** Aave V3 variable debt token: credit delegation + EIP-712 `delegationWithSig` (ecrecover only). */
export const AAVE_DEBT_TOKEN_ABI = parseAbi([
  "function name() view returns (string)",
  "function nonces(address owner) view returns (uint256)",
  "function DOMAIN_SEPARATOR() view returns (bytes32)",
  "function borrowAllowance(address fromUser, address toUser) view returns (uint256)",
  "function approveDelegation(address delegatee, uint256 amount)",
]);

/** EIP-2612 metadata. `version()` is optional (FiatToken-style tokens expose it; OZ's older permit does not). */
export const PERMIT_TOKEN_ABI = parseAbi([
  "function name() view returns (string)",
  "function version() view returns (string)",
  "function nonces(address owner) view returns (uint256)",
  "function DOMAIN_SEPARATOR() view returns (bytes32)",
]);

/**
 * AaveFixedRateLoanRouter (packages/hardhat/contracts/fixedrate) — the entry point, the oracle pin, the event
 * and the custom errors, copied from the Forge artifact. Checked in (not read from deployedContracts) because the
 * router is mainnet-only while scaffold's contract typing is keyed on targetNetworks[0].
 */
export const FIXED_RATE_LOAN_ROUTER_ABI = [
  {
    type: "function",
    name: "openFixedRateLoan",
    inputs: [
      {
        name: "p",
        type: "tuple",
        components: [
          {
            name: "collateralAsset",
            type: "address",
          },
          {
            name: "collateralAmount",
            type: "uint256",
          },
          {
            name: "borrowAsset",
            type: "address",
          },
          {
            name: "borrowAmount",
            type: "uint256",
          },
          {
            name: "marketId",
            type: "bytes32",
          },
          {
            name: "notional",
            type: "uint256",
          },
          {
            name: "rateBound",
            type: "int256",
          },
          {
            name: "maxTotalIn",
            type: "uint256",
          },
          {
            name: "minHealthFactor",
            type: "uint256",
          },
          {
            name: "deadline",
            type: "uint256",
          },
        ],
      },
      {
        name: "delegationSig",
        type: "tuple",
        components: [
          {
            name: "deadline",
            type: "uint256",
          },
          {
            name: "signature",
            type: "bytes",
          },
        ],
      },
      {
        name: "collateralSig",
        type: "tuple",
        components: [
          {
            name: "kind",
            type: "uint8",
          },
          {
            name: "nonce",
            type: "uint256",
          },
          {
            name: "deadline",
            type: "uint256",
          },
          {
            name: "signature",
            type: "bytes",
          },
        ],
      },
    ],
    outputs: [
      {
        name: "swapId",
        type: "bytes32",
      },
      {
        name: "loanOut",
        type: "uint256",
      },
    ],
    stateMutability: "payable",
  },
  {
    type: "function",
    name: "referenceOracleOf",
    inputs: [
      {
        name: "",
        type: "address",
      },
    ],
    outputs: [
      {
        name: "",
        type: "address",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "event",
    name: "FixedRateLoanOpened",
    inputs: [
      {
        name: "user",
        type: "address",
        indexed: true,
      },
      {
        name: "marketId",
        type: "bytes32",
        indexed: true,
      },
      {
        name: "swapId",
        type: "bytes32",
        indexed: true,
      },
      {
        name: "collateralAsset",
        type: "address",
        indexed: false,
      },
      {
        name: "collateralAmount",
        type: "uint256",
        indexed: false,
      },
      {
        name: "borrowAsset",
        type: "address",
        indexed: false,
      },
      {
        name: "borrowAmount",
        type: "uint256",
        indexed: false,
      },
      {
        name: "notional",
        type: "uint256",
        indexed: false,
      },
      {
        name: "loanOut",
        type: "uint256",
        indexed: false,
      },
    ],
    anonymous: false,
  },
  {
    type: "error",
    name: "AddressEmptyCode",
    inputs: [
      {
        name: "target",
        type: "address",
      },
    ],
  },
  {
    type: "error",
    name: "AddressInsufficientBalance",
    inputs: [
      {
        name: "account",
        type: "address",
      },
    ],
  },
  {
    type: "error",
    name: "CollateralIsBorrowAsset",
    inputs: [],
  },
  {
    type: "error",
    name: "DuplicateBorrowAsset",
    inputs: [
      {
        name: "borrowAsset",
        type: "address",
      },
    ],
  },
  {
    type: "error",
    name: "Expired",
    inputs: [],
  },
  {
    type: "error",
    name: "FailedInnerCall",
    inputs: [],
  },
  {
    type: "error",
    name: "HealthFactorTooLow",
    inputs: [
      {
        name: "healthFactor",
        type: "uint256",
      },
      {
        name: "minHealthFactor",
        type: "uint256",
      },
    ],
  },
  {
    type: "error",
    name: "InsufficientCollateralAllowance",
    inputs: [
      {
        name: "allowance",
        type: "uint256",
      },
      {
        name: "required",
        type: "uint256",
      },
    ],
  },
  {
    type: "error",
    name: "InsufficientCreditDelegation",
    inputs: [
      {
        name: "allowance",
        type: "uint256",
      },
      {
        name: "required",
        type: "uint256",
      },
    ],
  },
  {
    type: "error",
    name: "InvalidNativeCollateral",
    inputs: [],
  },
  {
    type: "error",
    name: "LengthMismatch",
    inputs: [],
  },
  {
    type: "error",
    name: "MarketAssetMismatch",
    inputs: [],
  },
  {
    type: "error",
    name: "NotFixedRateMarket",
    inputs: [],
  },
  {
    type: "error",
    name: "OracleMismatch",
    inputs: [
      {
        name: "borrowAsset",
        type: "address",
      },
      {
        name: "referenceOracle",
        type: "address",
      },
    ],
  },
  {
    type: "error",
    name: "ReentrancyGuardReentrantCall",
    inputs: [],
  },
  {
    type: "error",
    name: "SafeERC20FailedOperation",
    inputs: [
      {
        name: "token",
        type: "address",
      },
    ],
  },
  {
    type: "error",
    name: "UnknownMarket",
    inputs: [],
  },
  {
    type: "error",
    name: "UnsupportedRateSource",
    inputs: [],
  },
  {
    type: "error",
    name: "ZeroAddress",
    inputs: [],
  },
  {
    type: "error",
    name: "ZeroAmount",
    inputs: [],
  },
] as const satisfies Abi;

/** Router `CollateralAuth` enum. */
export const COLLATERAL_AUTH = { Allowance: 0, Permit: 1, Permit2: 2 } as const;
