# Aave V3 · Mainnet · USDC — Decision Register

> The load-bearing assumptions, restrictions, and decisions for this market — the things we may want
> to **revisit, challenge, or revise**. One entry per decision, each independently editable.

<!-- SCAFFOLD — outline + entry template only. We write the entries together. -->

## How to use this register

Each entry records a decision *and the conditions under which it should be reopened*. Status values:
`Proposed` · `Accepted` · `Superseded` · `Deferred to v2`.

---

## Entry template

<!-- Copy this block per decision. Keep entries short and challengeable. -->

### D-00 · <short title>

- **Status:** <!-- Proposed / Accepted / … -->
- **Decision:** <!-- what we chose -->
- **Assumption it rests on:** <!-- the load-bearing assumption -->
- **Rationale:** <!-- why -->
- **Limitation / cost / risk:** <!-- what it gives up, magnitude if known -->
- **Revisit when:** <!-- the concrete trigger -->
- **Source:** <!-- link to research doc/notebook -->

---

## Decisions

### D-01 · Launch gate & rollout discipline

- **Status:** Proposed
- **Decision:** Live quoting begins only when all five hold: (1) settlement mechanics exact
  and tested; (2) manipulation cost exceeds max extractable profit at the launch pool size;
  (3) model not worse than naive baselines on available history; (4) premium bands survive
  the transplanted-regime stress suite; (5) brakes verified callable, posting cadence and
  alerting live, launch pool size and whitelist set. After launch: *widen* (grow pool, admit
  LPs, soften conservatism) only on live evidence — band coverage holding, no
  adverse-selection signature, base-vs-realized drift in tolerance; *retreat* (stop posting →
  pause oracle → terminate market) on defined triggers — band breaches beyond stated rate,
  one-sided flow concentration, oracle-vs-realized divergence, inputs outside calibration
  support. Both directions written down before launch.
- **Assumption it rests on:** pool size + LP whitelist is the only real exposure limit (no
  on-chain caps exist — see shared/architecture.md §6), so "capped launch" = deliberate
  pool-size management.
- **Rationale:** a gate certifies bounded loss while learning, not model correctness; a
  rollout with only a widening path is momentum, not a gate.
- **Limitation / cost / risk:** gates 2 and 4 are pending work; concrete thresholds not yet
  set; nothing here is ratified. This market shipped before these gates were written — this
  register records what was actually verified, not a reconstructed history.
- **Revisit when:** ratifying this market's launch posture, or if explicit on-chain caps
  are added.
- **Source:** control-surface inventory + gate discussion, 2026-07-04 (formerly
  shared/gates.md).

<!-- TODO: fill from discussion. Candidates surfaced from the lab (write together, don't paste):
     anchor choice (u_inception vs kink), utilization-transformed vs index-derived baseRate,
     12h backward window, episode-weighting, recursive IRM state / param-change handling,
     sample-count gating, sign gating, IRM envelope clamp, in-sample vs holdout,
     Jensen gap deferral, momentum/vol conditioning deferral. -->
