# Production oracle model — footguns & unsatisfiable primitives

A hypothesis about oracle manipulation is only a finding if it is reachable against a
**production** oracle. The Foundry harness deploys `MockOracle` / `MockCumulativeOnlyOracle`
(under `contracts/mocks/`) with arbitrary setters — those are TEST DOUBLES. A PoC whose
exploit hinges on a mock-only capability proves a property of the mock, **not** a
production vulnerability. Classify such results as FALSE POSITIVES / documented
preconditions ("document, don't patch"), not findings.

## MOCK-ONLY primitives that do NOT exist in production — never treat these as an exploit
- `MockOracle.setValue(...)`, `MockOracle.setReferenceRate(...)`, `MockOracle.setCompoundedQuote(...)`
- `MockCumulativeOnlyOracle.setCumulativeIndex(...)`, `setProjectionRate(...)`
These are unrestricted arbitrary writes. In particular, an index that can move **up and
then back down** within a window is a MOCK ARTIFACT. No deployed oracle can do this.

## Production oracle types and their hard invariants
All deployed `getCumulativeIndex()` implementers derive from a monotonic accumulator in a
lending protocol's internal accounting. **None can decrease or be flash-moved up-then-down.**

| Oracle | Source | Manipulable / non-monotonic? |
|---|---|---|
| `CumulativeIndexSupply/BorrowAave` | Aave `getReserveNormalizedIncome` / `...VariableDebt` | No — monotonic V3 index; a state update accrues to now (Δ→0), never decreases |
| `CumulativeIndexSupply/BorrowCompound` | Comet `baseSupplyIndex` / `baseBorrowIndex` | No — monotonic; the live-rate projection only runs when `elapsed>0`, and any interaction sets `lastAccrualTime=now`, so a manipulated-utilization read is unreachable (can't be both manipulated and observed) |
| `CumulativeIndexSupply/BorrowMorpho` | Morpho `totalSupplyAssets`/`Shares` (INTERNAL accounting, not `balanceOf`) | No — internal accounting ⇒ no ERC-4626 donation/inflation vector; only sub-wei rounding drift (~1e-9/yr) |
| `UpgradableCumulativeRateOracle` | pass-through to one of the above — NOT deployed anywhere, and policy-forbidden in the `referenceRateOracle` slot (audit finding); deploy tooling removed | No — can only forward the downstream value; a malicious value needs a compromised owner + 3-day timelock |
| `IndexBaseRateV1` / `RawIndexBaseRateV1` | TWAR over a cumulative source | Bounded; high-water rollback guard ⇒ a material source decrease reads `isValid=false` |
| `RiskRateOracle` / `FixedRatePricingOracle` | EIP-712 signed posts | Requires ≥`requiredSignatures` compromised signers; timelocked; per-post bound + cadence |

There is **no** production cumulative oracle backed by a manipulable spot source — no
`convertToAssets`/ERC-4626 share price, no AMM `slot0`/`getReserves`, no `latestAnswer`.

## Protocol-level guards that mask mock-only profiles
- `RateIndexLib.update` **CLAMPS** any reading below the recorded floor back up
  (`if (ci < floor) { ci = floor; }`). For a `Cumulative` market a "revert down" leg is
  therefore **unobservable** to settlement — masked to the floor. The transient
  up-then-down profile a mock PoC relies on is doubly unreachable: the source can't
  produce it, and the library would mask it if it did.
- Oracle indices are **global per-oracle** by design (`RateIndexLib`, gas-saving); a
  "cross-market" variant that reuses the same storage key changes only cost, not
  reachability — it still needs the same (unsatisfiable) manipulable-oracle primitive.

## Documented usage precondition (the actual security boundary)
The `Cumulative` `RateConvention` is for **monotone sources only** (Types.sol note; the
clamp's "when NOT to use this convention" pointer). Reference rates are consumed DIRECTLY
from first-party monotone cumulative adapters — an upgradable wrapper must NOT front them
(audit finding: a downstream repoint would splice unrelated absolute index levels under
one `RateIndexLib` history key; wrapper-fronting remains the norm only for the
baseSwapRate / premium slots). "If an operator deployed a Cumulative market against a
non-monotonic/manipulable oracle, X would be reachable" is a re-derivation of this KNOWN
precondition, upheld by the deployed set — not a new vulnerability.

## Rules for hypotheses & PoCs
1. **Test oracle hypotheses against PRODUCTION oracle types**, not `MockOracle`. Extend
   `OracleBaseTest` (real `IndexBaseRateV1`/`RawIndexBaseRateV1` + `RiskRateOracle`), not
   `BaseTest` (mocks), for any oracle/rate finding.
2. If an exploit **depends on a mock-only primitive** (arbitrary `setValue`/`setCumulativeIndex`,
   a non-monotonic or up-then-down index, an ERC-4626 donation on an internal-accounting
   source): it is a FALSE POSITIVE. Do not report it as a finding.
3. Before reporting an oracle finding, **state the assumption it needs about the oracle**
   and check it against the table above. If the assumption is one no deployed oracle
   satisfies, downgrade to "documented precondition — document, don't patch."
4. **Record footguns/assumptions** explicitly in the finding so a human can verify the
   boundary (e.g. "requires a reference oracle whose index can decrease — none deployed").
