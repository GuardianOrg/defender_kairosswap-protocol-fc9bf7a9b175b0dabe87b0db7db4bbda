# Test Trading Script

This script performs automated test trading on the SwapCore protocol deployed on Sepolia testnet.

## What it does

1. **Generates 10 deterministic wallets** using a static seed phrase
2. **Funds empty wallets** with 0.01 ETH from the deployer account
3. **Gets all markets** from SwapCore on Sepolia
4. **Mints USDC tokens** to each wallet using the first market's swapToken
5. **Approves SwapCore** to spend the USDC tokens
6. **Buys swaps** for each market using randomly selected wallets

## Prerequisites

- Node.js and yarn installed
- Access to Sepolia testnet (via Alchemy or similar)
- `DEPLOYER_PRIVATE_KEY_ENCRYPTED` environment variable set (or the script will use the hardcoded fallback)

## Usage

```bash
# From the packages/hardhat directory
npx ts-node scripts/testTrading.ts
```

## Configuration

The script uses these contract addresses on Sepolia:
- SwapCore: `0x85dC2A76B8C6C55b8d9D8297623742F06dAA1056`
- MockUSDC: `0x690BC691F499A30029C27A143F3baD692FFE9Dc0`

## Deterministic Wallets

The script generates 10 deterministic wallets using the seed phrase:
`"abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"`

This ensures the same wallets are generated on each run, making testing reproducible.

## Generated Wallets

1. `0x023fFdC1530468eb8c8EEbC3e38380b5bc19Cc5d`
2. `0x0E0E05Cf14349469ee3B45dc2fcE50E11B9449B8`
3. `0x432c38a44381668Eda4a3152209AbBFae065b44D`
4. `0x5eEaBfDD0F31CeBf32f8Abf22DA451fE46eAc131`
5. `0x640e7cc27b750144ED08bA09515F3416A988B6a3`
6. `0xa687c8fDF7025BBE7F195b3A1C7cc94031E76020`
7. `0xb0dD88DfcC929A78FEc13daa1bD77843E267c729`
8. `0xd4E5E29f63655d756060AAEaa24bEAE76DF52837`
9. `0x20711274cada253C43375dA83E8AFa2A4Eb4a47D`
10. `0x2355C0cD56efe8d6dB2dFd9470301674074fA1Dd`

## Notes

- The script assumes the SwapCore contract is deployed and has markets created
- It uses the first market's swapToken for minting USDC
- Each wallet gets 1000 USDC minted and approves 1000 USDC for SwapCore
- Each swap uses 100 USDC notional amount
- The script will skip funding wallets that already have sufficient ETH balance
