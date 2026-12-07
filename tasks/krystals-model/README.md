# Krystals Season 1 model

The simulator behind the Season 1 numbers in `tasks/plan-krystals-phased.md` (Phase 3, "the Step-Down").

- It runs the rule (`CONFIG` in `season1_model.py`) against three 52-week growth scenarios: SLOW, BASE and BREAKOUT.
- It runs four beta-size cases, single-wallet stress tests (buyer pairs and parked LP) and the founder dials.
- Every USD, Season 0 and beta figure is a **modelled estimate**. It was built without chain or indexer access.

## Run

From this folder (Python 3, standard library only, no network):

```bash
python3 -I gen_scenarios.py                                          # scenarios.json
python3 -I beta_forensics.py ../.. questData.ts beta_forensics.json  # parses the beta mint lists
python3 -I beta_vs_mainnet.py beta_forensics.json beta_vs_mainnet.json
python3 -I season1_model.py > season1_model.out.txt                  # tables + invariant checks
```

The output is deterministic, and the generated `*.json` and `*.out.txt` files are gitignored.

## Inputs

| File | What |
|---|---|
| `../../packages/hardhat/x2krystals.txt`, `x2chronos-krystals.txt`, `x-post.txt` | The three hand-run beta mint lists. Together they hold 515,257 KTK across 51 wallets, and these amounts are verified. |
| `questData.ts` | The Genesis and Chronos quest snapshots, recovered from `9a52790^1:packages/nextjs/app/leaderboard/questData.ts` (removed in PR #1355). They identify what the lists paid. |
| `gen_scenarios.py` | Builds the three scenarios and the low / central / high beta estimates. |

## Replacing estimates with real data

Two numbers are estimates:
- beta wallets' Klaim v1 claims;
- Season 0 Points.

To get the real numbers, run `pnpm --filter @se-2/nextjs krystals:beta-report --out ./beta-report`. Then run the Season 0 snapshot with `--cutoff 1792022400` (15 Oct 2026 00:00 UTC). Both need indexer access.

The weekly cap does not depend on these numbers. The Genesis grants and shares do, so re-run the model with the real Genesis set before freezing config v1.
