<!--
_Derived from Trail of Bits' `building-secure-contracts` skills (code-maturity-assessor
REPORT_FORMAT.md + EXAMPLE_REPORT.md, plus secure-workflow-guide, guidelines-advisor,
token-integration-analyzer, audit-prep-assistant). Internal use only — do not redistribute._
-->

# Audit Report Format

Produce your security review in the structure below. Every finding and every rating must cite
concrete `file:line` evidence. Never assert a rating or a vulnerability without pointing at the code.

---

## Scales

### Severity (per finding)
Judge each finding on **impact** (how bad if exploited) and **difficulty** (how hard to exploit —
lower difficulty = worse). Report both.

| Severity | Meaning |
|----------|---------|
| Critical | Direct, easily-triggered loss of funds or full compromise. Fix before any deployment. |
| High | Serious impact (fund loss, broken invariant) but gated by conditions or privileges. |
| Medium | Meaningful risk under specific conditions; limited scope or requires setup. |
| Low | Minor risk, defense-in-depth, or hard-to-reach edge case. |
| Informational | No direct security impact; code quality, gas, or style. |
| Undetermined | Impact could not be established with available information. |

### Exploit Difficulty
`Low` (easily exploitable, few preconditions) · `Medium` (some preconditions/privileges) ·
`High` (requires rare conditions, privileged access, or significant resources).

### Maturity Rating (per code-maturity category)
`Missing (0)` · `Weak (1)` · `Moderate (2)` · `Satisfactory (3)` · `Strong (4)`.

---

## Report Sections

1. **Executive Summary** — project name, platform (e.g. Solidity/EVM), review date/scope
   (commit hash + in-scope files). Overall maturity score (average of the 9 categories, X.X/4.0),
   top 3 strengths, top 3 critical gaps, and the single highest-priority recommendation.
2. **Maturity Scorecard** — the 9-category table (below) with overall average.
3. **Findings** — each finding in the per-finding structure (below), ordered by severity.
4. **Detailed Category Analysis** — per maturity category: rating + justification, `file:line`
   evidence, gaps, and the specific actions needed to reach the next level.
5. **Improvement Roadmap** — prioritized recommendations: **CRITICAL** (immediate), **HIGH**
   (1–2 months), **MEDIUM** (2–4 months); each with an effort estimate and the maturity impact.
6. **Conclusion** — overall posture and a recommended path to deployment/mainnet.

---

## Maturity Scorecard (template)

```
| Category                    | Rating       | Score | Notes                         |
|-----------------------------|--------------|-------|-------------------------------|
| 1. Arithmetic               | [Rating]     | X/4   | [key finding]                 |
| 2. Auditing                 | [Rating]     | X/4   | [key finding]                 |
| 3. Authentication / Access  | [Rating]     | X/4   | [key finding]                 |
| 4. Complexity Management    | [Rating]     | X/4   | [key finding]                 |
| 5. Decentralization         | [Rating]     | X/4   | [key finding]                 |
| 6. Documentation            | [Rating]     | X/4   | [key finding]                 |
| 7. Transaction Ordering     | [Rating]     | X/4   | [key finding]                 |
| 8. Low-Level Manipulation   | [Rating]     | X/4   | [key finding]                 |
| 9. Testing & Verification   | [Rating]     | X/4   | [key finding]                 |

OVERALL: X.X / 4.0
```

---

## Per-Finding Structure

Each finding MUST contain:

- **Reference** — a severity-letter code: `C-<n>` critical, `H-<n>` high, `M-<n>` medium,
  `L-<n>` low, `I-<n>` informational, numbered per severity in report order (C-1, C-2,
  H-1, H-2, …). Put it in the finding heading, e.g. `### [H-1] Missing return-value check`.
  Do NOT use `F-1`/`F-01`-style finding IDs — the reference must carry the severity.
- **Title** — short, specific (e.g. "Missing return-value check on USDT transferFrom").
- **Severity** — one of the severity levels above.
- **Difficulty** — Low / Medium / High.
- **Location** — `file:line` (list all affected sites).
- **Description** — what the issue is and why it is a problem; reference the exact code.
- **Exploit Scenario** — a concrete, step-by-step walkthrough of how an attacker (or an unlucky
  user/condition) triggers the issue and what damage results.
- **Recommendation** — a specific, actionable fix (not "consider reviewing").

### Finding template

```
### [H-1] [Title]

**Severity:** [Critical/High/Medium/Low/Informational]   **Difficulty:** [Low/Medium/High]

**Location:** contracts/Vault.sol:156

**Description:**
[What the issue is, why it matters, referencing the code at the location above.]

**Exploit Scenario:**
[Alice ... Bob ... The attacker ... resulting in ...]

**Recommendation:**
[Concrete fix, e.g. "Use OpenZeppelin SafeERC20's safeTransferFrom, which reverts on
missing/false return values."]
```

---

## Report Skeleton

```
=== SECURITY REVIEW REPORT ===
Project: [name]        Platform: Solidity (EVM)
Commit: [hash]         Scope: [in-scope files]     Date: [date]

## EXECUTIVE SUMMARY
Overall Maturity: X.X / 4.0 ([band])
Top strengths:  1) ...  2) ...  3) ...
Top gaps:       1) ...  2) ...  3) ...
Priority recommendation: [one sentence]

## MATURITY SCORECARD
[9-category table + overall]

## FINDINGS
[Finding blocks, ordered Critical → Informational]

## DETAILED CATEGORY ANALYSIS
### 1. Arithmetic — [RATING] (X/4)
  Evidence: [file:line ...]
  Gaps: ...
  To reach next level: ...
[... categories 2–9 ...]

## IMPROVEMENT ROADMAP
CRITICAL (immediate): [item — effort — maturity impact]
HIGH (1–2 months):    [...]
MEDIUM (2–4 months):  [...]

## CONCLUSION
[Overall posture + recommended path to deployment.]
```
