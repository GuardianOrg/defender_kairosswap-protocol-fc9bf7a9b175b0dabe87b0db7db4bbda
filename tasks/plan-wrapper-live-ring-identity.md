# Plan: make base-rate ring retargets possible through the wrapper

## Why

`IndexBaseRateV1.twarWindowSec` / `minSpacingSec` are immutables and `N = 8` is a compile-time
constant, so the TWAR window never changes on a deployed ring, and a market's base-oracle addresses
are fixed at creation. The only rotation path is `UpgradableTenorRateOracle`'s 3-day timelocked
`queueDownstream` / `activateDownstream`. PR #1053 (H-02) froze the initial downstream's
`baseRateRing()` in the wrapper as an immutable and rejected any other ring at activation
(`RingIdentityMismatch`). A replacement ring is a new address by construction, so that made the
wrapper unable to do the one thing it exists for. Every mainnet base wrapper (USDC and USDT pairs,
fixed and raw) is that version; those markets cannot be retargeted and must be recreated.

## Change (this branch)

- [x] `UpgradableTenorRateOracle`: drop the frozen `_baseRateRing`, `RingIdentityMismatch`, and
      check (D). `baseRateRing()` forwards the CURRENT downstream's ring live, so `createMarket`'s
      E615 gate checks the real topology. Checks (A), (B), (C), (E) unchanged.
- [x] `WrapperRingRetarget.t.sol` (6 tests): a plain 24h ring pair queues and activates on both
      wrappers through the timelock under the cutoff bracket; wrappers report the new ring; the
      existing market pair quotes off it; fixed ≥ floating across tenors; a new market passes E615;
      a HALF retarget leaves the wrappers on two rings and E615 rejects a new market; check (C)
      still rejects a raw view on the compounded side.
- [x] `repoint-wrapper-downstream`: positional `--downstream` list (compounded ring for the fixed
      wrapper, raw view for the `_raw` one), refuses a mixed-ring candidate list, warns on a lone
      wrapper, and gains `engage-cutoff` / `release-cutoff` for the atomic-activation bracket.
- [x] README: "Retargeting a base-rate ring pair" runbook.

## Operational rule this leaves

Ring continuity across a retarget is the owner's: queue both wrappers of a pair onto the new ring
pair in one run; after the timelock engage the cutoff on both, activate both, release both. No
block may read the 12h ring on one side and the 24h ring on the other (the H-02 topology).

## Review (2026-09-16)

- `WrapperRingRetarget.t.sol`: 6 passed. Ring-identity suites (SharedBaseRingH02M10,
  CreateMarketQuoteSemanticsGate, v1.1/BaseOraclePokeInvariance): 22 passed. Every other Foundry
  suite that constructs the tenor wrapper (11 suites): 223 passed.
- `tasks/repointWrapperDownstream.ts`: tsc and eslint clean.
- Not done here: deploying new wrappers/stacks/markets; the auditor note that H-02's wrapper-level
  ring freeze is replaced by E615-at-creation plus the paired-retarget procedure.
