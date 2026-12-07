# KairosSwap fuzz harness (Echidna / Medusa)

A property-fuzzing harness for the Trail of Bits fuzzers, driving `SwapCore`
through supply / withdraw / buy / settle / liquidate / oracle-move actions and
asserting the core solvency + accounting invariants.

## Why this is staged here (and not already in `test-foundry/`)

A harness placed under `packages/hardhat/test-foundry/` is compiled by every
`forge test` run, so a harness that fails to compile would break the
`foundry-tests` CI job. This harness was authored in an environment without the
Foundry toolchain, so it has **not been compile-verified**. Staging it here (outside
the forge build path) means it cannot affect CI until you activate it — and
activation compile-verifies first.

## Activate

```bash
cd packages/viper/fuzz
./activate.sh          # copies files into packages/hardhat + runs `forge build`
```

`activate.sh` copies:
- `ViperFuzzHarness.sol` → `packages/hardhat/test-foundry/fuzz/`
- `medusa.json`, `echidna.yaml` → `packages/hardhat/`

and then runs `forge build` — **it aborts if the harness does not compile.** Fix
any compile errors (the most likely churn is a `MockOracle` / `createMarket`
signature drift) before committing. The setup mirrors
`test-foundry/base/BaseTest.sol`, so diff against that if a signature has moved.

## Run

```bash
cd packages/hardhat
medusa fuzz --config medusa.json
# or
echidna . --contract ViperFuzzHarness --config echidna.yaml
```

Viper's fuzzing arm (`packages/viper/src/sandbox/fuzzing.ts`) auto-detects
`medusa.json` / `echidna.yaml` in `packages/hardhat` and runs them on
`viper review --deep-fuzz`; the nightly `deep-fuzz` CI job runs Medusa when the
config is present.

## Invariants asserted

| `property_*` | Viper invariant | Meaning |
|--------------|-----------------|---------|
| `property_solvency` | `INV-SETTLE-SOLVENCY` | core token balance ≥ Σ pool `totalCollateral` |
| `property_lockedLeTotal` | `INV-POOL-LOCKED-LE-TOTAL` | `lockedCollateral ≤ totalCollateral` per market |
| `property_sharePriceFloor` | `INV-SHARE-PRICE-FLOOR` | share price ≥ `MIN_SHARE_PRICE` (1e12) when shares exist |

These are the fuzzer-checkable subset of `src/knowledge/invariants.ts`. Add more
as `property_*` functions here — each one that survives a long campaign is a
candidate to graduate into a Foundry invariant gate in CI (see
`docs/CI_VS_VIPER.md`, the discover → codify → gate loop).

## CI

- **Corpus replay (Tier 1, deterministic):** commit a seed `corpus-medusa/` and
  replay it with a short `testLimit` on PRs — regression, fast, green.
- **Deep campaign (Tier 2, nightly):** `.github/workflows/security.yaml`'s
  `deep-fuzz` job runs the long campaign on a schedule; a new counterexample
  opens an issue rather than blocking a PR.
