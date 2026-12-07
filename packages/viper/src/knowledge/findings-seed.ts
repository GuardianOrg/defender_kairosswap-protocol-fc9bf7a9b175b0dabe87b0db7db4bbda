/**
 * Finding history seed (§3C, §6a).
 *
 * The prior Octane audit's findings and their resolutions, encoded as the
 * starting finding history. These serve two roles:
 *   1. Few-shot retrieval context — the agent cites analogous prior findings
 *      when forming hypotheses (query_findings).
 *   2. The HISTORICAL half of the internal benchmark (§6a) — cases the agent
 *      should be able to independently reproduce with a runnable PoC.
 *
 * Source of record: packages/nextjs/public/audit/kairosswap_octane_audit_report_fixlog.pdf
 * and the fix trail in packages/hardhat/contracts/CLAUDE.md + test-foundry/ (each
 * finding has a regression test named after its id). Profit deltas are marked
 * null where the finding is invariant/impact-based rather than value-extraction.
 */

import type { Finding } from "../types";

const SWAPCORE_TARGET = "SwapCore@kairos";

function resolved(f: Omit<Finding, "status" | "modelsFoundBy" | "honestPriced" | "poc" | "profitDelta">): Finding {
  return {
    ...f,
    status: "resolved",
    modelsFoundBy: ["octane-audit"],
    honestPriced: false,
    poc: "",
    profitDelta: null,
  };
}

export const SEED_FINDINGS: Finding[] = [
  resolved({
    id: "OCT-H-01",
    target: "KairosBuyerAdapter@kairos",
    block: "latest",
    class: "share-price-inflation",
    severity: "high",
    title: "Adapter NAV redemption arbitrage on stale running mark",
    description:
      "KairosBuyerAdapter.realAssets() reports a running mark-to-market, not a realizable redemption quote. A depositor could redeem a stale-high mark for more than a hold-to-maturity position can realize, draining other adapter shareholders. Fixed by making non-early-exit positions hold-to-maturity and adding NAV invariants across adapter/LP-adapter/view layers.",
    brokenInvariant: "INV-ADAPTER-NAV-HOLD-TO-MATURITY",
    firstFound: "2026-01-01T00:00:00.000Z",
    fixCommit: "octane-fixlog-H01",
    suggestedFix:
      "Treat realAssets() as an internal mark; gate redemption on realizable settlement value. Regression: H01AdapterNavInvariant / H01LpAdapterNavInvariant / H01ViewLayerInvariant.",
  }),
  resolved({
    id: "OCT-H-02",
    target: SWAPCORE_TARGET,
    block: "latest",
    class: "settlement-griefing",
    severity: "high",
    title: "Dead oracle bricks settlement and holds the LP freeze open forever",
    description:
      "A permanently dead/invalid reference oracle could make settlement revert (E450) indefinitely, keeping the E415 LP-withdrawal freeze open forever. Fixed: after expiry+settlementGracePeriodSec, settlement retries the update with a guaranteed gas budget (E451 if unfunded) and, only on genuine failure, falls back to deterministic extrapolation of the frozen index and terminates the market.",
    brokenInvariant: "INV-SETTLE-SOLVENCY",
    firstFound: "2026-01-01T00:00:00.000Z",
    fixCommit: "octane-fixlog-H2",
    suggestedFix:
      "Guaranteed-gas retry before any fallback; deterministic extrapolation + market termination on a dead oracle. Regression: SettleOracleStale / ExtrapolationTest.",
  }),
  resolved({
    id: "OCT-M-07",
    target: SWAPCORE_TARGET,
    block: "latest",
    class: "vest-cap-bypass",
    severity: "medium",
    title: "Stale-high vest anchor inherited by fresh capital",
    description:
      "A mid-vest top-up could let fresh capital inherit a stale-high profit-vest anchor and then withdraw a below-anchor recovery uncapped, extracting vested LP profit via a NAV sandwich. Fixed: a below-anchor top-up blends the anchor DOWN to the share-weighted average; an at/above top-up holds it steady; it resets on window expiry / full exit.",
    brokenInvariant: "INV-VEST-CAP",
    firstFound: "2026-01-01T00:00:00.000Z",
    fixCommit: "octane-fixlog-M07",
    suggestedFix:
      "One-directional anchor: blend down on below-anchor top-ups, never ratchet up mid-window. Regression: LpProfitVest*.",
  }),
  resolved({
    id: "OCT-L-04",
    target: "BaseUpgradableOracleWrapper@kairos",
    block: "latest",
    class: "oracle-manipulation",
    severity: "low",
    title: "Oracle-wrapper decimals metadata recovery",
    description:
      "Upgradable oracle wrapper could lose/mismatch decimals metadata on recovery, mis-scaling downstream reads. Fixed with an explicit metadata recovery path.",
    firstFound: "2026-01-01T00:00:00.000Z",
    fixCommit: "octane-fixlog-L04",
    suggestedFix: "Recover and validate decimals metadata. Regression: UpgradableOracleWrapperMetadataRecoveryL04.",
  }),
  resolved({
    id: "OCT-L-05",
    target: "RiskRateOracle@kairos",
    block: "latest",
    class: "oracle-manipulation",
    severity: "low",
    title: "Risk-rate oracle update cadence",
    description:
      "Risk-rate oracle cadence allowed reads that were too stale/fresh relative to intended update spacing. Fixed with a cadence guard. Regression: RiskRateOracleCadenceL05.",
    firstFound: "2026-01-01T00:00:00.000Z",
    fixCommit: "octane-fixlog-L05",
    suggestedFix: "Enforce minimum update spacing on risk-rate reads.",
  }),
  resolved({
    id: "OCT-L-18",
    target: "BaseUpgradableOracleWrapper@kairos",
    block: "latest",
    class: "settlement-griefing",
    severity: "low",
    title: "Poke gas starvation",
    description:
      "A pokeable oracle update could be gas-starved to fail silently, stalling the rate index. Fixed by bounding/guaranteeing poke gas (related to the H-2 guaranteed-gas retry).",
    firstFound: "2026-01-01T00:00:00.000Z",
    fixCommit: "octane-fixlog-L18",
    suggestedFix: "Guarantee poke gas; fail loud, not silent.",
  }),
  resolved({
    id: "OCT-L-21",
    target: "CumulativeIndex@kairos",
    block: "latest",
    class: "oracle-manipulation",
    severity: "low",
    title: "Missing ERC-165 gate on cumulative-index oracle",
    description:
      "Cumulative-index adapter lacked an ERC-165 interface gate, risking a wrong-interface oracle being wired in. Fixed with an ERC-165 check. Regression: CumulativeIndexErc165L21.",
    firstFound: "2026-01-01T00:00:00.000Z",
    fixCommit: "octane-fixlog-L21",
    suggestedFix: "Gate oracle wiring on supportsInterface.",
  }),
];
