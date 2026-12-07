# research/ — Pricing Model Research

> Context for Claude (and teammates) working under `research/`. This directory develops the
> **baseRate** and **risk-premium** models behind the pricing oracles. Read this before
> non-trivial changes — starting with the rule below.

## ⚠️ This directory is a lab, not a spec

Research here is trial-and-error; most exploratory artifacts are dead ends that simply
haven't been deleted. The load-bearing distinctions:

| Tree | Role | Treat as |
|---|---|---|
| `aave/`, `morpho/`, `cross_protocol/` (notebooks, `pricing_model_*/`, `archive/`) | **the lab** — exploration | not authoritative |
| `datakit/` + `data/` + `markets.toml` | **canonical data layer** — validated, provenance-stamped | source of truth for data |
| `handbook/` | **decided knowledge** — philosophy, per-market specs, decision registers | source of truth for rationale; **co-written with the team — never auto-fill its sections** |
| deployed lambda + contracts on `dev` | **production** | the only truth for what ships |

**Working rules:** explore in notebooks; promote decisions into modules, datakit, the
handbook, or the lambda. Never cite a `pricing_model_N` notebook as "the model."
**Name no individuals in any document.**

## Goal & prioritization (see handbook for the full statement)

The governing frame lives in [handbook/shared/overview.md](handbook/shared/overview.md):
we sell insurance against rate paths — priced from mechanism where identifiable, from
conservative priors where not, with exposure kept small until live evidence earns more.
Priority order: settlement exactness > manipulation cost > conservatism ∝ ignorance >
mechanism before statistics > accuracy/tightness. **Research effort goes to whatever is
the binding constraint on letting exposure grow** (current constraints: tracked in the
decision registers and session memory, not here).

## What ships ≠ what's in research

The only source of truth for production is the **`pricing_oracle_victory` lambda and the
contracts on `dev`** plus in-flight PRs. Research artifacts are the analysis that informed
them. "Highest-numbered folder" never means "what's live."

> Research lives on the **`baseRate_model`** scratch branch, not `dev` — see Workflow below.

## Canonical data: `datakit` (run from `research/`, conda env `kairos`)

Declarative registry in [markets.toml](markets.toml); shared library in
[datakit/](datakit/); datasets under `data/<protocol>/<chain>/<market>/`. Usage,
layout, design rules, and git policy: **[data/README.md](data/README.md)**. The short
version: `raw/` = immutable facts, `derived/` = versioned pure functions over raw,
every file carries a validated manifest, adding a market = a `markets.toml` entry,
and the data itself is gitignored (regenerable via `python -m datakit fetch --all`).

The lab trees keep their own older caches and fetchers (e.g. `aave/v1/cache/*.csv`,
`morpho/v1/data/morpho_api.py`) — lab code and the production lambda still read those;
migrating consumers to `data/` is deliberate, per-consumer work.

## Environment

```bash
pip install -r research/requirements.txt   # numpy/pandas/statsmodels/web3/pyarrow/...
# conda env `kairos` is the working env; invoke as `python` (not python3), e.g.:
#   conda run -n kairos python -m datakit status
# research/.env.local must define:
#   ETH_NODE_URL_MAINNET=<archive RPC url>     # all RPC fetches
#   FRED_API_KEY=<optional>                    # only run_fetch_exogenous.py
```

Scripts are cwd-independent except `python -m datakit`, which runs from `research/`.

## How to run (lab pipelines — unchanged, read lab caches)

```bash
# Aave: fetch (lab cache) → calibrate deployed μ table → validate → quote
python research/aave/v1/scripts/fetch_borrow_index.py   --lookback-days 1200
python research/aave/v1/scripts/fetch_utilization.py    --lookback-days 1200
python research/aave/v1/scripts/calibrate_mu_episode.py     # → figures/mu_table_episode.json
python research/aave/v1/scripts/calibrate_backtest.py --cutoff 2026-01-01
python research/aave/v1/scripts/quote_today.py

# Morpho: calibration table from the canonical hourly panel
python research/morpho/v1/calibration/run_calibrate.py      # → mu_table_morpho_cbbtc_usdc.json
```

## Workflow: branching & what gets committed

`baseRate_model` is the research scratch home; it never merges into `dev` wholesale.

- **Stay current with production** — research imports the live lambda (see Coupling), so
  rebase/merge `origin/dev` in before any calibration that matters.
- **Promote, don't merge** — when a piece earns permanence, branch `feat/research-*` off
  current `dev`, port just that piece, PR it.
- Commit **authored sources** (scripts, modules, datakit, `_build_*.py`, hand-authored Aave
  notebooks, docs, handbook). Gitignore anything regenerable (fetched caches, datakit
  parquet/exports, generated Morpho `.ipynb`, scratch figures). `figures/mu_table_*.json`
  are intermediates — the lambda holds the locked table.

## Morpho notebooks are GENERATED — edit the `_build_*.py`, not the `.ipynb`

In `morpho/v1/pricing_model_3..6/` the `_build_*.py` scripts are the source of truth; the
`.ipynb` files are build artifacts and get overwritten on rebuild. (Aave notebooks are
hand-authored — commit those.)

## Coupling to the production lambda (known, deferred)

Calibration/sweep scripts `sys.path`-import `packages/lambdas/pricing_oracle_victory/models`
(`calibrate_mu`, `risk_premium`) — deliberate, so research validates the exact code that
ships, but backwards coupling: a lambda refactor breaks research. The fix is the planned
shared `pricing_core` on the production side. **Don't build a research-side abstraction for
this** — `datakit` is the *data* layer and stays out of pricing math.

## Conventions

- **Versioning:** `aave/v1/`, `morpho/v1/` — bump to `v2/` for a new model generation.
- **Numbered notebooks:** `00_eda`, `01_…` (zero-padded, run in order).
- **Model iterations:** `archive/baseRate_model_N/` (Aave), `pricing_model_N/` (Morpho) —
  higher N = later exploration, not "deployed."
- **Datakit:** registry keys mirror lambda config naming (`rate_name`/`protocol`/`network`);
  derivations carry a `derivation_version`; data paths are `<protocol>/<chain>/<market>`.
- **Docs:** handbook sections and decision registers are co-written; decisions carry
  Status / Decision / Assumption / Limitation / Revisit-when.

## Known rough edges (documented, not being refactored now)

1. **Research → lambda coupling** — see above; waits for `pricing_core`.
2. **Lab caches vs canonical `data/`** — two data worlds until consumers migrate; the lab
   caches are the ones production calibration currently reads.
3. **Output versioning by filename** — which `mu_table_*.json` is current is documented in
   READMEs/decision registers, not enforced.

## Rules of thumb

- Explore in notebooks; promote decisions. Don't treat notebook conclusions as settled.
- Canonical data questions → `python -m datakit status` first.
- Re-run the relevant calibration after refreshing data it consumes; diff the emitted table
  before adopting it — **a data change is a calibration change**.
- Handbook: propose, discuss, then write — never fill sections unprompted.
- Per repo rules: feature branch + PR (never push `dev`/`main`); AWS CLI uses
  `--profile kairos`.
