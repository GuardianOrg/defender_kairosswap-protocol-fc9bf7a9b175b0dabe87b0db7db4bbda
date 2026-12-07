const SwapCoreJSON =
{
  "address": "0x43AA61834a0beBdC2023a0140aCFAb00A675EE90",
  "abi": [
    {
      "inputs": [
        {
          "internalType": "address",
          "name": "_admin",
          "type": "address"
        }
      ],
      "stateMutability": "nonpayable",
      "type": "constructor"
    },
    {
      "inputs": [
        {
          "internalType": "address",
          "name": "target",
          "type": "address"
        }
      ],
      "name": "AddressEmptyCode",
      "type": "error"
    },
    {
      "inputs": [
        {
          "internalType": "address",
          "name": "account",
          "type": "address"
        }
      ],
      "name": "AddressInsufficientBalance",
      "type": "error"
    },
    {
      "inputs": [],
      "name": "E102",
      "type": "error"
    },
    {
      "inputs": [],
      "name": "E103",
      "type": "error"
    },
    {
      "inputs": [],
      "name": "E150",
      "type": "error"
    },
    {
      "inputs": [],
      "name": "E151",
      "type": "error"
    },
    {
      "inputs": [],
      "name": "E153",
      "type": "error"
    },
    {
      "inputs": [],
      "name": "E154",
      "type": "error"
    },
    {
      "inputs": [],
      "name": "E155",
      "type": "error"
    },
    {
      "inputs": [],
      "name": "E201",
      "type": "error"
    },
    {
      "inputs": [],
      "name": "E202",
      "type": "error"
    },
    {
      "inputs": [],
      "name": "E203",
      "type": "error"
    },
    {
      "inputs": [],
      "name": "E205",
      "type": "error"
    },
    {
      "inputs": [],
      "name": "E206",
      "type": "error"
    },
    {
      "inputs": [],
      "name": "E300",
      "type": "error"
    },
    {
      "inputs": [],
      "name": "E301",
      "type": "error"
    },
    {
      "inputs": [],
      "name": "E304",
      "type": "error"
    },
    {
      "inputs": [],
      "name": "E400",
      "type": "error"
    },
    {
      "inputs": [],
      "name": "E404",
      "type": "error"
    },
    {
      "inputs": [],
      "name": "E405",
      "type": "error"
    },
    {
      "inputs": [],
      "name": "E407",
      "type": "error"
    },
    {
      "inputs": [],
      "name": "E411",
      "type": "error"
    },
    {
      "inputs": [],
      "name": "E412",
      "type": "error"
    },
    {
      "inputs": [],
      "name": "E413",
      "type": "error"
    },
    {
      "inputs": [],
      "name": "E414",
      "type": "error"
    },
    {
      "inputs": [],
      "name": "E415",
      "type": "error"
    },
    {
      "inputs": [],
      "name": "E416",
      "type": "error"
    },
    {
      "inputs": [],
      "name": "E417",
      "type": "error"
    },
    {
      "inputs": [],
      "name": "E418",
      "type": "error"
    },
    {
      "inputs": [],
      "name": "E419",
      "type": "error"
    },
    {
      "inputs": [],
      "name": "E500",
      "type": "error"
    },
    {
      "inputs": [],
      "name": "E501",
      "type": "error"
    },
    {
      "inputs": [],
      "name": "E502",
      "type": "error"
    },
    {
      "inputs": [],
      "name": "E503",
      "type": "error"
    },
    {
      "inputs": [],
      "name": "E506",
      "type": "error"
    },
    {
      "inputs": [],
      "name": "E508",
      "type": "error"
    },
    {
      "inputs": [],
      "name": "E509",
      "type": "error"
    },
    {
      "inputs": [],
      "name": "E510",
      "type": "error"
    },
    {
      "inputs": [],
      "name": "E511",
      "type": "error"
    },
    {
      "inputs": [],
      "name": "E512",
      "type": "error"
    },
    {
      "inputs": [],
      "name": "E513",
      "type": "error"
    },
    {
      "inputs": [],
      "name": "E550",
      "type": "error"
    },
    {
      "inputs": [],
      "name": "E552",
      "type": "error"
    },
    {
      "inputs": [],
      "name": "E724",
      "type": "error"
    },
    {
      "inputs": [],
      "name": "E728",
      "type": "error"
    },
    {
      "inputs": [],
      "name": "FailedInnerCall",
      "type": "error"
    },
    {
      "inputs": [],
      "name": "MathOverflowedMulDiv",
      "type": "error"
    },
    {
      "inputs": [],
      "name": "ReentrancyGuardReentrantCall",
      "type": "error"
    },
    {
      "inputs": [
        {
          "internalType": "address",
          "name": "token",
          "type": "address"
        }
      ],
      "name": "SafeERC20FailedOperation",
      "type": "error"
    },
    {
      "anonymous": false,
      "inputs": [
        {
          "indexed": true,
          "internalType": "address",
          "name": "authorizer",
          "type": "address"
        },
        {
          "indexed": true,
          "internalType": "address",
          "name": "authorized",
          "type": "address"
        },
        {
          "indexed": false,
          "internalType": "bool",
          "name": "isAuthorized",
          "type": "bool"
        }
      ],
      "name": "AuthorizationSet",
      "type": "event"
    },
    {
      "anonymous": false,
      "inputs": [
        {
          "indexed": true,
          "internalType": "bytes32",
          "name": "swapId",
          "type": "bytes32"
        },
        {
          "indexed": true,
          "internalType": "address",
          "name": "recipient",
          "type": "address"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "amount",
          "type": "uint256"
        }
      ],
      "name": "BuyerTransferFailed",
      "type": "event"
    },
    {
      "anonymous": false,
      "inputs": [
        {
          "indexed": true,
          "internalType": "bytes32",
          "name": "marketId",
          "type": "bytes32"
        },
        {
          "indexed": true,
          "internalType": "address",
          "name": "onBehalfOf",
          "type": "address"
        },
        {
          "indexed": false,
          "internalType": "address",
          "name": "caller",
          "type": "address"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "amount",
          "type": "uint256"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "sharesMinted",
          "type": "uint256"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "sharePrice",
          "type": "uint256"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "mintPrice",
          "type": "uint256"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "entryPrice",
          "type": "uint256"
        },
        {
          "indexed": false,
          "internalType": "uint64",
          "name": "vestEndTimestamp",
          "type": "uint64"
        }
      ],
      "name": "CollateralSupplied",
      "type": "event"
    },
    {
      "anonymous": false,
      "inputs": [
        {
          "indexed": true,
          "internalType": "bytes32",
          "name": "marketId",
          "type": "bytes32"
        },
        {
          "indexed": true,
          "internalType": "address",
          "name": "onBehalfOf",
          "type": "address"
        },
        {
          "indexed": false,
          "internalType": "address",
          "name": "caller",
          "type": "address"
        },
        {
          "indexed": false,
          "internalType": "address",
          "name": "receiver",
          "type": "address"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "amount",
          "type": "uint256"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "sharesRedeemed",
          "type": "uint256"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "sharePrice",
          "type": "uint256"
        },
        {
          "indexed": false,
          "internalType": "bool",
          "name": "capApplied",
          "type": "bool"
        }
      ],
      "name": "CollateralTokenWithdrawn",
      "type": "event"
    },
    {
      "anonymous": false,
      "inputs": [
        {
          "indexed": true,
          "internalType": "bytes32",
          "name": "marketId",
          "type": "bytes32"
        },
        {
          "indexed": true,
          "internalType": "address",
          "name": "creator",
          "type": "address"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "feeAmount",
          "type": "uint256"
        }
      ],
      "name": "CreatorFeeCollected",
      "type": "event"
    },
    {
      "anonymous": false,
      "inputs": [
        {
          "indexed": true,
          "internalType": "bytes32",
          "name": "marketId",
          "type": "bytes32"
        },
        {
          "indexed": true,
          "internalType": "bytes32",
          "name": "swapId",
          "type": "bytes32"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "amount",
          "type": "uint256"
        },
        {
          "indexed": false,
          "internalType": "uint64",
          "name": "dripEnd",
          "type": "uint64"
        }
      ],
      "name": "EarlyExitValueVested",
      "type": "event"
    },
    {
      "anonymous": false,
      "inputs": [
        {
          "indexed": true,
          "internalType": "bytes32",
          "name": "swapId",
          "type": "bytes32"
        },
        {
          "indexed": true,
          "internalType": "address",
          "name": "recipient",
          "type": "address"
        },
        {
          "indexed": false,
          "internalType": "address",
          "name": "caller",
          "type": "address"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "amount",
          "type": "uint256"
        }
      ],
      "name": "EscrowClaimed",
      "type": "event"
    },
    {
      "anonymous": false,
      "inputs": [
        {
          "indexed": true,
          "internalType": "bytes32",
          "name": "swapId",
          "type": "bytes32"
        },
        {
          "indexed": true,
          "internalType": "address",
          "name": "oracle",
          "type": "address"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "expiryTime",
          "type": "uint256"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "lastUpdate",
          "type": "uint256"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "expiryIndex",
          "type": "uint256"
        }
      ],
      "name": "ExpiryIndexExtrapolated",
      "type": "event"
    },
    {
      "anonymous": false,
      "inputs": [
        {
          "indexed": true,
          "internalType": "bytes32",
          "name": "marketId",
          "type": "bytes32"
        },
        {
          "indexed": true,
          "internalType": "bytes32",
          "name": "swapId",
          "type": "bytes32"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "amount",
          "type": "uint256"
        },
        {
          "indexed": false,
          "internalType": "uint64",
          "name": "dripEnd",
          "type": "uint64"
        }
      ],
      "name": "LiquidationValueVested",
      "type": "event"
    },
    {
      "anonymous": false,
      "inputs": [
        {
          "indexed": true,
          "internalType": "bytes32",
          "name": "marketId",
          "type": "bytes32"
        },
        {
          "indexed": false,
          "internalType": "string",
          "name": "controlType",
          "type": "string"
        },
        {
          "indexed": false,
          "internalType": "bool",
          "name": "isPaused",
          "type": "bool"
        }
      ],
      "name": "MarketAdminChange",
      "type": "event"
    },
    {
      "anonymous": false,
      "inputs": [
        {
          "indexed": true,
          "internalType": "bytes32",
          "name": "marketId",
          "type": "bytes32"
        },
        {
          "indexed": false,
          "internalType": "uint32",
          "name": "numBuckets",
          "type": "uint32"
        },
        {
          "indexed": false,
          "internalType": "uint32",
          "name": "bucketInterval",
          "type": "uint32"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "utilFeeSlopeWad",
          "type": "uint256"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "kinkUtilization",
          "type": "uint256"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "maxKinkFeeWad",
          "type": "uint256"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "earlyExitFee",
          "type": "uint256"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "liquidationIncentive",
          "type": "uint256"
        },
        {
          "indexed": false,
          "internalType": "address",
          "name": "riskPremiumOracle",
          "type": "address"
        },
        {
          "indexed": false,
          "internalType": "bool",
          "name": "lpWhitelistEnabled",
          "type": "bool"
        },
        {
          "indexed": false,
          "internalType": "address",
          "name": "marketOwner",
          "type": "address"
        },
        {
          "indexed": false,
          "internalType": "uint88",
          "name": "minCollateral",
          "type": "uint88"
        }
      ],
      "name": "MarketConfigured",
      "type": "event"
    },
    {
      "anonymous": false,
      "inputs": [
        {
          "indexed": true,
          "internalType": "bytes32",
          "name": "marketId",
          "type": "bytes32"
        },
        {
          "indexed": true,
          "internalType": "address",
          "name": "creator",
          "type": "address"
        },
        {
          "indexed": false,
          "internalType": "address",
          "name": "referenceRateOracle",
          "type": "address"
        },
        {
          "indexed": false,
          "internalType": "address",
          "name": "baseSwapRateOracle",
          "type": "address"
        },
        {
          "indexed": true,
          "internalType": "address",
          "name": "swapToken",
          "type": "address"
        },
        {
          "indexed": false,
          "internalType": "uint64",
          "name": "leverageMultiplier",
          "type": "uint64"
        },
        {
          "indexed": false,
          "internalType": "uint32",
          "name": "swapTerm",
          "type": "uint32"
        },
        {
          "indexed": false,
          "internalType": "enum Types.RateType",
          "name": "rateType",
          "type": "uint8"
        },
        {
          "indexed": false,
          "internalType": "bytes32",
          "name": "correspondingMarketId",
          "type": "bytes32"
        }
      ],
      "name": "MarketCreated",
      "type": "event"
    },
    {
      "anonymous": false,
      "inputs": [
        {
          "indexed": true,
          "internalType": "bytes32",
          "name": "fixedMarketId",
          "type": "bytes32"
        },
        {
          "indexed": true,
          "internalType": "bytes32",
          "name": "floatingMarketId",
          "type": "bytes32"
        },
        {
          "indexed": true,
          "internalType": "address",
          "name": "creator",
          "type": "address"
        },
        {
          "indexed": false,
          "internalType": "address",
          "name": "feeToken",
          "type": "address"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "feeAmount",
          "type": "uint256"
        }
      ],
      "name": "MarketCreationFeeCollected",
      "type": "event"
    },
    {
      "anonymous": false,
      "inputs": [
        {
          "indexed": true,
          "internalType": "bytes32",
          "name": "fixedMarketId",
          "type": "bytes32"
        },
        {
          "indexed": true,
          "internalType": "bytes32",
          "name": "floatingMarketId",
          "type": "bytes32"
        },
        {
          "indexed": true,
          "internalType": "address",
          "name": "creator",
          "type": "address"
        },
        {
          "indexed": false,
          "internalType": "address",
          "name": "feeToken",
          "type": "address"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "feeAmount",
          "type": "uint256"
        }
      ],
      "name": "MarketCreationFeeForegone",
      "type": "event"
    },
    {
      "anonymous": false,
      "inputs": [
        {
          "indexed": true,
          "internalType": "bytes32",
          "name": "marketId",
          "type": "bytes32"
        },
        {
          "indexed": true,
          "internalType": "address",
          "name": "lp",
          "type": "address"
        },
        {
          "indexed": false,
          "internalType": "bool",
          "name": "isWhitelisted",
          "type": "bool"
        }
      ],
      "name": "MarketLpWhitelistUpdated",
      "type": "event"
    },
    {
      "anonymous": false,
      "inputs": [
        {
          "indexed": true,
          "internalType": "bytes32",
          "name": "marketId",
          "type": "bytes32"
        },
        {
          "indexed": false,
          "internalType": "address",
          "name": "newOwner",
          "type": "address"
        }
      ],
      "name": "MarketOwnerChanged",
      "type": "event"
    },
    {
      "anonymous": false,
      "inputs": [
        {
          "indexed": true,
          "internalType": "bytes32",
          "name": "marketId",
          "type": "bytes32"
        },
        {
          "indexed": true,
          "internalType": "address",
          "name": "currentOwner",
          "type": "address"
        },
        {
          "indexed": true,
          "internalType": "address",
          "name": "newOwner",
          "type": "address"
        }
      ],
      "name": "MarketOwnershipTransferStarted",
      "type": "event"
    },
    {
      "anonymous": false,
      "inputs": [
        {
          "indexed": true,
          "internalType": "bytes32",
          "name": "marketId",
          "type": "bytes32"
        }
      ],
      "name": "PoolCollateralZeroed",
      "type": "event"
    },
    {
      "anonymous": false,
      "inputs": [
        {
          "indexed": true,
          "internalType": "bytes32",
          "name": "marketId",
          "type": "bytes32"
        },
        {
          "indexed": true,
          "internalType": "address",
          "name": "buyer",
          "type": "address"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "feeAmount",
          "type": "uint256"
        }
      ],
      "name": "ProtocolFeeCollected",
      "type": "event"
    },
    {
      "anonymous": false,
      "inputs": [
        {
          "indexed": true,
          "internalType": "bytes32",
          "name": "marketId",
          "type": "bytes32"
        },
        {
          "indexed": true,
          "internalType": "address",
          "name": "payer",
          "type": "address"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "amount",
          "type": "uint256"
        }
      ],
      "name": "ProtocolFeeForegone",
      "type": "event"
    },
    {
      "anonymous": false,
      "inputs": [
        {
          "indexed": true,
          "internalType": "bytes32",
          "name": "marketId",
          "type": "bytes32"
        },
        {
          "indexed": true,
          "internalType": "bytes32",
          "name": "swapId",
          "type": "bytes32"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "clipped",
          "type": "uint256"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "booked",
          "type": "uint256"
        },
        {
          "indexed": false,
          "internalType": "bool",
          "name": "isLiquidation",
          "type": "bool"
        }
      ],
      "name": "SettlementVestingClipped",
      "type": "event"
    },
    {
      "anonymous": false,
      "inputs": [
        {
          "indexed": true,
          "internalType": "bytes32",
          "name": "marketId",
          "type": "bytes32"
        },
        {
          "indexed": true,
          "internalType": "bytes32",
          "name": "swapId",
          "type": "bytes32"
        },
        {
          "indexed": true,
          "internalType": "address",
          "name": "onBehalfOf",
          "type": "address"
        },
        {
          "indexed": false,
          "internalType": "address",
          "name": "caller",
          "type": "address"
        },
        {
          "indexed": false,
          "internalType": "uint8",
          "name": "closureType",
          "type": "uint8"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "buyerCollateralReleased",
          "type": "uint256"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "lpCollateralReleased",
          "type": "uint256"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "amountSettled",
          "type": "uint256"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "totalPaymentsMade",
          "type": "uint256"
        },
        {
          "indexed": false,
          "internalType": "uint8",
          "name": "netRecipient",
          "type": "uint8"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "floatingPayment",
          "type": "uint256"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "fixedPayment",
          "type": "uint256"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "earlyExitFee",
          "type": "uint256"
        },
        {
          "indexed": false,
          "internalType": "int256",
          "name": "floatingRate",
          "type": "int256"
        },
        {
          "indexed": false,
          "internalType": "int256",
          "name": "netSettlement",
          "type": "int256"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "liquidatorReward",
          "type": "uint256"
        }
      ],
      "name": "SwapClosed",
      "type": "event"
    },
    {
      "anonymous": false,
      "inputs": [
        {
          "indexed": true,
          "internalType": "bytes32",
          "name": "marketId",
          "type": "bytes32"
        },
        {
          "indexed": true,
          "internalType": "bytes32",
          "name": "swapId",
          "type": "bytes32"
        },
        {
          "indexed": true,
          "internalType": "address",
          "name": "onBehalfOf",
          "type": "address"
        },
        {
          "indexed": false,
          "internalType": "address",
          "name": "caller",
          "type": "address"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "notionalAmount",
          "type": "uint256"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "buyerCollateral",
          "type": "uint256"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "poolCollateralBacking",
          "type": "uint256"
        },
        {
          "indexed": false,
          "internalType": "int256",
          "name": "swapRate",
          "type": "int256"
        },
        {
          "indexed": false,
          "internalType": "int256",
          "name": "baseRate",
          "type": "int256"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "entryTimestamp",
          "type": "uint256"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "entryFloatingIndex",
          "type": "uint256"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "utilFee",
          "type": "uint256"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "riskPremium",
          "type": "uint256"
        },
        {
          "indexed": false,
          "internalType": "uint32",
          "name": "swapTerm",
          "type": "uint32"
        },
        {
          "indexed": false,
          "internalType": "uint8",
          "name": "rateType",
          "type": "uint8"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "protocolFee",
          "type": "uint256"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "liquidationBounty",
          "type": "uint256"
        }
      ],
      "name": "SwapCreated",
      "type": "event"
    },
    {
      "anonymous": false,
      "inputs": [
        {
          "indexed": true,
          "internalType": "bytes32",
          "name": "marketId",
          "type": "bytes32"
        },
        {
          "indexed": true,
          "internalType": "bytes32",
          "name": "swapId",
          "type": "bytes32"
        },
        {
          "indexed": true,
          "internalType": "address",
          "name": "liquidatedParty",
          "type": "address"
        },
        {
          "indexed": false,
          "internalType": "bool",
          "name": "buyerLiquidated",
          "type": "bool"
        },
        {
          "indexed": false,
          "internalType": "bool",
          "name": "poolLiquidated",
          "type": "bool"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "collateralTransferred",
          "type": "uint256"
        },
        {
          "indexed": false,
          "internalType": "address",
          "name": "liquidator",
          "type": "address"
        }
      ],
      "name": "SwapLiquidated",
      "type": "event"
    },
    {
      "anonymous": false,
      "inputs": [
        {
          "indexed": true,
          "internalType": "bytes32",
          "name": "swapId",
          "type": "bytes32"
        },
        {
          "indexed": true,
          "internalType": "address",
          "name": "previousOwner",
          "type": "address"
        },
        {
          "indexed": true,
          "internalType": "address",
          "name": "newOwner",
          "type": "address"
        },
        {
          "indexed": false,
          "internalType": "address",
          "name": "caller",
          "type": "address"
        }
      ],
      "name": "SwapTransferred",
      "type": "event"
    },
    {
      "inputs": [],
      "name": "UTIL_AVG_WINDOW",
      "outputs": [
        {
          "internalType": "uint256",
          "name": "",
          "type": "uint256"
        }
      ],
      "stateMutability": "view",
      "type": "function"
    },
    {
      "inputs": [
        {
          "internalType": "bytes32",
          "name": "marketId",
          "type": "bytes32"
        }
      ],
      "name": "acceptMarketOwnership",
      "outputs": [],
      "stateMutability": "nonpayable",
      "type": "function"
    },
    {
      "inputs": [],
      "name": "admin",
      "outputs": [
        {
          "internalType": "contract Admin",
          "name": "",
          "type": "address"
        }
      ],
      "stateMutability": "view",
      "type": "function"
    },
    {
      "inputs": [
        {
          "internalType": "bytes32",
          "name": "marketId",
          "type": "bytes32"
        }
      ],
      "name": "advanceExpiryPointer",
      "outputs": [],
      "stateMutability": "nonpayable",
      "type": "function"
    },
    {
      "inputs": [
        {
          "internalType": "uint256",
          "name": "",
          "type": "uint256"
        }
      ],
      "name": "allMarketIds",
      "outputs": [
        {
          "internalType": "bytes32",
          "name": "",
          "type": "bytes32"
        }
      ],
      "stateMutability": "view",
      "type": "function"
    },
    {
      "inputs": [
        {
          "internalType": "bytes32",
          "name": "marketId",
          "type": "bytes32"
        }
      ],
      "name": "anyBucketCapBinds",
      "outputs": [
        {
          "internalType": "bool",
          "name": "",
          "type": "bool"
        }
      ],
      "stateMutability": "view",
      "type": "function"
    },
    {
      "inputs": [
        {
          "internalType": "bytes32",
          "name": "marketId",
          "type": "bytes32"
        },
        {
          "internalType": "uint256",
          "name": "notionalAmount",
          "type": "uint256"
        },
        {
          "internalType": "address",
          "name": "onBehalfOf",
          "type": "address"
        },
        {
          "internalType": "int256",
          "name": "rateBound",
          "type": "int256"
        },
        {
          "internalType": "uint256",
          "name": "maxMarkup",
          "type": "uint256"
        },
        {
          "internalType": "uint256",
          "name": "maxTotalIn",
          "type": "uint256"
        }
      ],
      "name": "buySwap",
      "outputs": [
        {
          "internalType": "bytes32",
          "name": "",
          "type": "bytes32"
        }
      ],
      "stateMutability": "nonpayable",
      "type": "function"
    },
    {
      "inputs": [
        {
          "internalType": "bytes32",
          "name": "swapId",
          "type": "bytes32"
        }
      ],
      "name": "claimEscrow",
      "outputs": [
        {
          "internalType": "uint256",
          "name": "amount",
          "type": "uint256"
        }
      ],
      "stateMutability": "nonpayable",
      "type": "function"
    },
    {
      "inputs": [
        {
          "internalType": "address",
          "name": "referenceRateOracle",
          "type": "address"
        },
        {
          "internalType": "address",
          "name": "fixedBaseSwapRateOracle",
          "type": "address"
        },
        {
          "internalType": "address",
          "name": "floatingBaseSwapRateOracle",
          "type": "address"
        },
        {
          "internalType": "address",
          "name": "swapToken",
          "type": "address"
        },
        {
          "internalType": "uint64",
          "name": "leverageMultiplier",
          "type": "uint64"
        },
        {
          "internalType": "uint32",
          "name": "swapTerm",
          "type": "uint32"
        },
        {
          "internalType": "uint256",
          "name": "utilFeeSlopeWad",
          "type": "uint256"
        },
        {
          "internalType": "uint256",
          "name": "kinkUtilization",
          "type": "uint256"
        },
        {
          "internalType": "uint256",
          "name": "maxKinkFeeWad",
          "type": "uint256"
        },
        {
          "internalType": "bool",
          "name": "earlyExitAllowed",
          "type": "bool"
        },
        {
          "internalType": "uint256",
          "name": "earlyExitFee",
          "type": "uint256"
        },
        {
          "internalType": "uint256",
          "name": "liquidationIncentive",
          "type": "uint256"
        },
        {
          "internalType": "uint32",
          "name": "numBuckets",
          "type": "uint32"
        },
        {
          "internalType": "uint32",
          "name": "bucketInterval",
          "type": "uint32"
        },
        {
          "internalType": "address",
          "name": "fixedRiskPremiumOracle",
          "type": "address"
        },
        {
          "internalType": "address",
          "name": "floatingRiskPremiumOracle",
          "type": "address"
        },
        {
          "internalType": "bool",
          "name": "lpWhitelistEnabled",
          "type": "bool"
        },
        {
          "internalType": "uint88",
          "name": "minCollateral",
          "type": "uint88"
        },
        {
          "internalType": "enum Types.RateConvention",
          "name": "rateConvention",
          "type": "uint8"
        },
        {
          "internalType": "address",
          "name": "expectedFeeToken",
          "type": "address"
        },
        {
          "internalType": "uint256",
          "name": "maxFeeAmount",
          "type": "uint256"
        },
        {
          "internalType": "uint256",
          "name": "deadline",
          "type": "uint256"
        }
      ],
      "name": "createMarket",
      "outputs": [
        {
          "internalType": "bytes32",
          "name": "fixedMarketId",
          "type": "bytes32"
        },
        {
          "internalType": "bytes32",
          "name": "floatingMarketId",
          "type": "bytes32"
        }
      ],
      "stateMutability": "payable",
      "type": "function"
    },
    {
      "inputs": [
        {
          "internalType": "bytes32",
          "name": "",
          "type": "bytes32"
        }
      ],
      "name": "escrowedCollateral",
      "outputs": [
        {
          "internalType": "uint256",
          "name": "",
          "type": "uint256"
        }
      ],
      "stateMutability": "view",
      "type": "function"
    },
    {
      "inputs": [
        {
          "components": [
            {
              "internalType": "bytes32",
              "name": "swapId",
              "type": "bytes32"
            },
            {
              "internalType": "uint256",
              "name": "minExitAmount",
              "type": "uint256"
            }
          ],
          "internalType": "struct Types.ExitRequest[]",
          "name": "requests",
          "type": "tuple[]"
        },
        {
          "internalType": "address",
          "name": "onBehalfOf",
          "type": "address"
        }
      ],
      "name": "exitSwapEarly",
      "outputs": [
        {
          "components": [
            {
              "internalType": "uint256",
              "name": "settlementAmount",
              "type": "uint256"
            },
            {
              "internalType": "uint8",
              "name": "netRecipient",
              "type": "uint8"
            }
          ],
          "internalType": "struct Types.SettlementResult[]",
          "name": "results",
          "type": "tuple[]"
        }
      ],
      "stateMutability": "nonpayable",
      "type": "function"
    },
    {
      "inputs": [],
      "name": "getAllMarketIds",
      "outputs": [
        {
          "internalType": "bytes32[]",
          "name": "",
          "type": "bytes32[]"
        }
      ],
      "stateMutability": "view",
      "type": "function"
    },
    {
      "inputs": [
        {
          "internalType": "bytes32",
          "name": "swapId",
          "type": "bytes32"
        }
      ],
      "name": "getBuyerSettlementValue",
      "outputs": [
        {
          "internalType": "uint256",
          "name": "buyerValue",
          "type": "uint256"
        }
      ],
      "stateMutability": "view",
      "type": "function"
    },
    {
      "inputs": [
        {
          "internalType": "bytes32",
          "name": "marketId",
          "type": "bytes32"
        },
        {
          "internalType": "uint256",
          "name": "index",
          "type": "uint256"
        }
      ],
      "name": "getExpiryQueueEntry",
      "outputs": [
        {
          "internalType": "bytes32",
          "name": "",
          "type": "bytes32"
        }
      ],
      "stateMutability": "view",
      "type": "function"
    },
    {
      "inputs": [
        {
          "internalType": "bytes32",
          "name": "marketId",
          "type": "bytes32"
        }
      ],
      "name": "getExpiryQueueState",
      "outputs": [
        {
          "internalType": "uint256",
          "name": "length",
          "type": "uint256"
        },
        {
          "internalType": "uint256",
          "name": "pointer",
          "type": "uint256"
        }
      ],
      "stateMutability": "view",
      "type": "function"
    },
    {
      "inputs": [
        {
          "internalType": "bytes32",
          "name": "marketId",
          "type": "bytes32"
        }
      ],
      "name": "getFreshIndex",
      "outputs": [
        {
          "internalType": "uint256",
          "name": "",
          "type": "uint256"
        }
      ],
      "stateMutability": "view",
      "type": "function"
    },
    {
      "inputs": [
        {
          "internalType": "bytes32",
          "name": "swapId",
          "type": "bytes32"
        }
      ],
      "name": "getFreshSwapNetAmount",
      "outputs": [
        {
          "internalType": "uint256",
          "name": "netAmount",
          "type": "uint256"
        },
        {
          "internalType": "uint8",
          "name": "netRecipient",
          "type": "uint8"
        }
      ],
      "stateMutability": "nonpayable",
      "type": "function"
    },
    {
      "inputs": [
        {
          "internalType": "bytes32",
          "name": "marketId",
          "type": "bytes32"
        },
        {
          "internalType": "uint256",
          "name": "targetTime",
          "type": "uint256"
        }
      ],
      "name": "getIndexAt",
      "outputs": [
        {
          "internalType": "uint256",
          "name": "",
          "type": "uint256"
        }
      ],
      "stateMutability": "view",
      "type": "function"
    },
    {
      "inputs": [
        {
          "internalType": "bytes32",
          "name": "marketId",
          "type": "bytes32"
        },
        {
          "internalType": "address",
          "name": "account",
          "type": "address"
        }
      ],
      "name": "getLpPosition",
      "outputs": [
        {
          "components": [
            {
              "internalType": "uint256",
              "name": "shares",
              "type": "uint256"
            },
            {
              "internalType": "uint256",
              "name": "entryPrice",
              "type": "uint256"
            },
            {
              "internalType": "uint64",
              "name": "lastDepositBlock",
              "type": "uint64"
            },
            {
              "internalType": "uint64",
              "name": "vestEndTimestamp",
              "type": "uint64"
            }
          ],
          "internalType": "struct Types.LpPosition",
          "name": "",
          "type": "tuple"
        }
      ],
      "stateMutability": "view",
      "type": "function"
    },
    {
      "inputs": [
        {
          "internalType": "bytes32",
          "name": "marketId",
          "type": "bytes32"
        },
        {
          "internalType": "address",
          "name": "lpAddress",
          "type": "address"
        }
      ],
      "name": "getLpShares",
      "outputs": [
        {
          "internalType": "uint256",
          "name": "",
          "type": "uint256"
        }
      ],
      "stateMutability": "view",
      "type": "function"
    },
    {
      "inputs": [
        {
          "internalType": "bytes32",
          "name": "marketId",
          "type": "bytes32"
        },
        {
          "internalType": "address",
          "name": "lpAddress",
          "type": "address"
        }
      ],
      "name": "getLpValue",
      "outputs": [
        {
          "internalType": "uint256",
          "name": "",
          "type": "uint256"
        }
      ],
      "stateMutability": "view",
      "type": "function"
    },
    {
      "inputs": [
        {
          "internalType": "address",
          "name": "oracle",
          "type": "address"
        }
      ],
      "name": "getOracleIndexData",
      "outputs": [
        {
          "internalType": "uint256",
          "name": "currentIndex",
          "type": "uint256"
        },
        {
          "internalType": "uint256",
          "name": "lastUpdate",
          "type": "uint256"
        },
        {
          "internalType": "enum Types.RateConvention",
          "name": "convention",
          "type": "uint8"
        },
        {
          "internalType": "int256",
          "name": "cumulativeRateTime",
          "type": "int256"
        }
      ],
      "stateMutability": "view",
      "type": "function"
    },
    {
      "inputs": [
        {
          "internalType": "bytes32",
          "name": "marketId",
          "type": "bytes32"
        }
      ],
      "name": "getPoolBurnPrice",
      "outputs": [
        {
          "internalType": "uint256",
          "name": "",
          "type": "uint256"
        }
      ],
      "stateMutability": "view",
      "type": "function"
    },
    {
      "inputs": [
        {
          "internalType": "bytes32",
          "name": "marketId",
          "type": "bytes32"
        }
      ],
      "name": "getPoolMetrics",
      "outputs": [
        {
          "internalType": "uint256",
          "name": "totalShares",
          "type": "uint256"
        },
        {
          "internalType": "uint256",
          "name": "totalCollateral",
          "type": "uint256"
        },
        {
          "internalType": "uint256",
          "name": "lockedCollateral",
          "type": "uint256"
        }
      ],
      "stateMutability": "view",
      "type": "function"
    },
    {
      "inputs": [
        {
          "internalType": "bytes32",
          "name": "marketId",
          "type": "bytes32"
        }
      ],
      "name": "getPoolMintAndBurnPrice",
      "outputs": [
        {
          "internalType": "uint256",
          "name": "mintPrice",
          "type": "uint256"
        },
        {
          "internalType": "uint256",
          "name": "burnPrice",
          "type": "uint256"
        }
      ],
      "stateMutability": "view",
      "type": "function"
    },
    {
      "inputs": [
        {
          "internalType": "bytes32",
          "name": "marketId",
          "type": "bytes32"
        }
      ],
      "name": "getPoolSharePrice",
      "outputs": [
        {
          "internalType": "uint256",
          "name": "",
          "type": "uint256"
        }
      ],
      "stateMutability": "view",
      "type": "function"
    },
    {
      "inputs": [
        {
          "internalType": "bytes32",
          "name": "swapId",
          "type": "bytes32"
        }
      ],
      "name": "getSwapNetAmount",
      "outputs": [
        {
          "internalType": "uint256",
          "name": "netAmount",
          "type": "uint256"
        },
        {
          "internalType": "uint8",
          "name": "netRecipient",
          "type": "uint8"
        }
      ],
      "stateMutability": "view",
      "type": "function"
    },
    {
      "inputs": [
        {
          "internalType": "bytes32",
          "name": "marketId",
          "type": "bytes32"
        },
        {
          "internalType": "enum Types.PriceMode",
          "name": "mode",
          "type": "uint8"
        }
      ],
      "name": "getVirtualSharePrice",
      "outputs": [
        {
          "internalType": "uint256",
          "name": "",
          "type": "uint256"
        }
      ],
      "stateMutability": "view",
      "type": "function"
    },
    {
      "inputs": [
        {
          "internalType": "address",
          "name": "",
          "type": "address"
        },
        {
          "internalType": "address",
          "name": "",
          "type": "address"
        }
      ],
      "name": "isAuthorized",
      "outputs": [
        {
          "internalType": "bool",
          "name": "",
          "type": "bool"
        }
      ],
      "stateMutability": "view",
      "type": "function"
    },
    {
      "inputs": [],
      "name": "isLocked",
      "outputs": [
        {
          "internalType": "bool",
          "name": "",
          "type": "bool"
        }
      ],
      "stateMutability": "view",
      "type": "function"
    },
    {
      "inputs": [
        {
          "internalType": "bytes32",
          "name": "swapId",
          "type": "bytes32"
        }
      ],
      "name": "liquidateSwap",
      "outputs": [],
      "stateMutability": "nonpayable",
      "type": "function"
    },
    {
      "inputs": [
        {
          "internalType": "bytes32[]",
          "name": "swapIds",
          "type": "bytes32[]"
        }
      ],
      "name": "makePayment",
      "outputs": [
        {
          "components": [
            {
              "internalType": "uint256",
              "name": "settlementAmount",
              "type": "uint256"
            },
            {
              "internalType": "uint8",
              "name": "netRecipient",
              "type": "uint8"
            }
          ],
          "internalType": "struct Types.SettlementResult[]",
          "name": "results",
          "type": "tuple[]"
        }
      ],
      "stateMutability": "nonpayable",
      "type": "function"
    },
    {
      "inputs": [
        {
          "internalType": "bytes32",
          "name": "",
          "type": "bytes32"
        },
        {
          "internalType": "address",
          "name": "",
          "type": "address"
        }
      ],
      "name": "marketLpWhitelist",
      "outputs": [
        {
          "internalType": "bool",
          "name": "",
          "type": "bool"
        }
      ],
      "stateMutability": "view",
      "type": "function"
    },
    {
      "inputs": [
        {
          "internalType": "bytes32",
          "name": "",
          "type": "bytes32"
        }
      ],
      "name": "markets",
      "outputs": [
        {
          "internalType": "address",
          "name": "baseSwapRateOracle",
          "type": "address"
        },
        {
          "internalType": "address",
          "name": "referenceRateOracle",
          "type": "address"
        },
        {
          "internalType": "address",
          "name": "swapToken",
          "type": "address"
        },
        {
          "internalType": "uint64",
          "name": "leverageMultiplier",
          "type": "uint64"
        },
        {
          "internalType": "uint32",
          "name": "swapTerm",
          "type": "uint32"
        },
        {
          "internalType": "enum Types.RateType",
          "name": "rateType",
          "type": "uint8"
        },
        {
          "internalType": "uint32",
          "name": "numBuckets",
          "type": "uint32"
        },
        {
          "internalType": "bool",
          "name": "exists",
          "type": "bool"
        },
        {
          "internalType": "bytes32",
          "name": "correspondingMarketId",
          "type": "bytes32"
        },
        {
          "components": [
            {
              "internalType": "uint256",
              "name": "totalShares",
              "type": "uint256"
            },
            {
              "internalType": "uint256",
              "name": "totalCollateral",
              "type": "uint256"
            },
            {
              "internalType": "uint256",
              "name": "lockedCollateral",
              "type": "uint256"
            }
          ],
          "internalType": "struct Types.Pool",
          "name": "pool",
          "type": "tuple"
        },
        {
          "internalType": "uint256",
          "name": "utilFeeSlopeWad",
          "type": "uint256"
        },
        {
          "internalType": "uint256",
          "name": "kinkUtilization",
          "type": "uint256"
        },
        {
          "internalType": "uint256",
          "name": "maxKinkFeeWad",
          "type": "uint256"
        },
        {
          "internalType": "bool",
          "name": "earlyExitAllowed",
          "type": "bool"
        },
        {
          "internalType": "uint256",
          "name": "earlyExitFee",
          "type": "uint256"
        },
        {
          "internalType": "uint256",
          "name": "liquidationIncentive",
          "type": "uint256"
        },
        {
          "internalType": "bool",
          "name": "terminated",
          "type": "bool"
        },
        {
          "internalType": "address",
          "name": "marketOwner",
          "type": "address"
        },
        {
          "internalType": "uint32",
          "name": "bucketInterval",
          "type": "uint32"
        },
        {
          "internalType": "address",
          "name": "riskPremiumOracle",
          "type": "address"
        },
        {
          "internalType": "bool",
          "name": "lpWhitelistEnabled",
          "type": "bool"
        },
        {
          "internalType": "uint88",
          "name": "minCollateral",
          "type": "uint88"
        }
      ],
      "stateMutability": "view",
      "type": "function"
    },
    {
      "inputs": [
        {
          "internalType": "bytes32",
          "name": "",
          "type": "bytes32"
        }
      ],
      "name": "pendingMarketOwner",
      "outputs": [
        {
          "internalType": "address",
          "name": "",
          "type": "address"
        }
      ],
      "stateMutability": "view",
      "type": "function"
    },
    {
      "inputs": [
        {
          "internalType": "address",
          "name": "authorized",
          "type": "address"
        },
        {
          "internalType": "bool",
          "name": "status",
          "type": "bool"
        }
      ],
      "name": "setAuthorization",
      "outputs": [],
      "stateMutability": "nonpayable",
      "type": "function"
    },
    {
      "inputs": [
        {
          "internalType": "bytes32",
          "name": "marketId",
          "type": "bytes32"
        },
        {
          "internalType": "address",
          "name": "lp",
          "type": "address"
        },
        {
          "internalType": "bool",
          "name": "status",
          "type": "bool"
        }
      ],
      "name": "setMarketLpWhitelist",
      "outputs": [],
      "stateMutability": "nonpayable",
      "type": "function"
    },
    {
      "inputs": [
        {
          "internalType": "bytes32",
          "name": "",
          "type": "bytes32"
        }
      ],
      "name": "settlementPayouts",
      "outputs": [
        {
          "internalType": "uint256",
          "name": "",
          "type": "uint256"
        }
      ],
      "stateMutability": "view",
      "type": "function"
    },
    {
      "inputs": [
        {
          "internalType": "bytes32",
          "name": "marketId",
          "type": "bytes32"
        },
        {
          "internalType": "uint256",
          "name": "collateralAmount",
          "type": "uint256"
        },
        {
          "internalType": "address",
          "name": "onBehalfOf",
          "type": "address"
        },
        {
          "internalType": "uint256",
          "name": "minSharesOut",
          "type": "uint256"
        }
      ],
      "name": "supplyCollateral",
      "outputs": [],
      "stateMutability": "nonpayable",
      "type": "function"
    },
    {
      "inputs": [
        {
          "internalType": "bytes32",
          "name": "",
          "type": "bytes32"
        }
      ],
      "name": "swapPositions",
      "outputs": [
        {
          "internalType": "bytes32",
          "name": "marketId",
          "type": "bytes32"
        },
        {
          "internalType": "address",
          "name": "userAddress",
          "type": "address"
        },
        {
          "internalType": "bool",
          "name": "settled",
          "type": "bool"
        },
        {
          "internalType": "bool",
          "name": "isEarlyExit",
          "type": "bool"
        },
        {
          "internalType": "uint256",
          "name": "collateralBalance",
          "type": "uint256"
        },
        {
          "internalType": "uint256",
          "name": "notionalAmount",
          "type": "uint256"
        },
        {
          "internalType": "int256",
          "name": "baseRate",
          "type": "int256"
        },
        {
          "internalType": "int256",
          "name": "swapRate",
          "type": "int256"
        },
        {
          "internalType": "uint256",
          "name": "entryTimestamp",
          "type": "uint256"
        },
        {
          "internalType": "uint256",
          "name": "entryFloatingIndex",
          "type": "uint256"
        },
        {
          "internalType": "uint256",
          "name": "poolCollateralBacking",
          "type": "uint256"
        },
        {
          "internalType": "uint256",
          "name": "utilFee",
          "type": "uint256"
        },
        {
          "internalType": "uint256",
          "name": "riskPremium",
          "type": "uint256"
        },
        {
          "internalType": "uint256",
          "name": "liquidationBounty",
          "type": "uint256"
        }
      ],
      "stateMutability": "view",
      "type": "function"
    },
    {
      "inputs": [
        {
          "internalType": "bytes32",
          "name": "marketId",
          "type": "bytes32"
        }
      ],
      "name": "terminateMarket",
      "outputs": [],
      "stateMutability": "nonpayable",
      "type": "function"
    },
    {
      "inputs": [
        {
          "internalType": "bytes32",
          "name": "marketId",
          "type": "bytes32"
        }
      ],
      "name": "totalLPAvailableCollateral",
      "outputs": [
        {
          "internalType": "uint256",
          "name": "",
          "type": "uint256"
        }
      ],
      "stateMutability": "view",
      "type": "function"
    },
    {
      "inputs": [
        {
          "internalType": "bytes32",
          "name": "marketId",
          "type": "bytes32"
        },
        {
          "internalType": "address",
          "name": "newOwner",
          "type": "address"
        }
      ],
      "name": "transferMarketOwnership",
      "outputs": [],
      "stateMutability": "nonpayable",
      "type": "function"
    },
    {
      "inputs": [
        {
          "internalType": "bytes32",
          "name": "swapId",
          "type": "bytes32"
        },
        {
          "internalType": "address",
          "name": "newOwner",
          "type": "address"
        },
        {
          "internalType": "address",
          "name": "onBehalfOf",
          "type": "address"
        }
      ],
      "name": "transferSwapPosition",
      "outputs": [],
      "stateMutability": "nonpayable",
      "type": "function"
    },
    {
      "inputs": [
        {
          "internalType": "bytes32",
          "name": "marketId",
          "type": "bytes32"
        }
      ],
      "name": "updateMarketRateIndex",
      "outputs": [],
      "stateMutability": "nonpayable",
      "type": "function"
    },
    {
      "inputs": [
        {
          "internalType": "bytes32",
          "name": "",
          "type": "bytes32"
        }
      ],
      "name": "utilAcc",
      "outputs": [
        {
          "internalType": "uint256",
          "name": "avgTotalCollateral",
          "type": "uint256"
        },
        {
          "internalType": "uint64",
          "name": "lastUpdate",
          "type": "uint64"
        }
      ],
      "stateMutability": "view",
      "type": "function"
    },
    {
      "inputs": [
        {
          "internalType": "bytes32",
          "name": "marketId",
          "type": "bytes32"
        }
      ],
      "name": "vestingOutstanding",
      "outputs": [
        {
          "internalType": "uint256",
          "name": "",
          "type": "uint256"
        }
      ],
      "stateMutability": "view",
      "type": "function"
    },
    {
      "inputs": [
        {
          "internalType": "bytes32",
          "name": "marketId",
          "type": "bytes32"
        },
        {
          "internalType": "uint256",
          "name": "amount",
          "type": "uint256"
        },
        {
          "internalType": "address",
          "name": "onBehalfOf",
          "type": "address"
        },
        {
          "internalType": "address",
          "name": "receiver",
          "type": "address"
        },
        {
          "internalType": "uint256",
          "name": "minCollateralOut",
          "type": "uint256"
        },
        {
          "internalType": "uint256",
          "name": "maxSharesToRedeem",
          "type": "uint256"
        }
      ],
      "name": "withdrawCollateral",
      "outputs": [
        {
          "internalType": "uint256",
          "name": "",
          "type": "uint256"
        }
      ],
      "stateMutability": "nonpayable",
      "type": "function"
    },
    {
      "anonymous": false,
      "inputs": [
        {
          "indexed": true,
          "internalType": "address",
          "name": "oracle",
          "type": "address"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "reported",
          "type": "uint256"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "floor",
          "type": "uint256"
        }
      ],
      "name": "IndexClamped",
      "type": "event"
    }
  ]
} as const;

// NOTE: IndexClamped above is appended manually. It is declared in RateIndexLib
// and emitted from the SwapStore address via delegatecall, but public-library
// events land in the LIBRARY's compiled ABI, not SwapCore's — so a plain
// artifact capture drops it and safeOn would silently skip the handler.
// Any future ABI regen must re-append it (union SwapCore + RateIndexLib events).

export const SwapCoreAbi = SwapCoreJSON;
