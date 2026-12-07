# Halmos Symbolic Property Tests

This directory contains **symbolic property tests** for the math/storage libraries. They are run by [Halmos](https://github.com/a16z/halmos), a symbolic execution tool for Ethereum smart contracts.

## What is this and how is it different from forge tests?

A forge unit test (`function test_foo`) runs your code with one specific input and asserts a result. A forge fuzz test (`function testFuzz_foo(uint256 x)`) runs your code with 256 randomly-chosen inputs (or however many you configure) and asserts the property holds for each one. **Both prove only that the property holds for the inputs that were tried.** Input 257 might still break.

A halmos check (`function check_foo(uint256 x)`) is different: halmos symbolically executes the function with `x` as a *symbolic variable* representing every possible `uint256` simultaneously. If the assertion holds, it has been **proven for all 2^256 possible inputs**. If it doesn't, halmos returns a concrete counterexample — a specific input that breaks the property.

For floor/clamp/identity/direction invariants in math libraries, this is qualitatively stronger than fuzzing.

## Why we use halmos specifically

We initially tried Solidity's built-in **SMTChecker** on these libraries. It hung for 30+ minutes at 100% CPU with zero output because:

- `Math.mulDiv` from OpenZeppelin uses inline assembly for the 512-bit multiply — SMTChecker cannot reason about assembly and havocs the return.
- `expWad` uses `assembly { sdiv(p, q) }` — same problem.
- SMTChecker's scope is per-contract; putting `SwapFormulas` in scope forces encoding all 15+ interdependent functions, causing z3 path explosion.

**Halmos operates on EVM bytecode rather than Solidity AST.** Inline assembly is just more opcodes to simulate, not a blind spot. Scope is per-`check_` function, not per-contract. We proved a `MIN_INDEX` floor through `expWad`'s rational approximation in 7.4 seconds — a function SMTChecker couldn't analyze at all. (Full triage in `tasks/smtchecker-notes.md` if you want the detail.)

## How to run

From `packages/hardhat/`:

```
pnpm halmos
```

Prerequisites: halmos and bitwuzla on PATH. One-time install:

```
brew install pipx bitwuzla && pipx install halmos
```

The script runs **two invocations split by solver**, and the split lives in the
harness contract names: everything on halmos's built-in z3, except
`BucketBoundsBitwuzlaHalmos` — the composeBounds containment theorem — which
runs on bitwuzla (`--solver-command bitwuzla --solver-timeout-assertion 600000`;
its hardest queries are ~50s standalone, but halmos's parallel solver processes
contend for CPU and the mass-cap lower arm's hardest queries tipped over a 300s
ceiling on slow CI runners). The solvers' strengths are complementary, not ordered: z3
decides the mulDiv-carrying queries that stall bitwuzla (e.g. the liqExt lemma:
z3 8.6s, bitwuzla unknown), while the containment queries are wide-but-linear
256-bit bitvector problems that z3 cannot decide within any practical ceiling
(600s+ timeouts on goals bitwuzla closes in seconds).

Expected runtime: **a few minutes warm cache** (the bitwuzla leg shells out one
solver process per query; the z3 leg is ~21s), ~7 minutes extra cold (mostly
Foundry compiling the 170-file project, not halmos itself).

## What is currently proven

**54 properties total** (31 SwapFormulas + 13 RateIndexLib + 10 BucketBounds), all green. Run `pnpm halmos` for the up-to-date list with paths and timings; the summary below describes the *category* of guarantee.

### `BucketBoundsHalmos.t.sol` — 10 properties on the cap-after-netting algebra

Proves `BucketBoundsLib.composeBounds` — the pure, divisor-free clamp-composition the bucket
NAV bracket rests on — for EVERY input in scope, under two premises carried by fuzz
(P1 corner soundness → `BucketCornerPremise`; P2′ coupled-overshoot soundness →
`BucketCapCouplingPremise`):

- **`check_composeBounds_containsClampedSum_fair`** — the theorem: Σ clamp(vᵢ, −backingᵢ, colᵢ)
  ∈ [lower, upper] at the fair mark, for two genuinely heterogeneous symbolic members.
- **`check_composeBounds_gainOvershootOnlyLowersLower`** — the coupled-overshoot lemma: raising
  `gainOvershoot` never moves `upper` and only lowers `lower`, so containment proven at the
  premise-minimal overshoot extends to every larger (more conservative) value as a corollary —
  the axis the fee-coupling change rides on.
- **`check_composeBounds_liqExtOnlyLowersLower`** — the liqExt lemma at max incentive: turning on
  the accrued mark never moves `upper` and only lowers `lower`; with the fair proof this yields
  accrued-mark containment for every incentive as a corollary (see the NOTE in-file).
- **`check_composeBounds_wellFormed`** — `lower ≤ upper` unconditionally (no free round-trip).
- **`check_composeBounds_lowerWithinPoolBacking`** — the burn side never claims more than the
  posted pool backing.
- **`check_massCapLowerArm_containsClampedSum_fair` / `check_massCapUpperArm_containsClampedSum_fair`**
  — the Chebyshev mass-cap combine's two non-base arms, decomposed per arm (a monolithic proof
  over `composeMassCapBounds` multiplies the three inlined `composeBounds` path sets and stalls
  both backends): the tightened-range lower arm under premise P1″ (`loT ≤ Σvᵢ ≤ hiT`, carried by
  `BucketMassCapPremise`), and the mixed upper arm (FULL loss floor with the tightened `hiT`) —
  the arm a naive combine gets wrong. Max-of-lowers / min-of-uppers then yields combine
  containment as a corollary (see the in-file NOTE).
- **`check_composeMassCapBounds_wellFormed`** — the combine's own invert guard: `lower ≤ upper`
  unconditionally.
- **`check_clampEnvelope_containsClampedSum_fair` / `check_clampEnvelope_liqExtOnlyLowersLower`**
  — the per-member clamp envelope every bracketed mark is intersected with: it contains the
  clamped sum at the fair mark, and its accrued liquidation slice only lowers `lower`.

### `SwapFormulasHalmos.t.sol` — 31 properties on the math library

- **Floor invariants** (4): `effectiveRate` is always ≥ `MIN_RATE`; `calculateNewRateIndex`, `indexFromCumulativeRateTime`, and `indexFromCumulativeRateTimeCompound` outputs are always ≥ `MIN_INDEX`. The compound variant goes through `expWad`'s inline assembly.
- **Identity properties** (5): `abs(x)` is correct on the positive, negative, and zero branches; `safeCast` is the identity within its non-reverting range; `effectiveRate` returns `abs(rate)` exactly when input is already above the floor.
- **Direction / sign tracking** (2): `calculateNetObligation` correctly identifies `buyerOwes` (true iff net > 0) and `netObligation == |net|`; `calculateSwapPayment` sign tracks `rateWad` sign when fees are zero.
- **Combinator correctness** (2): `calculateSwapInterestRate` is exactly `baseRate + int256(poolFee)` (additivity), and is the identity on `baseRate` when `poolFee == 0`.
- **Zero-input degeneracy** (8): each of `calculateAvailableLiquidity`, `calculateBuyerCollateral`, `calculateLPCollateral`, `calculateMaxLeverage`, `calculateSwapPayment` returns 0 when its primary input (collateral / notional / leverage / time) is 0; `calculateSwapPayment` returns just the fee component when `rateWad == 0`.
- **Cumulative remaining-leg corrections** (6): `cumulativeRemainingCrossTerm` / `cumulativeRemainingCorrection` vanish off-convention and without index growth, sign-track the remaining base, and collapse to the cross term (BUY_FIXED) / drop convexity on non-positive rates (BUY_FLOATING).
- **Utilization EMA** (4): `projectUtilAvg` cold-start, full-window, zero-elapsed, and moves-toward-spot direction.

### `RateIndexLibHalmos.t.sol` — 13 properties on the storage-bearing library

- **Storage getters** (4): `getIndex`, `getLastUpdate`, `getConvention`, `getCumulativeRateTime` round-trip whatever was written.
- **`initialize` control flow** (2): same-convention call on already-initialized state is a no-op; different-convention call reverts (the `E607` guard).
- **`getIndexAt` edge cases** (5): empty snapshots → returns 0; single snapshot → returns that value for any target time (covers all three branches: before, exact match, len==1 extrapolation); exact-match on a snapshot timestamp returns that snapshot's value (binary-search exact path); target before the first snapshot returns the first snapshot's value; interpolation direction from the first snapshot.
- **`hasSnapshotAtOrAfter`** (2): matches snapshot existence; dedup-pending reads use the surviving entries.

## Did this find any bugs?

**No.** All properties passed first try (the original 31, and the later additions on their first
green run after their premises were pinned).

That isn't surprising for the *category* of properties we wrote: floors, clamps, identities, and zero-input degeneracy are defensive code that experienced developers tend to get right. The properties that *would* have surprised us — economic invariants spanning multiple function calls, monotonicity through `Math.mulDiv`, or the binary-search post-conditions in `getIndexAt`'s loop body — are either deferred (see "deferred" notes inline in `SwapFormulasHalmos.t.sol`) or out of reach without additional tooling.

We did **smoke-test the pipeline** during development: deliberately broke `assert(r >= MIN_RATE)` to `assert(r >= MIN_RATE * 1000)`, ran halmos, confirmed it produced four concrete counterexamples (`rate = 0` and three negative values). That confirms the harness is wired correctly — halmos *will* find counterexamples when they exist, not silently pass.

## What this protects against (the actual value)

This is a regression net. The properties here cover all the "obvious" structural invariants in our math libraries. If a future PR:

- changes `effectiveRate` from `max(abs(rate), MIN_RATE)` to just `abs(rate)` — caught with `rate = 0` counterexample
- swaps a ternary in `calculateNetObligation` so `buyerOwes = net < 0` — caught
- introduces a write that breaks the storage round-trip in `getIndex` — caught
- removes the convention-mismatch revert in `initialize` — caught
- removes a `MIN_INDEX` floor clamp anywhere — caught with a counterexample showing the value can drop below 1e6

…halmos will fail at PR time with a concrete counterexample, not a vague "something feels wrong."

What this does **not** protect against:

- **Code paths involving oracle calls.** `RateIndexLib.update()` and the fresh-state branch of `RateIndexLib.initialize()` invoke `IRateOracle` / `ICumulativeRateOracle`. Halmos models external calls as opaque, so those paths revert under symbolic execution unless we install `halmos-cheatcodes` and use symbolic mocking. We confirmed our harness storage works correctly via diagnostic checks, so reaching these paths is a tooling-setup gap, not a structural one.
- **Properties requiring symbolic-divisor reasoning.** Three properties were attempted but timed out; they're left in-source as comments so a future agent doesn't redo the work. See:
  - `// Deferred: deriveRateFromIndex(entry, entry, t) == 0` — needs `mulDiv(x, WAD, x) == WAD` for symbolic x.
  - `// Deferred: calculateBuyerCollateral(...) >= calculateLPCollateral(...)` — comparative mulDiv across two functions hits 226-path explosion.
  - `// Deferred: calculateNewRateIndex(current, 0, _) == max(current, MIN_INDEX)` — same symbolic-mulDiv-identity pattern.
  - `// Deferred: 2-trace monotonicity of calculateSwapPayment in timeElapsed` (the integer layer of the `_entryTimeCorners` entry-time monotonicity lemma) — comparative mulDiv is solver-hard even with a constant divisor (120–355s timeouts at 22–168 paths); the lemma's integer layer is guarded by the `BucketCornerPremise` fuzz, its real-arithmetic layer by `scripts/verify_entry_time_monotonicity.py`.
- **Economic correctness** that spans multiple calls or storage states (e.g., "payer loss = receiver gain after fees over a full swap lifecycle"). Those belong in invariant tests with the full SwapCore deployed.
- **Inline-assembly bugs in the lib code itself.** Halmos sees the bytecode and reasons about it, but `expWad`'s rational approximation correctness (vs. an exact reference) isn't something we've written a property for here.

## Naming convention and how it integrates with `forge test`

- Functions prefixed `check_` are picked up by halmos. `forge test` ignores them.
- Functions prefixed `test_` are picked up by `forge test`. Halmos ignores them.
- Contract names ending in `Halmos` are matched by the `pnpm halmos` script (`halmos --match-contract Halmos` in `package.json`).

This means halmos and forge tests live in the same `test-foundry/` tree without interfering. A new property is one new `check_*` function in the appropriate `*Halmos.t.sol` file.

## Adding a new property

1. Pick the invariant. Describe it as `f(x...) == g(x...)` or `f(x...) >= K` for some property `f`.
2. Add a `check_<name>(<symbolic inputs>)` function to `SwapFormulasHalmos.t.sol` or `RateIndexLibHalmos.t.sol` (or create a new harness if a new lib).
3. Use `vm.assume(...)` to scope inputs to realistic ranges (e.g. exclude `type(int256).min` when `abs()` is in play, bound oracle-sourced values to ±1e20).
4. Call the *real* production function (not a copy-paste). Internal library functions inline at compile time, so halmos runs against actual bytecode.
5. `pnpm halmos`. Three outcomes:
   - **PASS** — property holds for all inputs in scope. Commit.
   - **FAIL with counterexample** — either a real bug, or your property is wrong / scoped too broadly. Investigate.
   - **TIMEOUT** — halmos couldn't decide. Try tightening `vm.assume` first; if still timing out, the property likely needs `mulDiv` symbolic reasoning halmos can't do. Document inline as a deferred property and move on.
