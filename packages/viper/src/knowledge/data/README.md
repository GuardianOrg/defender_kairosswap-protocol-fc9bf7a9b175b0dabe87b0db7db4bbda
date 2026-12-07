# Knowledge Base — the durable asset

This directory is the versioned methodology that compounds independent of the
model (build plan §2.4). **What we own and improve is here**, not the model.

| Asset | Where | Curated by |
|-------|-------|------------|
| Threat model | `threat-model.md` (this dir) | Security lead |
| Invariant catalog | `../invariants.ts` (`InvariantSpec[]`) | Protocol + security |
| Attack playbook | `../playbook.ts` (`PlaybookEntry[]`) | Security lead |
| Finding history | `../findings-seed.ts` + runtime store (`.viper/findings.json`) | Triage loop |

## Rules

1. **Every change bumps a version and is diffable.** The internal benchmark
   (§6) re-runs on methodology changes, not just model changes, so a regression
   in the playbook or invariants is caught the same way a bad model is.
2. **Invariants are intent + a testable predicate.** If the sandbox can't assert
   it, it isn't an invariant yet — it's a note. Predicates are written against
   `core` (ISwapCore) and `token` handles.
3. **Playbook entries are parameterized to KairosSwap**, not generic. A generic
   "reentrancy" note is worthless; "escrow double-credit via `_transferOrEscrow`
   on a blacklisting token" is the asset.
4. **Finding history is few-shot fuel.** Each resolved finding cites its
   regression test so the agent (and a human) can trace the fix.

## External retrieval

`Solodit MCP` (20k+ real audit findings) is wired as an optional
`ExternalFindingResolver` in `../kb.ts`. Install it as a Claude Code MCP server
and provide the resolver; the agent then retrieves analogous historical findings
without us maintaining a RAG index. Without it, retrieval falls back to the
internal history above.

## Source of record for the seed

- Octane smart-contract audit report + fix log:
  `packages/nextjs/public/audit/kairosswap_octane_audit_report_fixlog.pdf`
- Architecture reference: `packages/hardhat/contracts/CLAUDE.md`
- Regression tests: `packages/hardhat/test-foundry/` (named per finding id)
