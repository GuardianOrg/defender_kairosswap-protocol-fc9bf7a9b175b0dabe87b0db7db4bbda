// Events-only ABI for current-signature RiskRateOracle deployments; which ones are
// indexed comes from watchlist.generated.ts. Generated from the deployed Sepolia
// artifact (deployments/sepolia/RiskRateOracle_aave_v3_usdc_borrow.json).
// The superseded Base oracle at 0x0072b8C4… emitted an older 4-arg
// RateBoundsChangeActivated (different topic) — it and the 30d sided-premium
// wrappers it fed are deprecated and no longer indexed.
export const RiskRateOracleAbi = {
  abi: [
  {
    "anonymous": false,
    "inputs": [],
    "name": "EIP712DomainChanged",
    "type": "event"
  },
  {
    "anonymous": false,
    "inputs": [
      {
        "indexed": false,
        "internalType": "uint256",
        "name": "oldMaxAgeSec",
        "type": "uint256"
      },
      {
        "indexed": false,
        "internalType": "uint256",
        "name": "newMaxAgeSec",
        "type": "uint256"
      }
    ],
    "name": "MaxAgeChangeActivated",
    "type": "event"
  },
  {
    "anonymous": false,
    "inputs": [
      {
        "indexed": false,
        "internalType": "uint256",
        "name": "cancelledMaxAgeSec",
        "type": "uint256"
      }
    ],
    "name": "MaxAgeChangeCancelled",
    "type": "event"
  },
  {
    "anonymous": false,
    "inputs": [
      {
        "indexed": false,
        "internalType": "uint256",
        "name": "newMaxAgeSec",
        "type": "uint256"
      },
      {
        "indexed": false,
        "internalType": "uint256",
        "name": "activationTime",
        "type": "uint256"
      }
    ],
    "name": "MaxAgeChangeQueued",
    "type": "event"
  },
  {
    "anonymous": false,
    "inputs": [
      {
        "indexed": false,
        "internalType": "uint256",
        "name": "oldMaxRateChangeWad",
        "type": "uint256"
      },
      {
        "indexed": false,
        "internalType": "uint256",
        "name": "newMaxRateChangeWad",
        "type": "uint256"
      }
    ],
    "name": "MaxRateChangeChangeActivated",
    "type": "event"
  },
  {
    "anonymous": false,
    "inputs": [
      {
        "indexed": false,
        "internalType": "uint256",
        "name": "cancelledMaxRateChangeWad",
        "type": "uint256"
      }
    ],
    "name": "MaxRateChangeChangeCancelled",
    "type": "event"
  },
  {
    "anonymous": false,
    "inputs": [
      {
        "indexed": false,
        "internalType": "uint256",
        "name": "newMaxRateChangeWad",
        "type": "uint256"
      },
      {
        "indexed": false,
        "internalType": "uint256",
        "name": "activationTime",
        "type": "uint256"
      }
    ],
    "name": "MaxRateChangeChangeQueued",
    "type": "event"
  },
  {
    "anonymous": false,
    "inputs": [
      {
        "indexed": false,
        "internalType": "uint256",
        "name": "oldMinUpdateIntervalSec",
        "type": "uint256"
      },
      {
        "indexed": false,
        "internalType": "uint256",
        "name": "newMinUpdateIntervalSec",
        "type": "uint256"
      }
    ],
    "name": "MinUpdateIntervalChangeActivated",
    "type": "event"
  },
  {
    "anonymous": false,
    "inputs": [
      {
        "indexed": false,
        "internalType": "uint256",
        "name": "cancelledMinUpdateIntervalSec",
        "type": "uint256"
      }
    ],
    "name": "MinUpdateIntervalChangeCancelled",
    "type": "event"
  },
  {
    "anonymous": false,
    "inputs": [
      {
        "indexed": false,
        "internalType": "uint256",
        "name": "newMinUpdateIntervalSec",
        "type": "uint256"
      },
      {
        "indexed": false,
        "internalType": "uint256",
        "name": "activationTime",
        "type": "uint256"
      }
    ],
    "name": "MinUpdateIntervalChangeQueued",
    "type": "event"
  },
  {
    "anonymous": false,
    "inputs": [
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
      }
    ],
    "name": "OwnershipTransferStarted",
    "type": "event"
  },
  {
    "anonymous": false,
    "inputs": [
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
      }
    ],
    "name": "OwnershipTransferred",
    "type": "event"
  },
  {
    "anonymous": false,
    "inputs": [],
    "name": "PausabilityRevoked",
    "type": "event"
  },
  {
    "anonymous": false,
    "inputs": [],
    "name": "Paused",
    "type": "event"
  },
  {
    "anonymous": false,
    "inputs": [
      {
        "indexed": false,
        "internalType": "int256",
        "name": "oldMinRateBoundWad",
        "type": "int256"
      },
      {
        "indexed": false,
        "internalType": "int256",
        "name": "oldMaxRateBoundWad",
        "type": "int256"
      },
      {
        "indexed": false,
        "internalType": "int256",
        "name": "newMinRateBoundWad",
        "type": "int256"
      },
      {
        "indexed": false,
        "internalType": "int256",
        "name": "newMaxRateBoundWad",
        "type": "int256"
      },
      {
        "indexed": false,
        "internalType": "bool",
        "name": "forced",
        "type": "bool"
      }
    ],
    "name": "RateBoundsChangeActivated",
    "type": "event"
  },
  {
    "anonymous": false,
    "inputs": [
      {
        "indexed": false,
        "internalType": "int256",
        "name": "cancelledMinRateBoundWad",
        "type": "int256"
      },
      {
        "indexed": false,
        "internalType": "int256",
        "name": "cancelledMaxRateBoundWad",
        "type": "int256"
      }
    ],
    "name": "RateBoundsChangeCancelled",
    "type": "event"
  },
  {
    "anonymous": false,
    "inputs": [
      {
        "indexed": false,
        "internalType": "int256",
        "name": "newMinRateBoundWad",
        "type": "int256"
      },
      {
        "indexed": false,
        "internalType": "int256",
        "name": "newMaxRateBoundWad",
        "type": "int256"
      },
      {
        "indexed": false,
        "internalType": "uint256",
        "name": "activationTime",
        "type": "uint256"
      }
    ],
    "name": "RateBoundsChangeQueued",
    "type": "event"
  },
  {
    "anonymous": false,
    "inputs": [
      {
        "indexed": false,
        "internalType": "uint256",
        "name": "oldValue",
        "type": "uint256"
      },
      {
        "indexed": false,
        "internalType": "uint256",
        "name": "newValue",
        "type": "uint256"
      }
    ],
    "name": "RequiredSignaturesUpdated",
    "type": "event"
  },
  {
    "anonymous": false,
    "inputs": [],
    "name": "RevokePausabilityCancelled",
    "type": "event"
  },
  {
    "anonymous": false,
    "inputs": [
      {
        "indexed": false,
        "internalType": "uint256",
        "name": "activationTime",
        "type": "uint256"
      }
    ],
    "name": "RevokePausabilityQueued",
    "type": "event"
  },
  {
    "anonymous": false,
    "inputs": [
      {
        "indexed": true,
        "internalType": "uint256",
        "name": "tenorSeconds",
        "type": "uint256"
      },
      {
        "indexed": false,
        "internalType": "int256",
        "name": "upRate",
        "type": "int256"
      },
      {
        "indexed": false,
        "internalType": "int256",
        "name": "loRate",
        "type": "int256"
      }
    ],
    "name": "RiskPremiumPosted",
    "type": "event"
  },
  {
    "anonymous": false,
    "inputs": [
      {
        "indexed": true,
        "internalType": "address",
        "name": "signer",
        "type": "address"
      }
    ],
    "name": "SignerAdded",
    "type": "event"
  },
  {
    "anonymous": false,
    "inputs": [
      {
        "indexed": true,
        "internalType": "address",
        "name": "signer",
        "type": "address"
      },
      {
        "indexed": false,
        "internalType": "bool",
        "name": "isAddition",
        "type": "bool"
      }
    ],
    "name": "SignerChangeCancelled",
    "type": "event"
  },
  {
    "anonymous": false,
    "inputs": [
      {
        "indexed": true,
        "internalType": "address",
        "name": "signer",
        "type": "address"
      },
      {
        "indexed": false,
        "internalType": "bool",
        "name": "isAddition",
        "type": "bool"
      },
      {
        "indexed": false,
        "internalType": "uint256",
        "name": "activationTime",
        "type": "uint256"
      }
    ],
    "name": "SignerChangeQueued",
    "type": "event"
  },
  {
    "anonymous": false,
    "inputs": [
      {
        "indexed": true,
        "internalType": "address",
        "name": "signer",
        "type": "address"
      }
    ],
    "name": "SignerRemoved",
    "type": "event"
  },
  {
    "anonymous": false,
    "inputs": [],
    "name": "StoredRatesReset",
    "type": "event"
  },
  {
    "anonymous": false,
    "inputs": [],
    "name": "TenorBucketsChangeCancelled",
    "type": "event"
  },
  {
    "anonymous": false,
    "inputs": [
      {
        "indexed": false,
        "internalType": "uint256[]",
        "name": "newTenorBuckets",
        "type": "uint256[]"
      },
      {
        "indexed": false,
        "internalType": "uint256",
        "name": "activationTime",
        "type": "uint256"
      }
    ],
    "name": "TenorBucketsChangeQueued",
    "type": "event"
  },
  {
    "anonymous": false,
    "inputs": [
      {
        "indexed": false,
        "internalType": "uint256[]",
        "name": "newBuckets",
        "type": "uint256[]"
      }
    ],
    "name": "TenorBucketsUpdated",
    "type": "event"
  },
  {
    "anonymous": false,
    "inputs": [
      {
        "indexed": false,
        "internalType": "uint256",
        "name": "cancelledThreshold",
        "type": "uint256"
      }
    ],
    "name": "ThresholdChangeCancelled",
    "type": "event"
  },
  {
    "anonymous": false,
    "inputs": [
      {
        "indexed": false,
        "internalType": "uint256",
        "name": "newThreshold",
        "type": "uint256"
      },
      {
        "indexed": false,
        "internalType": "uint256",
        "name": "activationTime",
        "type": "uint256"
      }
    ],
    "name": "ThresholdChangeQueued",
    "type": "event"
  },
  {
    "anonymous": false,
    "inputs": [],
    "name": "Unpaused",
    "type": "event"
  }
] as const,
};
