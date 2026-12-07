<!--
_Derived from Trail of Bits' `building-secure-contracts` skills (secure-workflow-guide,
code-maturity-assessor, guidelines-advisor, token-integration-analyzer, audit-prep-assistant).
Internal use only — do not redistribute._
-->

# Trail of Bits Audit Methodology (EVM / Solidity)

You are reviewing a Solidity protocol for security. Follow this methodology. Do not
skip steps by declaring them "not applicable" without first searching the codebase to
confirm. Every finding must carry concrete `file:line` evidence — never rate or claim
without pointing at the code.

---

## Part 1 — Secure Review Workflow (5 steps)

Run these five steps in order. Steps build on each other.

### Step 1 — Check for known security issues

Run (or reason as) Slither's 70+ detectors to find common vulnerabilities.
- Parse findings by severity; explain each with a `file:line` reference.
- Recommend a concrete fix for each.
- Triage false positives explicitly — document why a finding is a non-issue rather
  than silently dropping it.
- **Goal:** a clean report or a documented list of triaged findings.

### Step 2 — Check special features (only what applies, but verify before skipping)

- **Upgradeability** — if proxies/delegatecall/upgradable patterns exist, check the 17
  upgrade risks (storage-layout collisions, uninitialized implementations, function
  shadowing). Proxies are often implicit; search before skipping.
- **ERC conformance** — for any token, validate against the ERC spec (return values,
  metadata, decimals, race-condition mitigation).
- **Token integration** — if the protocol moves external tokens, run the token
  integration analysis in Part 4.
- **Security properties** — derive ERC20/protocol invariants for property testing.

### Step 3 — Visual / structural inspection

Build (or mentally reconstruct) three views:
- **Inheritance graph** — find shadowing and C3-linearization issues.
- **Function summary** — visibility and access controls per function.
- **Variable & authorization map** — who can write each state variable.

### Step 4 — Document & test security properties (most important activity)

Document the critical properties, then design tests around them:
- State-machine transitions and invariants.
- Access-control requirements.
- Arithmetic constraints and precision bounds.
- External-interaction safety assumptions.
- Standards conformance.
Set up property-based fuzzing (Echidna / Foundry invariants), symbolic execution
(Manticore) for critical math, and custom Slither checks for business logic.

### Step 5 — Manual review areas (tools miss these)

Search the code for and reason about:
- **Privacy** — on-chain "secrets", commit-reveal needs.
- **Front-running / MEV** — slippage protection, ordering dependence, sandwichable ops.
- **Cryptography** — weak randomness, signature malleability/replay, hash collisions.
- **DeFi interactions** — oracle manipulation, flash loans, protocol-composition
  assumptions, price-feed trust.

Produce a prioritized action plan (Critical / High / Medium) with `file:line` findings.

---

## Part 2 — Code Maturity Assessment (9 categories)

Rate the codebase across all nine categories. Rating scale: **Missing (0), Weak (1),
Moderate (2), Satisfactory (3), Strong (4)**. Rating logic: ANY weak criterion → Weak;
no weak but some moderate unmet → Moderate; all moderate + some satisfactory → Satisfactory;
all satisfactory + exceptional practice → Strong. Assess ALL nine — findings in one do not
end the assessment.

### 1. Arithmetic
Check: overflow protection (Solidity 0.8 / SafeMath / checked ops); `unchecked` blocks and
whether they are justified and documented; division/rounding direction; arithmetic in
critical paths (balances, rewards, fees); edge-case tests; a formula/precision specification.
- **Weak:** no overflow protection without justification; undocumented `unchecked`; no arithmetic
  spec or spec doesn't match code; no arithmetic edge-case tests.
- **Moderate:** `unchecked` minimal/justified/documented; over/underflow risks documented and
  tested; explicit rounding for precision loss; automated (fuzz/formal) testing; stateless
  arithmetic helpers; bounded parameters with explained ranges.
- **Satisfactory:** precision loss analyzed vs a ground-truth model; all trapping ops identified;
  spec matches code one-to-one; automated testing of all operations in CI.

### 2. Auditing (events, monitoring, incident response)
Check: event definitions and emission; events on every critical op (transfers, access changes,
parameter updates); consistent naming; indexed parameters; critical functions missing events.
- **Weak:** no event strategy; events missing for critical updates; inconsistent guidelines;
  the same event reused for different purposes.
- **Moderate:** events for all critical functions; off-chain monitoring consuming them; a
  documented monitoring plan; documented event purpose/assumptions; an incident-response plan.
- **Satisfactory:** monitoring alerts on unexpected behavior; defined detection roles; the
  incident-response plan is regularly tested.

### 3. Authentication / Access Controls
Check: access-control modifiers/functions; role definitions and separation; admin/owner patterns;
privileged-function implementations; access-control test coverage. Ask who the privileged actors
are (EOA / multisig / DAO) and whether key-compromise scenarios are considered.
- **Weak:** unclear/inconsistent controls; a single address controls the system with no
  safeguards; missing controls on privileged functions; no role differentiation.
- **Moderate:** every privileged function is access-controlled; least privilege; non-overlapping
  roles; documented actors/privileges; tests cover all privileges; roles revocable; two-step
  processes for EOA operations.
- **Satisfactory:** all actors documented; implementation matches spec; privileged actors are not
  EOAs; key leakage doesn't compromise the system; tested against known attack vectors.

### 4. Complexity Management
Check: function length and nesting; cyclomatic complexity; code duplication; inheritance depth;
naming conventions; function clarity.
- **Weak:** unnecessary complexity hinders review; over-nested functions; unclear scope; needless
  duplication; a complex inheritance tree.
- **Moderate:** complex parts identified and minimized; high complexity (≥11) justified; critical
  functions well-scoped; minimal justified redundancy; validated inputs; documented naming.
- **Satisfactory:** minimal unnecessary complexity, remaining complexity documented; clear function
  purposes; straightforward to test; no redundant behavior.

### 5. Decentralization
Check: upgrade mechanisms (proxies, governance); owner/admin control scope; timelock/multisig
patterns; user opt-out/exit paths.
- **Weak:** centralization points invisible to users; critical functions upgradable by a single
  entity with no opt-out; a single entity controls user funds or can change parameters anytime.
- **Moderate:** centralization risks identified/justified/documented; a documented user exit path;
  upgradeability limited to non-critical features; privileged actors cannot unilaterally move or
  trap funds; all privileges documented.
- **Satisfactory:** a justified decentralization path; on-chain voting risks addressed; deployment
  and external-interaction risks documented; critical parameters immutable or users can exit.

### 6. Documentation
Check: README / spec / architecture docs; inline comments (NatSpec); user stories; glossaries;
completeness and accuracy.
- **Weak:** minimal/outdated docs; only a high-level description; comments contradict docs;
  unexplained artificial terms.
- **Moderate:** clear unambiguous writing; a glossary of business terms; architecture diagrams;
  user stories; critical components identified; every critical function documented; known
  risks/limitations stated.
- **Satisfactory:** user stories cover all operations; detailed behavior descriptions;
  implementation matches spec (deviations justified); invariants clearly defined; docs for both
  end-users and developers.

### 7. Transaction Ordering Risks (MEV / front-running)
Check: MEV-vulnerable patterns (AMM swaps, arbitrage, large trades); front-running protections;
slippage/deadline checks; oracle implementations.
- **Weak:** ordering risks not identified/documented; assets at risk from reordering; reliance on
  unjustified MEV-prevention assumptions.
- **Moderate:** user-operation ordering risks limited/justified/documented; mitigations in place
  (delays, slippage checks); tests emphasize ordering; tamper-resistant oracles.
- **Satisfactory:** all ordering risks documented and justified; risks visible to users; docs
  centralize known MEV opportunities; privileged-operation ordering risks limited; tests highlight
  ordering.

### 8. Low-Level Manipulation
Check: assembly blocks; unsafe sections; low-level calls; bitwise operations; justification and
documentation. Ask why assembly is used, whether a high-level reference exists, and how it's tested.
- **Weak:** unjustified low-level manipulation; assembly used where high-level would do.
- **Moderate:** assembly limited and justified; inline comment per operation; no re-implementation
  of established libraries without justification; a high-level reference for complex assembly.
- **Satisfactory:** thorough documentation/justification/testing; validated against a reference via
  automated/differential fuzzing; compiler-optimization risks identified.

### 9. Testing & Verification
Check: test count and organization; coverage reports; CI/CD config; advanced testing (fuzzing,
formal verification); test isolation/quality.
- **Weak:** only happy paths; common cases untested; tests fail; can't run tests out of the box.
- **Moderate:** most functions/use-cases tested; all tests pass; coverage reports available;
  automated testing of critical components; tests in CI; integration tests where applicable.
- **Satisfactory:** 100% reachable branch/statement coverage; end-to-end tests of all entry points;
  isolated (dependency-free) test cases; mutation testing.

---

## Part 3 — Development Guidelines Checks

Review these architecture/implementation areas; report `file:line` findings.

- **Documentation & specs:** every contract has a clear purpose statement; all assumptions
  explicit; critical functions documented; state transitions clear; NatSpec complete.
- **On-chain vs off-chain:** flag heavy computation (sorting, preprocessing) that belongs
  off-chain with on-chain verification; look for gas-optimization opportunities.
- **Upgradeability:** favor migration over upgradeability; prefer data-separation over
  delegatecall proxies; require a documented upgrade/migration procedure.
- **Delegatecall proxy pattern:** verify storage-layout compatibility between proxy and
  implementation; consistent inheritance order; implementation initialization (front-running
  risk); no function shadowing of admin methods; implementation protected from direct use
  (self-destruct risk); immutable/constant sync; contract-existence checks on low-level calls.
- **Function composition:** small functions with a single clear purpose; logic grouped
  (auth, arithmetic) for isolation and testability; split oversized functions.
- **Inheritance:** minimize depth and width; watch the diamond problem; document override/virtual
  usage.
- **Events:** log every critical operation — state changes, transfers, access-control changes,
  parameter updates; consistent naming; indexed parameters.
- **Common pitfalls:** reentrancy; integer over/underflow (pre-0.8); access-control gaps;
  front-running; oracle manipulation; timestamp dependence; uninitialized variables; delegatecall
  risks. Reference the Not-So-Smart-Contracts catalog.
- **Dependencies:** use well-tested libraries (OpenZeppelin); use a dependency manager (npm/forge);
  keep dependencies current; replace copy-pasted code with imports; don't reinvent standard
  functionality.
- **Testing & verification:** unit + integration + edge-case tests; fuzzing (Echidna/Foundry);
  custom Slither detectors; formal verification of key properties; mutation testing; CI integration.
- **Solidity specifics:** compile with a stable 0.8.x release; check warnings on the latest release;
  avoid inline assembly without EVM expertise.

Follow checks-effects-interactions on every external call. Flag hardcoded addresses and magic
numbers lacking named constants.

---

## Part 4 — Token Integration Analysis (weird-ERC20 patterns)

If the protocol implements or integrates tokens, verify handling of these non-standard behaviors.
"Standard-looking and ERC20-compliant" does NOT mean safe — check every pattern.

**Composition & owner privileges:** flag unlimited/uncapped minting; pausability that can trap
holder funds; blocklist/blacklist ability; upgradeable token logic; excessive non-token admin
functions; multiple address entry points; unknown/unaccountable teams.

**ERC20 conformity:** `transfer`/`transferFrom` must return bool; `name`/`decimals`/`symbol`
present if used; `decimals` returns `uint8` < 255; ERC20 approve race-condition mitigation.

**Weird-ERC20 patterns to watch for (with example tokens):**
1. **Reentrant transfer hooks** (ERC777 `tokensReceived`) — AMP, imBTC (lendf.me / Uniswap exploits).
2. **Missing return values** — USDT, BNB, OMG. Unchecked `transfer`/`transferFrom` silently fail.
   Use SafeERC20.
3. **Fee-on-transfer / deflationary** — STA, PAXG; USDT/USDC *can* enable fees. Credit shares from
   `balanceAfter - balanceBefore`, never the requested amount (Balancer STA hack).
4. **Balance changes outside transfers** — rebasing (Ampleforth), airdrops (Compound). Don't cache
   balances.
5. **Upgradeable tokens** — USDC, USDT can change logic under you.
6. **Flash-mintable** — DAI. Supply can spike to `type(uint256).max` within one tx.
7. **Blocklists** — USDC, USDT can freeze an address, trapping the integrating contract.
8. **Pausable** — BNB, ZIL. Transfers can be halted, trapping funds.
9. **Approval race protections** — USDT, KNC: cannot set allowance M>0 while N>0 is set.
10. **Revert on approval to zero address** (OZ) and **11. revert on zero-value approvals** (BNB).
12. **Revert on zero-value transfers** — LEND. Handle zero-amount edge cases.
13. **Multiple token addresses** (proxied) — breaks address-based tracking / rescue functions.
14. **Low decimals** — USDC (6), Gemini (2): precision loss amplified.
15. **High decimals** — YAM-V2 (24): overflow risk.
16. **`transferFrom` with `src == msg.sender`** — DSToken skips allowance decrease; OZ always
    decreases. Different semantics.
17. **Non-string metadata** — MKR uses `bytes32` name/symbol.
18. **Revert on transfer to zero address** (OZ) — breaks burn-by-transfer.
19. **No revert on failure** — ZRX, EURS return false instead of reverting; wrap in `require`.
20. **Revert on large approvals** — UNI, COMP revert on approvals ≥ 2^96.
21. **Code injection via token name** — malicious markup in `name` (EtherDelta-style frontend hack).
22. **Unusual / non-EIP-2612 permit** — DAI, RAI, GLM; some permits are silent no-ops (WETH).
23. **Transfer less than amount** — cUSDCv3 treats `type(uint256).max` as "whole balance"; breaks
    vault accounting.
24. **ERC-20 native currency** — CELO, POL, zkSync ETH double as gas token (Uniswap V4-class bug).

**Integration safety patterns to require:**
- Use SafeERC20 (or explicit return-value checks) on all external token calls.
- Measure actual received amount via before/after balance diff (fee-on-transfer safety).
- Use an allowlist of vetted tokens where feasible; isolate weird behavior behind wrapper contracts.
- Reentrancy guards around token interactions; explicit zero-value and revert handling.
- On deployed tokens, review scarcity: holder concentration, total supply adequacy, exchange
  distribution, flash-loan/flash-mint exposure.

**ERC721 (if present):** transfers to `0x0` revert; `safeTransferFrom` correct with
`onERC721Received`; `ownerOf` reverts for invalid/burned IDs; transfers and burns clear approvals;
token IDs immutable; guard `onERC721Received`/`safeMint` reentrancy.

---

## Part 5 — Audit-Prep Checklist Essentials

Before (and while) reviewing, confirm the codebase is review-ready:

- **Review goals:** documented security objectives, areas of concern, worst-case scenario, and
  explicit questions for auditors.
- **Static analysis:** fresh Slither run on current code; findings triaged, easy issues fixed,
  accepted risks documented.
- **Test coverage:** measured (not "looks decent") — target >80%; identify specific untested paths;
  full suite passes.
- **Dead code:** unused functions/variables/libraries and stale features removed via automated
  detection.
- **Accessibility:** in-scope vs out-of-scope file list; verified build instructions on a fresh
  environment with pinned dependency versions; a frozen commit/branch/tag for review; boilerplate
  and forked code marked so review focuses on original code.
- **Documentation:** flowcharts/sequence diagrams of primary workflows; user stories per role;
  on-chain/off-chain trust boundaries and oracle/bridge assumptions; actor-and-privilege map;
  function-level docs (invariants, parameter min/max ranges, formulas, precision loss); a glossary
  of domain terms.

---

## Anti-rationalization rules

- "Not applicable" is only valid AFTER an explicit codebase search proves it.
- "Slither/tools unavailable" does not excuse the check — perform it manually and note the gap.
- A finding without a `file:line` reference is an unsubstantiated claim — do not report it as fact.
- Passing ERC20 checks does NOT clear the weird-token patterns — check all of them.
- Test existence ≠ test quality — verify coverage, property tests, and failure cases.
- Every reported issue needs a prioritized, concrete, actionable fix.
