# Deploy provenance — mainnet (chainId 1)

Generated 2026-09-14T19:22:26.840Z by `pnpm provenance --network mainnet` at monorepo HEAD `e91d7c34` 2026-09-14 (chore(deploy): Launch the mainnet USDC and USDT 60d / 90d Aave V3 borrow markets).

| | |
|---|---|
| Records | 51 (46 current, 5 legacy) |
| **Single source commit for every current contract** | `9ad9000b` 2026-08-26 — M-10: Fix/live extreme mass cap (#1130) |
| All current contracts match HEAD source | **no** |
| Sources changed since deploy | `contracts/SwapCore.sol`, `contracts/SwapPositionWrapper.sol`, `contracts/interfaces/External.sol`, `contracts/interfaces/Types.sol`, `contracts/lib/Errors.sol`, `contracts/lib/PoolInternalsLib.sol`, `contracts/lib/SwapFormulas.sol`, `contracts/lib/Utils.sol`, `contracts/oracles/BaseRateAverageIndex/AaveBaseBorrowRateMinimum.sol`, `contracts/oracles/cumulativeIndex/CumulativeIndexBorrowAave.sol` |
| On-chain verification failures | none |

**Source commit** = newest commit whose `contracts/**` files hash to the `metadata.sources` keccak256 values embedded in the deploy record (exact, not inferred from messages). **Artifact commit** = commit that landed the record. **On-chain** = `eth_getCode` vs the runtime recompiled from the record's committed solc input (which must reproduce the record's `deployedBytecode`): `exact`; `immutables` = differs only inside compiler-reported immutable references (one consistent value per immutable); `linked` = additionally, each link reference holds the recorded address of that specific library. Any other differing byte is a `mismatch`.

## Current contracts

| Contract | Address | Source commit | Artifact commit | Block | Matches HEAD | On-chain |
|---|---|---|---|---|---|---|
| `AaveBaseBorrowRateMinimum_aave_v3_usdc_borrow` | `0x04F0081bBb404D5A7B235a456Bb25C7c1B5F9B30` | `beb440c0` 2026-07-30 | `3e2a70a1` 2026-08-28 | 25856144 | **no** (AaveBaseBorrowRateMinimum.sol) | immutables |
| `AaveBaseBorrowRateMinimum_aave_v3_usdt_borrow` | `0x434ACe9279c41611566D521f8cAC86C70F0FC66f` | `beb440c0` 2026-07-30 | `4ce96909` 2026-09-10 | 25948592 | **no** (AaveBaseBorrowRateMinimum.sol) | immutables |
| `Admin` | `0x270C1E07Bb33a57B2081012DeB9ba00b40268999` | `c1e6a8f6` 2026-08-20 | `3e2a70a1` 2026-08-28 | 25856179 | yes | exact |
| `BucketBoundsLib` | `0x648EaD9626Da44a4aa4DD5B79376bF7f686F328A` | `9ad9000b` 2026-08-26 | `3e2a70a1` 2026-08-28 | 25856172 | **no** (External.sol, Types.sol, Errors.sol, PoolInternalsLib.sol, SwapFormulas.sol, Utils.sol) | linked |
| `CumulativeIndexBorrowAave_aave_v3_usdc_borrow` | `0x2beE013B25413353a35Cc8Eb1B642660724BF380` | `a12bdd55` 2026-08-06 | `3e2a70a1` 2026-08-28 | 25856143 | **no** (External.sol, CumulativeIndexBorrowAave.sol) | immutables |
| `CumulativeIndexBorrowAave_aave_v3_usdt_borrow` | `0x6e7731F542A76eA8B6FE0630897Cc413573C7e9E` | `a12bdd55` 2026-08-06 | `4ce96909` 2026-09-10 | 25948584 | **no** (External.sol, CumulativeIndexBorrowAave.sol) | immutables |
| `Errors` | `0x06ee4e117121A602975BEFb0F7dF4AF69371832C` | `a12bdd55` 2026-08-06 | `3e2a70a1` 2026-08-28 | 25856156 | **no** (Errors.sol) | exact |
| `IndexBaseRateV1_aave_v3_usdc_borrow` | `0x0340af51A60d81B5cD9C340B7d565f441d30F184` | `82d180e8` 2026-08-24 | `3e2a70a1` 2026-08-28 | 25856147 | **no** (External.sol) | immutables |
| `IndexBaseRateV1_aave_v3_usdt_borrow` | `0x10B927740827f0D0e4cE3912Df8ecf91D75Fd163` | `82d180e8` 2026-08-24 | `4ce96909` 2026-09-10 | 25948593 | **no** (External.sol) | immutables |
| `MockERC20` | `0x0e41063042BF8f59562589dB104159dc5b82B3AE` | `affdc0f4` 2026-04-28 | `3e2a70a1` 2026-08-28 | 25856134 | yes | immutables |
| `PoolInternalsLib` | `0xDf3eBEF2E8ebd0941329e3EBC827F8eF1e11E6d4` | `9ad9000b` 2026-08-26 | `3e2a70a1` 2026-08-28 | 25856162 | **no** (Types.sol, Errors.sol, PoolInternalsLib.sol, SwapFormulas.sol) | linked |
| `RateIndexLib` | `0x485ba2BBe8458Fa102A4280425F759434Af39836` | `9ad9000b` 2026-08-26 | `3e2a70a1` 2026-08-28 | 25856165 | **no** (External.sol, Types.sol, Errors.sol, PoolInternalsLib.sol, SwapFormulas.sol, Utils.sol) | immutables |
| `RawIndexBaseRateV1_aave_v3_usdc_borrow` | `0x0BCC0187a1B9276286A776eC9f5748Fad7fdC92A` | `82d180e8` 2026-08-24 | `3e2a70a1` 2026-08-28 | 25856149 | **no** (External.sol) | immutables |
| `RawIndexBaseRateV1_aave_v3_usdt_borrow` | `0xd4c77FfC646140537b5FA432B3f727380C431006` | `82d180e8` 2026-08-24 | `4ce96909` 2026-09-10 | 25948594 | **no** (External.sol) | immutables |
| `RiskRateOracle_aave_v3_usdc_borrow` | `0x9D2AB2720A374399AE922AFfBc075f6d0ceAB945` | `1126df5c` 2026-08-24 | `a11cf238` 2026-08-25 | 25833402 | **no** (External.sol) | immutables |
| `RiskRateOracle_aave_v3_usdc_borrow_1d` | `0x4789dC31aa8d22298275292F95b57dd8526c7955` | `1126df5c` 2026-08-24 | `b2e065a0` 2026-09-08 | 25933780 | **no** (External.sol) | immutables |
| `RiskRateOracle_aave_v3_usdt_borrow` | `0x47C228A3B0532A52a45aBB5a568Fc22062547F28` | `1126df5c` 2026-08-24 | `0d2bc748` 2026-09-10 | 25948631 | **no** (External.sol) | immutables |
| `SwapCore` | `0x8d271F5196Dd19E9C4A117ff8053285134582895` | `9ad9000b` 2026-08-26 | `3e2a70a1` 2026-08-28 | 25856182 | **no** (SwapCore.sol, External.sol, Types.sol, Errors.sol, PoolInternalsLib.sol, SwapFormulas.sol, Utils.sol) | alias-of-store — ABI alias at the SwapStore address; ERC-1967 impl slot → SwapCoreImpl 0xdC583a3834347ff61A0B347d7Af8D6542e01F03C |
| `SwapCoreImpl` | `0xdC583a3834347ff61A0B347d7Af8D6542e01F03C` | `9ad9000b` 2026-08-26 | `3e2a70a1` 2026-08-28 | 25856182 | **no** (SwapCore.sol, External.sol, Types.sol, Errors.sol, PoolInternalsLib.sol, SwapFormulas.sol, Utils.sol) | linked |
| `SwapFormulas` | `0x02761017D3BC913388D5b3F41c165Cc3F4318410` | `9ad9000b` 2026-08-26 | `3e2a70a1` 2026-08-28 | 25856159 | **no** (Types.sol, Errors.sol, SwapFormulas.sol) | exact |
| `SwapPositionWrapper` | `0xF2FB84cC6cfB178EF4c9F559A1beaaD2A698457E` | `9ad9000b` 2026-08-26 | `3e2a70a1` 2026-08-28 | 25856188 | **no** (SwapPositionWrapper.sol, Types.sol) | immutables |
| `SwapStore` | `0x8d271F5196Dd19E9C4A117ff8053285134582895` | `adfea814` 2026-08-19 (via SwapStoreGovernor) | `3e2a70a1` 2026-08-28 | — | yes | immutables — compiled from SwapStoreGovernor's solc input |
| `SwapStoreGovernor` | `0x5eE50B1269158AdE85d3713B2fE9856c9C31Af1E` | `c1e6a8f6` 2026-08-20 | `3e2a70a1` 2026-08-28 | 25856185 | yes | immutables |
| `UpgradableSidedPremiumOracle_aave_v3_usdc_borrow_1d_lo` | `0x78182088202453EbBe942432F968Cdc7055451B6` | `a12bdd55` 2026-08-06 | `a11cf238` 2026-08-25 | 25833404 | **no** (External.sol) | immutables |
| `UpgradableSidedPremiumOracle_aave_v3_usdc_borrow_1d_signal_lo` | `0x9858fB831024A10276072028355e732516C99fD5` | `a12bdd55` 2026-08-06 | `b2e065a0` 2026-09-08 | 25933787 | **no** (External.sol) | immutables |
| `UpgradableSidedPremiumOracle_aave_v3_usdc_borrow_1d_signal_up` | `0x9D8066F2853224173613B8aDe6aD3B1d4a5e4520` | `a12bdd55` 2026-08-06 | `b2e065a0` 2026-09-08 | 25933785 | **no** (External.sol) | immutables |
| `UpgradableSidedPremiumOracle_aave_v3_usdc_borrow_1d_up` | `0x61d879FEc107b82455e87fc3d731a70afc679c88` | `a12bdd55` 2026-08-06 | `a11cf238` 2026-08-25 | 25833403 | **no** (External.sol) | immutables |
| `UpgradableSidedPremiumOracle_aave_v3_usdc_borrow_30d_lo` | `0x0cFfe794F861B0Fe589845318CA006D2392eFD77` | `a12bdd55` 2026-08-06 | `390114e0` 2026-09-09 | 25941704 | **no** (External.sol) | immutables |
| `UpgradableSidedPremiumOracle_aave_v3_usdc_borrow_30d_up` | `0x5739c7Fc6114b6aEC7669cb7c3137cf8a80F203A` | `a12bdd55` 2026-08-06 | `390114e0` 2026-09-09 | 25941703 | **no** (External.sol) | immutables |
| `UpgradableSidedPremiumOracle_aave_v3_usdc_borrow_60d_lo` | `0x05EDcDaF7874428a1e425F8ab22C5467bdF94Bb7` | `a12bdd55` 2026-08-06 | `e91d7c34` 2026-09-14 | 25977527 | **no** (External.sol) | immutables |
| `UpgradableSidedPremiumOracle_aave_v3_usdc_borrow_60d_up` | `0xc3453b514483D9f0857a0Fd71a2d54B72dE07514` | `a12bdd55` 2026-08-06 | `e91d7c34` 2026-09-14 | 25977526 | **no** (External.sol) | immutables |
| `UpgradableSidedPremiumOracle_aave_v3_usdc_borrow_90d_lo` | `0xeA09adaa654B9901cb3D3900cB96f1BEDebdb410` | `a12bdd55` 2026-08-06 | `e91d7c34` 2026-09-14 | 25977531 | **no** (External.sol) | immutables |
| `UpgradableSidedPremiumOracle_aave_v3_usdc_borrow_90d_up` | `0x7D59eAB00a7FBfDCC32562350b4a056bcf57F7EC` | `a12bdd55` 2026-08-06 | `e91d7c34` 2026-09-14 | 25977530 | **no** (External.sol) | immutables |
| `UpgradableSidedPremiumOracle_aave_v3_usdt_borrow_30d_lo` | `0x5042b62995abD2A705A2CBAC93549E9FE3F1B8f8` | `a12bdd55` 2026-08-06 | `5006f199` 2026-09-10 | 25948658 | **no** (External.sol) | immutables |
| `UpgradableSidedPremiumOracle_aave_v3_usdt_borrow_30d_up` | `0x0B6D3D82A65a73350E63b6b0733EC8C54204C02B` | `a12bdd55` 2026-08-06 | `5006f199` 2026-09-10 | 25948657 | **no** (External.sol) | immutables |
| `UpgradableSidedPremiumOracle_aave_v3_usdt_borrow_60d_lo` | `0x8e343B4aFda0A18E6d219B9Fd9ea6f8747f5d57a` | `a12bdd55` 2026-08-06 | `e91d7c34` 2026-09-14 | 25977596 | **no** (External.sol) | immutables |
| `UpgradableSidedPremiumOracle_aave_v3_usdt_borrow_60d_up` | `0x5CE1048D1DDC3A74cb09eA7882E79f208E669B86` | `a12bdd55` 2026-08-06 | `e91d7c34` 2026-09-14 | 25977595 | **no** (External.sol) | immutables |
| `UpgradableSidedPremiumOracle_aave_v3_usdt_borrow_90d_lo` | `0xBAA28B8056Ef1a7732B03C242B105D9Ef4cc91c7` | `a12bdd55` 2026-08-06 | `e91d7c34` 2026-09-14 | 25977600 | **no** (External.sol) | immutables |
| `UpgradableSidedPremiumOracle_aave_v3_usdt_borrow_90d_up` | `0x57f493F2Ed0B1c33d62730822bDE18bF527a506F` | `a12bdd55` 2026-08-06 | `e91d7c34` 2026-09-14 | 25977599 | **no** (External.sol) | immutables |
| `UpgradableTenorRateOracle_aave_v3_usdc_borrow` | `0xA02eF38209FDd5AcC6e1e2A35eeEC7FeC98b9a06` | `9ad9000b` 2026-08-26 | `3e2a70a1` 2026-08-28 | 25856150 | **no** (External.sol, Types.sol) | immutables |
| `UpgradableTenorRateOracle_aave_v3_usdc_borrow_raw` | `0xF6dB5506cD9Bbc8A6a43ff5556FC9BE3B8e00642` | `9ad9000b` 2026-08-26 | `3e2a70a1` 2026-08-28 | 25856151 | **no** (External.sol, Types.sol) | immutables |
| `UpgradableTenorRateOracle_aave_v3_usdt_borrow` | `0x652C91cd2356feE8857Dc9FD69Cb036B53741725` | `9ad9000b` 2026-08-26 | `4ce96909` 2026-09-10 | 25948595 | **no** (External.sol, Types.sol) | immutables |
| `UpgradableTenorRateOracle_aave_v3_usdt_borrow_raw` | `0x6a66F02774Dfd434790A54F39A84e337e801916c` | `9ad9000b` 2026-08-26 | `4ce96909` 2026-09-10 | 25948597 | **no** (External.sol, Types.sol) | immutables |
| `Utils` | `0xa98DD284776b4eF615984a90596ef7DF58D9D17A` | `9ad9000b` 2026-08-26 | `3e2a70a1` 2026-08-28 | 25856168 | **no** (External.sol, Types.sol, Errors.sol, PoolInternalsLib.sol, SwapFormulas.sol, Utils.sol) | linked |
| `Views` | `0x91a42cAEB51C016465A99396aF63cAe2D5Ac8bC0` | `9ad9000b` 2026-08-26 | `3e2a70a1` 2026-08-28 | 25856189 | **no** (External.sol, Types.sol, Errors.sol, PoolInternalsLib.sol, SwapFormulas.sol, Utils.sol) | linked |
| `VirtualShareLib` | `0x716d8B526B1deD0B3f23cE72c64C9B43C9E9B1E1` | `9ad9000b` 2026-08-26 | `3e2a70a1` 2026-08-28 | 25856176 | **no** (External.sol, Types.sol, Errors.sol, PoolInternalsLib.sol, SwapFormulas.sol, Utils.sol) | linked |

## Legacy (superseded) records

| Contract | Address | Source commit | Artifact commit | Block | Matches HEAD | On-chain |
|---|---|---|---|---|---|---|
| `AaveBaseBorrowRateMinimum_aave_v3_usdc_borrow_legacy_pre_h02` | `0x1db3913CabA0485180a0A1aEdD53551F432e1C4D` | `049bb4a2` 2026-05-10 | `3e2a70a1` 2026-08-28 | 25338739 | **no** (AaveBaseBorrowRateMinimum.sol) | immutables |
| `CumulativeIndexBorrowAave_aave_v3_usdc_borrow_legacy_pre_h02` | `0xB921dbbC5b77787Ffd1C3cC78e6432df03025bb7` | `83942615` 2026-05-20 | `3e2a70a1` 2026-08-28 | 25338738 | **no** (External.sol, AbstractCumulativeIndex.sol, CumulativeIndexBorrowAave.sol) | immutables |
| `IndexBaseRateV1_aave_v3_usdc_borrow_legacy_pre_h02` | `0xb11F5E14DE0403f3E1Db726d4811bdF3F9183Ae2` | `be1a15cd` 2026-06-02 | `3e2a70a1` 2026-08-28 | 25338740 | **no** (External.sol, IndexBaseRateV1.sol) | immutables |
| `RiskRateOracle_aave_v3_usdc_borrow_legacy_pre_h02` | `0x763bdD139aa638D007f6909E37CBa982EA58Aa9C` | `ed6ac916` 2026-06-24 | `a11cf238` 2026-08-25 | 25403396 | **no** (External.sol, BaseTimelockedOracle.sol, RiskRateOracle.sol) | immutables |
| `UpgradableTenorRateOracle_aave_v3_usdc_borrow_legacy_pre_h02` | `0x9cEe19F1285234570403EE07C015aaE82E6f34dB` | `83942615` 2026-05-20 | `3e2a70a1` 2026-08-28 | 25338741 | **no** (External.sol, BaseUpgradableOracleWrapper.sol, UpgradableTenorRateOracle.sol) | exact |
