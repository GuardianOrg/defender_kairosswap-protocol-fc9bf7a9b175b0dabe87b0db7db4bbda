# SwapCore Logic-Upgrade Safety Runbook

SwapCore runs as a stateless logic module behind `SwapStore` (the protocol address: all
storage, all funds). `SwapStoreGovernor` is the store's only upgrade authority: 3-day
timelocked `queueImplementation` → `activateImplementation`, cancellable, with a one-way
3-day-timelocked renounce that freezes the implementation forever.

This document is the **mandatory checklist for every logic upgrade** and records the
residual risks accepted at design time.

## Why upgrades are dangerous here

Markets never quiesce — every activation happens over live positions, open buckets, and
mid-vest LP anchors. The store guarantees only that storage and funds *persist*; it
cannot check that the new code *interprets* them the same way. Semantic compatibility is
on the operator.

## Pre-queue checklist

1. **Storage layout is append-only.**
   `forge inspect SwapCore storage-layout` on the candidate vs the live release: every
   existing entry identical in slot, offset, and type; new variables strictly appended.
   Non-negotiable specifics:
   - `ReentrancyGuard` remains the first storage-bearing base (`_status` = slot 0;
     `isLocked()` and the wrapper/adapter deferral logic read it).
   - `SwapEvents` never gains storage.
   - Never migrate to `ReentrancyGuardTransient` or anything that changes slot-0
     semantics without a coordinated satellite review.
   - New per-swap/per-market data goes in NEW trailing side mappings (the
     `settlementPayouts` precedent) — never folded into existing structs.
2. **Getter tuple arity is frozen.** `markets()` = 22 fields, `swapPositions()` = 14.
   Deployed satellites (Views, SwapPositionWrapper, both Morpho adapters) and off-chain
   ABIs decode positionally and brick on arity/order changes.
3. **Selector surface.** The store's own selectors (`kairosUpgradeTo(address)`,
   `kairosImplementation()`, `KAIROS_GOVERNOR()`) shadow the logic ABI for all callers.
   `test-foundry/SwapStore.t.sol::test_storeSelectorsDoNotShadowCoreAbi` checks the
   freshly built artifacts — keep it green against the candidate.
4. **Admin binding is pinned.** The governor enforces
   `candidate.admin() == currentImpl.admin()` at queue AND activate. Rebinding Admin
   legitimately requires a whole new SwapStore deployment (SwapCore doctrine).
   Linked-library addresses, by contrast, are per-version and MAY change — that is the
   upgrade mechanism — but re-audit any changed library against the invariants in
   `contracts/CLAUDE.md`.
5. **Event compatibility.** The indexer (`packages/indexer/src/swapCore.ts`) keys off
   `SwapEvents` signatures at the store address. Changed/added events require a lockstep
   indexer release (`safeOn.ts` tolerates *missing* events, not re-shaped ones).
6. **Version bump.** The candidate exposes `CORE_VERSION()` returning exactly
   one more than the live release reports (revert = 1; see "Version identifiers").
7. **Fork rehearsal (mandatory gate).** On a mainnet fork with live state: deploy the
   candidate, `queueImplementation`, warp +3 days, `activateImplementation`, then run
   the settlement/withdraw/liquidation invariant suites unmodified against the store
   address. No divergence tolerated.
8. **Bucket-moment coverage.** `PoolInternalsLib.certifiedBoxTighten` trusts that each
   second moment it consumes (`sumNotionalSq`, `weightedFeeSq`, …) covers EVERY current
   member of the bucket, and the PRICING path shares that trust: the bracket's
   Chebyshev mass cap (`SwapFormulas.massCapAxes`) consumes `weightedRateSq` and
   `weightedFeeSq` on every valuation scan, where an under-covering square understates
   the variance and lets the tightened bracket exclude a live member — the same
   containment break, surfaced at mint/burn time instead of removal. The `!= 0` gates
   detect only the all-legacy shape — a MIXED bucket (legacy members missing from a
   moment, new members present) passes them and can over-tighten past a live member.
   Any upgrade that introduces a new bucket moment must therefore either land on a
   fresh deployment or ship BOTH consuming branches (certifier axis and mass-cap axis)
   disabled until every occupied bucket has drained (emptied and reset) at least once
   post-activation.

## Version identifiers

Two complementary signals, one per layer:

- **`SwapStoreGovernor.implementationGeneration`** — on-chain, monotonic: 1 at launch,
  +1 on every `activateImplementation`, emitted as the third field of
  `ImplementationActivated`. The implementation ADDRESS (ERC-1967 slot / `Upgraded`
  events) remains the precise identifier; the generation is the human/tooling-legible
  one. Cancelled or renounce-stranded queues do NOT tick it.
- **`CORE_VERSION()` on the logic module (convention, v2+).** Every implementation
  AFTER the launch release MUST expose
  `function CORE_VERSION() external pure returns (uint256)` returning 2, 3, … —
  readable through the store (`SwapCore(store).CORE_VERSION()`) so integrators can ask
  "which code am I talking to right now". The launch implementation deliberately lacks
  the getter (it shipped byte-identical to the audited monolith): **treat a reverting
  `CORE_VERSION()` call as version 1.** Bumping it is part of the pre-queue checklist
  below.

## Queue → activate discipline

- `ImplementationQueued` is the attack tell — off-chain monitors must alarm on it at
  critical severity (activation 3 days later is too late). `ImplementationActivated`,
  `ImplementationCancelled`, `RenounceUpgradabilityQueued/Cancelled`,
  `UpgradabilityRenounced`, `OwnershipTransferQueued`, `GuardianTransferred`, and
  `GuardianRetired` complete the watch list.
- **Every matured pending change expires.** Implementation activation, renouncement
  activation, and ownership acceptance are each valid only in
  `[eta, eta + ACTIVATION_WINDOW]` (14 days). A stale queue cannot be activated —
  it must be cancelled and re-queued, restarting the public 3-day clock — so a
  compromised owner cannot park a queued change past the alarm cycle and fire it
  months later. A stale queue still occupies the pending slot until cancelled.
- **The guardian is the second key.** A cancel-only `guardian` (an independent key,
  set at deployment, self-transferable only — the owner can never change or remove
  it) can cancel any pending implementation, renouncement, or ownership transfer,
  and can do nothing else. Owner-key compromise alone is therefore no longer enough
  to push an upgrade through the timelock: the guardian has the full window to veto.
  The role retires automatically (zeroed, `GuardianRetired`) when upgradability is
  renounced.
- The governor re-validates (code health + admin pin) at activation, catching candidates
  bricked between queue and activate. A queued-then-renounced change is stranded and
  evented as cancelled.

## Trust model (honest version)

Until upgradability is renounced, the governor owner (protocol multisig) can replace
the code custodying all store-held funds — and, through the satellites' standing
infinite ERC20 allowances to the store address, reach adapter-held balances too. The
3-day public queue is deterrence + alarm time, not a guaranteed exit window: LPs cannot
withdraw collateral locked behind open swaps, and buyers of non-early-exit markets are
locked until term. Two mechanisms bound what a compromised owner key can do with that
power: the guardian's cancel-only veto (a malicious queue needs BOTH keys to survive —
the owner to queue and the guardian to stand down), and the 14-day activation window
(a queued change cannot outwait the alarm cycle). The 7-day ownership timelock —
itself guardian-vetoable and window-bounded — keeps this authority from being re-homed
quickly. Renouncing upgradability (one-way, timelocked) permanently restores full
immutability and retires the guardian — plan a public renounce commitment once the
protocol has matured.

## Accepted residual risks

- **The bare logic contract is directly callable.** `SwapCoreImpl` has its own (empty)
  storage; anyone can create markets or deposit against it directly. Such use touches
  no store funds and no store state, but is an address-confusion phishing surface.
  Mitigation is operational: every satellite and config must be constructed with the
  STORE address (the deploy script saves it as the `SwapCore` deployment artifact), and
  monitors should alarm if protocol events ever emit from the logic address. A
  constructor "store-only" guard was rejected — it would break the zero-logic-change
  property.
- **`etherscan-verify` cannot match the synthetic `SwapCore` deployment record** (SwapCore
  ABI at the store address). Verify `SwapCoreImpl` and `SwapStoreGovernor` normally,
  `SwapStore` once manually; explorers proxy-detect the store from the ERC-1967
  `Upgraded` event.
