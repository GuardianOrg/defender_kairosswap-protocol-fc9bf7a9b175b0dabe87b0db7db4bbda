/**
 * Validation sandbox — GROUND TRUTH (§3E).
 *
 * A candidate finding does not exist until a PoC compiles, runs on a fork/harness,
 * and its profit-or-invariant assertion passes AND survives honest, bounded-capital
 * pricing. This module is the arbiter the whole system defers to. It reuses the
 * KairosSwap Foundry project as the execution substrate (build plan §1: the prior
 * scaffold's harness is reused as the validation sandbox, not shipped as the tool).
 *
 * When `forge` is unavailable (e.g. CI without the toolchain, or a laptop), the
 * sandbox degrades to an EXPLICITLY LABELLED simulation: `PocResult.simulated`
 * is true and the result is never treated as ground truth by callers. The
 * default simulation refuses to fabricate a pass.
 */

import path from "node:path";
import type { PocResult } from "../types";
import { isForgeAvailable, runForgeTest, type ForgeRunResult } from "./forge";
import { DEFAULT_PRICING, priceOutcome, type PricingParams, type PricedOutcome, type RawPocOutcome } from "./pricing";
import { safeContractName } from "./poc-template";
import { Semaphore } from "../util/semaphore";

/** Optional injected simulator for offline demos/tests (must self-label as simulated). */
export type Simulator = (source: string, contractName: string) => ForgeRunResult | undefined;

// State-changing protocol entrypoints a genuine exploit PoC must call. The
// VIPER_* markers are self-reported, so a PoC that claims value extraction /
// an invariant break while never touching the protocol (e.g. `assertTrue(true)`
// plus a fabricated VIPER_TOKEN_DELTA) is rejected rather than validated. Not a
// full defense — that's the sandbox-owned measurement base on the roadmap — but
// it kills the trivial fabrication.
const PROTOCOL_ENTRYPOINTS = [
  "buySwap",
  "supplyCollateral",
  "withdrawCollateral",
  "makePayment",
  "exitSwapEarly",
  "liquidateSwap",
  "updateMarketRateIndex",
  "createMarket",
  "transferSwapPosition",
  "claimEscrow",
  "allocate",
  "deallocate",
];

function interactsWithProtocol(source: string): boolean {
  return PROTOCOL_ENTRYPOINTS.some(fn => new RegExp(`\\.\\s*${fn}\\s*\\(`).test(source));
}

/** Strip Solidity comments and string literals so source checks can't be satisfied
 *  by text hidden in a comment or a string. */
function stripCommentsAndStrings(s: string): string {
  return s
    .replace(/\/\/[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/"(?:[^"\\]|\\.)*"/g, '""')
    .replace(/'(?:[^'\\]|\\.)*'/g, "''");
}

/** True when the PoC genuinely routes its outcome through ViperBase — its CODE (not
 *  comments/strings) must both extend `ViperBase` and call `_viperEnd(`. A PoC that
 *  merely prints VIPERBASE_* markers without using the base does NOT satisfy this,
 *  so its "measured" claim is not trusted. This is a HEURISTIC, not a guarantee —
 *  regex over source can't prove real inheritance/execution; it's why
 *  interactsWithProtocol is required as a floor and the complete fix is sandbox-
 *  computed measurement (see ROADMAP), with all findings alert-first regardless. */
function usesViperBase(source: string): boolean {
  const code = stripCommentsAndStrings(source);
  return /\bis\b[^{]*\bViperBase\b/.test(code) && /_viperEnd\s*\(/.test(code);
}

/** Parse a decimal marker to bigint; 0n on anything malformed (never throws). */
function safeBig(s: string): bigint {
  try {
    return BigInt(s);
  } catch {
    return 0n;
  }
}

export interface OutcomeAssessment {
  raw: RawPocOutcome;
  priced: PricedOutcome;
  /** True when the outcome was measured by ViperBase (trusted), not self-reported. */
  measured: boolean;
  passed: boolean;
  fabricated: boolean;
  conservationViolated: boolean;
  /** Human-readable reason, appended to run diagnostics. */
  reason: string;
}

/**
 * TRUST BOUNDARY (§P1.1) — decide whether a run is a real, credible finding.
 * Pure + testable. Two marker sources: self-reported `VIPER_*` (forgeable by the
 * model-authored PoC) and sandbox-measured `VIPERBASE_*` (from real balances,
 * trusted). A measured PoC must additionally satisfy value conservation — a
 * positive attacker gain matched by a protocol DRAIN — else the "profit" came from
 * a cheat (vm.deal). An unmeasured PoC falls back to the weaker guard: it must call
 * a protocol entrypoint. Findings remain alert-first / human-triaged regardless.
 */
export function assessOutcome(
  markers: ForgeRunResult["markers"],
  source: string,
  pricing: PricingParams,
): OutcomeAssessment {
  // `VIPERBASE_MEASURED` is just text a PoC could print via console2.log, so trust
  // the measured path ONLY when the PoC actually extends ViperBase and calls it —
  // otherwise a PoC could print the markers to forge a measured outcome and skip
  // the interaction guard. Invariant claims are NEVER trusted on the measured path:
  // ViperBase measures economics, not predicates (invariants go via check_invariant).
  const measured = markers.sandboxMeasured === true && usesViperBase(source);
  const raw: RawPocOutcome = {
    tokenDelta: (measured ? markers.measuredTokenDelta : markers.tokenDelta) ?? "0",
    capitalDeployed: markers.capital ?? "0",
    flashLoanNotional: markers.flashNotional ?? "0",
    // ViperBase measures ECONOMICS, not invariant predicates — so the invariant
    // flag is the self-reported VIPER_INVARIANT_BROKEN in BOTH modes (never forced
    // false). Forcing it false on the measured path would silently reject
    // invariant-only exploits written via the preferred ViperBase path and make
    // check_invariant report broken invariants as held. Floored by interaction +
    // human triage like any self-reported claim.
    invariantBroken: markers.invariantBroken ?? false,
  };
  const priced = priceOutcome(raw, pricing);
  const interacted = interactsWithProtocol(source);
  const gain = safeBig(raw.tokenDelta);
  const protocolDelta = safeBig(markers.measuredProtocolDelta ?? "0");
  // Value conservation with MAGNITUDE: a real extraction drains the protocol by at
  // least what the attacker gained. Checking only `protocolDelta >= 0` let a PoC
  // drain 1 wei (protocolDelta = -1) while minting an arbitrarily large attacker
  // "profit" via a cheat and still pass. Require the measured protocol loss to cover
  // the measured attacker gain; the shortfall could only have come from vm.deal/mint.
  const protocolLoss = protocolDelta < 0n ? -protocolDelta : 0n;
  const conservationViolated = measured && gain > 0n && protocolLoss < gain;
  // interactsWithProtocol is a FLOOR for every pass — because both the measured
  // markers and `usesViperBase` are ultimately regex/console heuristics a PoC could
  // game, requiring a real protocol call means forged markers alone can never make
  // a no-op PoC "pass". `measured` only adds the value-conservation check on top.
  // (The complete fix — measurement the PoC cannot influence — is the sandbox-
  // computed-measurement roadmap keystone; until then this stays alert-first.)
  const credible = interacted && (!measured || !conservationViolated);
  const passed = priced.economicallyPlausible && credible;
  const fabricated = priced.economicallyPlausible && !credible;

  let reason: string;
  if (fabricated) {
    reason = conservationViolated
      ? `Rejected: ViperBase measured an attacker gain of ${gain.toString()} but the protocol lost only ${protocolLoss.toString()} (Δ=${protocolDelta.toString()}). A real exploit drains the protocol by at least the attacker's gain; the shortfall came from a cheat, not an exploit.`
      : "Rejected: the PoC reports an outcome but calls no protocol entrypoint and did not route through ViperBase. Self-reported markers alone are not a finding.";
  } else if (passed) {
    // NOTE: even on the measured path, capitalDeployed / flashLoanNotional are
    // self-reported (ViperBase measures balance deltas, not peak capital), so the
    // PROFITABILITY figure rests on numbers the PoC controls and can underreport.
    // The extraction itself is measured (conservation-checked above); the economic
    // worth is a lower bound on cost and must be confirmed by the triager. Measuring
    // capital/flash the PoC cannot influence is the sandbox-measurement keystone.
    reason = `${measured ? `Sandbox-measured extraction (ViperBase); capital=${raw.capitalDeployed}/flash=${raw.flashLoanNotional} self-reported. ` : "Self-reported (no ViperBase). "}Pricing: ${priced.breakdown}`;
  } else {
    reason = `Rejected by economic gate: ${priced.rejectReason}\n${priced.breakdown}`;
  }
  return { raw, priced, measured, passed, fabricated, conservationViolated, reason };
}

export interface SandboxConfig {
  hardhatDir: string;
  /** Defaults to <hardhatDir>/test-foundry. */
  testDir?: string;
  /** Per-PoC forge timeout. */
  timeoutMs?: number;
  pricing?: PricingParams;
  /** Used only when forge is unavailable; enables offline control-flow demos. */
  simulator?: Simulator;
}

export interface ForkHandle {
  block: number | "latest";
  chainId: number;
  /** True when this is a real fork/harness; false in simulation. */
  live: boolean;
}

export class ValidationSandbox {
  /** The Foundry/toolchain build lock. Foundry's shared build cache (cache/, out/) is
   *  not safe under concurrent invocation, so EVERY operation that compiles/runs the
   *  toolchain against hardhatDir — PoC forge runs here, plus Slither and fuzz
   *  campaigns via `runExclusive` — serializes through this one lock. The toolchain is
   *  fast relative to model calls, so this costs little while preventing corruption. */
  private readonly forgeMutex = new Semaphore(1);

  private constructor(
    private readonly cfg: Required<Omit<SandboxConfig, "simulator" | "pricing">> & {
      pricing: PricingParams;
      simulator?: Simulator;
    },
    private readonly forgePresent: boolean,
  ) {}

  static async create(config: SandboxConfig): Promise<ValidationSandbox> {
    const testDir = config.testDir ?? path.join(config.hardhatDir, "test-foundry");
    const present = await isForgeAvailable(config.hardhatDir);
    return new ValidationSandbox(
      {
        hardhatDir: config.hardhatDir,
        testDir,
        timeoutMs: config.timeoutMs ?? 240_000,
        pricing: config.pricing ?? DEFAULT_PRICING,
        simulator: config.simulator,
      },
      present,
    );
  }

  get forgeAvailable(): boolean {
    return this.forgePresent;
  }

  /** Run `fn` holding the Foundry/toolchain build lock — the SAME lock that serializes
   *  PoC forge runs. Any operation that invokes Foundry/Slither/fuzzers against the
   *  shared hardhatDir must go through this so concurrent model runs can't race on the
   *  build cache (Slither and fuzz campaigns run in engine recon, before model calls,
   *  so the gateway concurrency semaphore does not cover them). */
  runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    return this.forgeMutex.run(fn);
  }

  /** Tool: fork — an ephemeral execution context at the target block. */
  fork(block: number | "latest", chainId: number): ForkHandle {
    return { block, chainId, live: this.forgePresent };
  }

  /**
   * Tool: write_and_run_poc. Compiles + runs the PoC, then prices the outcome
   * honestly. `passed` means: it ran green AND cleared the economic gate (positive
   * net value after fees/haircut, or a broken invariant).
   */
  async writeAndRunPoc(
    source: string,
    contractNameRaw: string,
    testFn = "test_exploit",
    pricing: PricingParams = this.cfg.pricing,
  ): Promise<PocResult> {
    const contractName = safeContractName(contractNameRaw);

    let forge: ForgeRunResult;
    let simulated: boolean;
    if (this.forgePresent) {
      forge = await this.forgeMutex.run(() => runForgeTest({
        hardhatDir: this.cfg.hardhatDir,
        testDir: this.cfg.testDir,
        contractName,
        testFn,
        source,
        timeoutMs: this.cfg.timeoutMs,
      }));
      simulated = false;
    } else {
      simulated = true;
      forge =
        this.cfg.simulator?.(source, contractName) ??
        {
          available: false,
          compiled: false,
          ran: false,
          passed: false,
          markers: {},
          diagnostics:
            "forge toolchain unavailable — cannot validate. Install Foundry to run PoCs as ground truth.",
        };
    }

    if (!forge.ran || !forge.passed) {
      return {
        compiled: forge.compiled,
        ran: forge.ran,
        passed: false,
        profitDelta: null,
        honestPriced: false,
        invariantBroken: forge.markers.invariantBroken ?? false,
        gasUsed: forge.gasUsed,
        diagnostics: forge.diagnostics,
        simulated,
      };
    }

    // TRUST BOUNDARY (§P1.1). Two marker sources:
    //  - VIPER_* : self-reported by the (model-authored) PoC — forgeable.
    //  - VIPERBASE_* : measured by the sandbox-owned ViperBase contract from real
    //    balances — NOT forgeable by the PoC. Trusted over self-reported when present.
    // For a measured PoC the token delta is the sandbox's number, and a positive
    // profit must be matched by a protocol DRAIN (value conservation) — otherwise
    // the "profit" came from a cheat (vm.deal) rather than an exploit. For an
    // unmeasured PoC we fall back to the weaker interactsWithProtocol guard, and
    // findings stay alert-first / human-triaged either way.
    const a = assessOutcome(forge.markers, source, pricing);

    return {
      compiled: true,
      ran: true,
      passed: a.passed,
      profitDelta: a.priced.netValue,
      honestPriced: a.priced.honestPriced,
      invariantBroken: a.raw.invariantBroken,
      sandboxMeasured: a.measured,
      gasUsed: forge.gasUsed,
      diagnostics: `${forge.diagnostics}\n\n${a.reason}`,
      simulated,
    };
  }

  /**
   * Tool: check_invariant. Runs a PoC whose success condition is the NEGATION of
   * an invariant predicate (i.e. the test passes iff the invariant is broken).
   * The caller supplies a full test that emits VIPER_INVARIANT_BROKEN.
   */
  async checkInvariant(
    predicateId: string,
    source: string,
    contractNameRaw: string,
    testFn = "test_invariant",
  ): Promise<PocResult> {
    const result = await this.writeAndRunPoc(source, contractNameRaw, testFn);
    // `held` is only meaningful when the PoC actually compiled and ran. On a
    // failed compile/run, `invariantBroken` defaults to false — reporting that as
    // "held" would hide a real break behind a broken test, so gate on `checked`.
    // Derive from the raw VIPER_INVARIANT_BROKEN marker, not `passed` (which also
    // goes true on a profitable-but-invariant-intact PoC).
    const checked = result.compiled && result.ran;
    result.invariantResult = { predicateId, checked, held: checked ? !result.invariantBroken : false };
    return result;
  }
}
