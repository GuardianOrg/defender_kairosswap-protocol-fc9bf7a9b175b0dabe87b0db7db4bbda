/**
 * PoC scaffolding for the validation sandbox.
 *
 * A synthesized PoC is a Foundry test dropped into
 * `packages/hardhat/test-foundry/viper/generated/` (a gitignored dir, kept separate
 * from the shared hardhat suite) so it can import the real contracts and the fixtures.
 * Two modes:
 *
 *  - HARNESS mode (historical / seeded benchmark cases): extend `BaseTest`, which
 *    deploys Admin + SwapCore + mock oracles + a USDC-like 6-decimal token and a
 *    default BUY_FIXED/BUY_FLOATING market pair. This is how the existing suite
 *    reproduces audit findings — the tests are mock-based, not mainnet forks.
 *  - FORK mode (live-state review): `vm.createSelectFork(rpc, block)` against
 *    deployed addresses. Used for scheduled review of production state.
 *
 * The model authors the body; this module supplies the guardrails and the
 * KairosSwap-specific footguns it must respect (from test-foundry/README).
 */

/** Machine-readable markers the PoC emits so the runner can parse the outcome. */
export const OUTCOME_MARKERS = {
  tokenDelta: "VIPER_TOKEN_DELTA",
  capital: "VIPER_CAPITAL",
  flashNotional: "VIPER_FLASH_NOTIONAL",
  invariantBroken: "VIPER_INVARIANT_BROKEN",
} as const;

/**
 * Guidance appended to the synthesis prompt. These are real gotchas from the
 * KairosSwap Foundry suite — a PoC that ignores them will not compile or will
 * silently misbehave.
 */
export const POC_FOOTGUNS = `KairosSwap Foundry footguns you MUST respect:
- IMPORT PATHS: your test file is written to test-foundry/viper/generated/, so use
  these RELATIVE paths exactly: protocol contracts \`../../../contracts/...\`;
  \`import { BaseTest } from "../../base/BaseTest.sol";\`;
  \`import { ViperBase } from "../ViperBase.sol";\`;
  \`import { OracleBaseTest } from "../OracleBaseTest.sol";\`. forge-std/openzeppelin
  imports use their remappings unchanged.
- via-IR caches block.timestamp across vm.warp — use ABSOLUTE time anchors, not deltas.
- The 22-field Market and 14-field SwapPosition positional getters overflow the
  stack; read them via staticcall + abi.decode, not the auto-getter tuple.
- E413 reverts on supply+withdraw in the same block — advance blocks with vm.roll.
- Default BaseTest markets use the Cumulative convention, so a negative-rate
  BUY_FIXED reverts E512; create a SpotCompound pair if you need negative rates.
- PREFER extending ViperBase (below): it MEASURES your outcome from real balances,
  so the result is sandbox-verified rather than self-reported.
- ORACLE findings MUST validate against REAL oracles, not mocks. The default
  BaseTest wires MockOracle stubs — poking MockOracle.setValue() proves NOTHING
  about the real oracle. For any oracle/rate-manipulation PoC, extend
  \`OracleBaseTest\` (import { OracleBaseTest } from "../OracleBaseTest.sol") instead: it deploys the
  REAL IndexBaseRateV1 / RawIndexBaseRateV1 base oracles and a REAL RiskRateOracle
  (behind UpgradableSidedPremiumOracle wrappers), and exposes helpers to move them
  the way an attacker would:
    _moveBaseRate(int256 newRealizedRateWad)   // moves the real base-rate oracles
    _pokeBaseOracles()                         // re-anchor after a long vm.warp
    _moveReferenceIndex(uint256 newRayIndex)   // settlement (cumulative) index
    _moveRiskPremium(int256 upWad, int256 loWad) // re-post a signed premium curve
  Only the upstream cumulative index source is a mock (real Aave/Compound/Morpho
  adapters are mainnet-fork-only); the production rate-oracle read path — TWAR
  window, EIP-712 signing, bound/rollback guards, poke cadence — is fully real.
- A PoC that depends on a MOCK-ONLY primitive is a FALSE POSITIVE, not a finding.
  MockOracle.setValue / MockCumulativeOnlyOracle.setCumulativeIndex are arbitrary
  test writes with NO production analogue. Production cumulative indices are
  MONOTONIC accumulators — they cannot decrease or move up-then-back-down, and
  RateIndexLib.update clamps below-floor reads. If your exploit needs a
  non-monotonic / spike-then-revert index, or an ERC-4626-style donation on an
  internal-accounting source, it does NOT reproduce in production — do not report
  it. State the oracle assumption your PoC needs and verify it holds for a deployed
  oracle type first.`;

/** Instructions telling the model how to report its outcome for honest pricing. */
export function outcomeReportingSpec(): string {
  return [
    "OUTCOME REPORTING — two ways, PREFER the first:",
    "",
    "1) PREFERRED — extend ViperBase, which measures your TOKEN outcome from real",
    "   balances (the runner trusts this over anything you print, and a profit must",
    "   be matched by a protocol drain — value from vm.deal/mint is rejected). ViperBase",
    "   measures token/protocol deltas ONLY; it cannot see your capital, flash size, or",
    "   whether you broke an invariant, so you MUST still report those three yourself:",
    '     import { ViperBase } from "../ViperBase.sol";',
    "     contract MyPoC is ViperBase {",
    "       function test_exploit() public {",
    "         _viperStart(attacker);   // snapshot the attacker's balances",
    "         // ... perform the attack against swapCore ...",
    "         _viperEnd();             // sandbox emits the measured VIPERBASE_* outcome",
    "         // STILL REQUIRED — ViperBase does not measure these, and omitting them",
    "         // defaults capital/flash to 0 (free profit) and invariant to false:",
    `         console2.log("${OUTCOME_MARKERS.capital}", uint256(peakCapitalDeployed));`,
    `         console2.log("${OUTCOME_MARKERS.flashNotional}", uint256(flashLoanNotional));`,
    `         console2.log("${OUTCOME_MARKERS.invariantBroken}", brokeInvariant); // bool; set true for an invariant-only exploit`,
    "       }",
    "     }",
    "",
    "2) FALLBACK — if you truly cannot use ViperBase, self-report ALL of it (weaker;",
    "   still economically priced, but must also call a protocol entrypoint to count):",
    `     console2.log("${OUTCOME_MARKERS.tokenDelta}", int256(netTokenDelta));`,
    `     console2.log("${OUTCOME_MARKERS.capital}", uint256(peakCapitalDeployed));`,
    `     console2.log("${OUTCOME_MARKERS.flashNotional}", uint256(flashLoanNotional));`,
    `     console2.log("${OUTCOME_MARKERS.invariantBroken}", brokeInvariant); // bool`,
    "   netTokenDelta is (attacker balance after) − (attacker balance before).",
  ].join("\n");
}

/** A syntactically-valid empty harness PoC, used as the refinement seed. */
export function seedHarnessPoc(contractName: string): string {
  return [
    "// SPDX-License-Identifier: UNLICENSED",
    "pragma solidity 0.8.34;",
    "",
    'import { BaseTest } from "../../base/BaseTest.sol";',
    'import { console2 } from "forge-std/console2.sol";',
    "",
    `contract ${contractName} is BaseTest {`,
    "    function test_exploit() public {",
    "        // Synthesized attack sequence goes here.",
    `        console2.log("${OUTCOME_MARKERS.tokenDelta}", int256(0));`,
    `        console2.log("${OUTCOME_MARKERS.capital}", uint256(0));`,
    `        console2.log("${OUTCOME_MARKERS.flashNotional}", uint256(0));`,
    `        console2.log("${OUTCOME_MARKERS.invariantBroken}", false);`,
    "    }",
    "}",
  ].join("\n");
}

/** Sanitize a proposed contract name to a valid Solidity identifier. */
export function safeContractName(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_]/g, "");
  const withAlpha = /^[A-Za-z_]/.test(cleaned) ? cleaned : `Viper_${cleaned}`;
  return withAlpha.slice(0, 60) || "ViperGeneratedPoC";
}
