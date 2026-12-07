// IndexBaseRateV1 / MorphoBaseRateV1: the owner and ownership events the stress monitor alerts on, from
// packages/hardhat/deployments/mainnet/IndexBaseRateV1_aave_v3_usdc_borrow.json (identical on MorphoBaseRateV1).
// The base-rate oracles behind the tenor wrappers; which ones are indexed comes from watchlist.generated.ts.
export const BaseRateOracleAbi = {
  abi: [
    {
      "anonymous": false,
      "inputs": [
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "oldMaxLiveGapSec",
          "type": "uint256"
        },
        {
          "indexed": false,
          "internalType": "uint256",
          "name": "newMaxLiveGapSec",
          "type": "uint256"
        }
      ],
      "name": "MaxLiveGapUpdated",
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
    }
  ] as const,
};
