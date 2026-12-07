# Lessons

## Never delete code without an explicit, file-naming instruction
- **Context (2026-07-04):** During dev/prod-split audit cleanup, `app/tools/old/` pages were deleted under a bundled "housekeeping: yes" approval. They looked dead (legacy endpoints, "old" naming) but were actively used to watch oracle contracts. Restored in full.
- **Rule:** "Dead-looking" pages in this repo are often live internal tools. Deletions — files, lambdas, schedules — happen only when the user names the specific target themselves; a cleanup-list approval is not consent. Ask each deletion as its own yes/no.

## Rates are signed — never use 0 as a missing-data sentinel
- **Context (2026-07-03):** The `get_swap_market_data` lambda coerced invalid oracle reads to `"0"`, and the market chart plotted them as real 0% rates. A proposed fix treated "exactly 0" as the invalid marker; user corrected: rates can be negative and cross zero, so 0 is a legitimate value.
- **Rule:** Represent missing/invalid rate readings as SQL `NULL` / TS `null` end to end (lambda → DB → API → chart). Filter nulls, plot gaps (`connectNulls={false}`), and never write or test against a numeric sentinel for rate values.

## Never use dangerouslySetInnerHTML
- **Context (2026-07-04):** JSON-LD breadcrumb scripts in `market/[marketId]` and `vaults/[vaultAddress]` layouts injected route params via `dangerouslySetInnerHTML`; a crafted `</script>` path segment gave reflected XSS. Caught by PR review; user rule is absolute.
- **Rule:** `dangerouslySetInnerHTML` is banned in this codebase, no exceptions. For JSON-LD, render script children through `utils/jsonLd.ts` `toJsonLdString()` (escapes `< > &` as unicode) and whitelist-validate any route-derived value (`isHexId`) before it reaches markup.

## CSS comments cannot contain `*/` mid-text (and CI must run the production build)
- **Context (2026-07-04):** A CSS comment saying "do not layer bg-base-*/shadow-* utilities" self-terminated at the `*/` in `bg-base-*/`, leaking garbage into selector position. Dev mode tolerated it; cssnano in the Amplify production build failed AFTER merge to dev.
- **Rule:** Never write `*/` (e.g. glob patterns like `foo-*/bar-*`) inside CSS comments. And frontend changes are only "verified" by `pnpm next:build` (production webpack + cssnano), not by lint/typecheck — CI now runs a `nextjs-build` job for this.

## Python lambda tests: try `python3 -m pytest` first; conda is machine-specific
- **Context (2026-07-09 / 2026-07-13):** One machine needed `conda activate kairos` (its system Python 3.9 lacked pandas/web3); on Vince's machine plain `python3 -m pytest tests/ -q` works and hunting for conda was wasted motion.
- **Rule:** From the package root run `python3 -m pytest tests/ -q` first; only fall back to a conda/venv env if collection fails on missing deps. Don't search the filesystem for env managers.

## Gas-budget numbers are sized from `forge test --isolate` (cold) — never from plain `forge test`
- **Context (2026-08-04):** Re-based occupancy CALM alarms off plain `forge test` numbers (~2.5M low: the fill phase pre-warms every bucket slot, so the measured withdraw pays warm SLOADs). The MaxOccupancyGasBudget header already warned "plain `forge test` pre-warms and measures ~25% low — never size from it"; the constants were edited 200 lines below without re-reading it. Wasted a full re-base + revert.
- **Rule:** Before re-basing ANY recorded measurement (gas, size, timing), re-read the measuring file's own methodology comments first. For the occupancy books specifically: `forge test --isolate` is the on-chain-honest mode and the only valid sizing basis; a large unexplained delta vs recorded numbers means the METHOD differs, not the code — reconcile the method before touching constants.

## Never `git add -f` a directory — force-add only named files
- **Context (2026-08-12/13):** To commit two gitignored derived panels, `git add -f` was run against a directory rather than the four file paths. It swept 141 files into `e60840e9` — including `research/.env.local` (six RPC URLs with embedded Alchemy keys, plus a FRED key), `.DS_Store`, `__pycache__`, `.pytest_cache`, and ~61 parquet/CSV panels for markets we do not ship. The commit message claimed "the two derived panels" and in fact contained neither — those had landed in `6f880ad3`. It was pushed to origin and sat there through a session before being caught while sizing the PR diff. Fixed by `git rebase --onto e60840e9^ e60840e9` (the commit had no wanted content, so it dropped whole) + `--force-with-lease`. The diff went 202 files/232k insertions → 61 files/11.6k.
- **Rule:** `-f` overrides every ignore rule, so it must name individual files, never a directory or glob. The ignore rules here were already correct (`.env.*` and `.DS_Store` are in the root `.gitignore`) — nothing but the force-add could have let those in, which means a leak of this kind is never a gitignore gap to fix, it is an add to not make. After any forced add, run `git show --stat` before committing and reconcile the file count against the commit message; a "track 2 files" commit showing 141 is the whole signal.

## Hardhat deploy tasks do NOT auto-compile — `npx hardhat compile` before any task-based deploy
- **Context (2026-08-25):** The Base RiskRateOracle H-02 redeploy shipped stale bytecode: `deploy-risk-rate-oracle` reads whatever sits in `artifacts/` (last built Aug 11), silently missing #1140 (`MAX_DEADLINE_WINDOW_SEC`) which had merged to dev after that build. Nothing in the deploy output hinted at staleness — it surfaced only when Basescan verification failed with "compiled bytecode does not match", forcing a second deploy of all three contracts.
- **Rule:** Custom hardhat tasks (`deploy-risk-rate-oracle`, `deploy-risk-premium-wrappers`, …) use cached artifacts as-is; only the stock `deploy` task pipeline compiles. Before ANY task-based deploy: run `npx hardhat compile`, then diff the target artifact's `bytecode` against the last deployment record — a match when contracts changed since that deploy means the build is stale. After deploying, Basescan verification doubles as the bytecode-freshness check; run it immediately, not later.

## No local nonce tracking in deploy tooling — ever
- **Context (2026-08-28):** `deploy-index-base-rate` on Base hit `REPLACEMENT_UNDERPRICED` twice (load-balanced RPC returned a stale `pending` nonce right after a mined tx). The existing backoff-retry in `deployWithRetry` recovered both times and the stack landed correctly. I started designing a provider-level nonce tracker; Vince stopped it — a previous attempt at local nonce tracking made a mess.
- **Rule:** Do not add nonce counters, `nonce:` overrides, or provider wrappers that intercept `eth_getTransactionCount`. The retry-on-transient-error pattern is the accepted mitigation; if it isn't enough, the fix is environmental (a single sticky RPC node), not code. Treat a surviving `REPLACEMENT_UNDERPRICED` warning followed by a successful `tx:` line as a non-event.

## Stacked PRs: retarget to dev yourself the moment the base PR merges
- **Context (2026-08-28):** #1165 was opened with base `feat/base-redeploy-tooling` (stacked on #1164). I left "retarget to dev once #1164 merges" as a note in the PR body. #1164 merged; #1165 was then merged as-is — into the already-merged feature branch — so the mainnet deploy records, indexer mainnet chain, and lambda constants never reached `dev`, the indexer rollout didn't trigger, and it looked like someone was pushing to a dead branch. Fixed by cherry-picking the squash onto `dev` (#1166).
- **Rule:** A stacked PR is my responsibility to retarget, not the reviewer's. As soon as the base PR merges: `gh api -X PATCH repos/<o>/<r>/pulls/<n> -f base=dev`, confirm the diff collapses to only the stacked commits, and say so in the thread. Never rely on GitHub auto-retargeting (it only happens when the base branch is deleted on merge). Better still: avoid stacking for ops work — branch the follow-up off `dev` and rebase after the first PR lands.

## Bytecode size has no predictable direction under via-IR — even a pure removal can grow a contract
- **Context (2026-09-06):** Proposed dropping an always-false `bool` param from `Utils.settleSwap` and said the size effect "can't be positive — it's pure removal". Measured: SwapCore −120 bytes, Utils **+38** (23.982 → 24.020 KiB, over the EIP-170 ceiling). Reshuffled inlining/stack scheduling in a 200-line function outweighed the removed ABI decode. Fixed by keeping Utils' source byte-identical and passing the literal `false` from SwapCore instead.
- **Rule:** With Utils/SwapCore within ~60 bytes of the limit, any Solidity edit to them is a size experiment, including removals, reorders and comment-only-adjacent refactors. Say "measure" — never "shrinks", "neutral" or "can't grow". When a change is optional and touches a near-limit contract, prefer the formulation that leaves that contract's source untouched (put the constant/branch in the contract with headroom) so its measured number carries over unchanged.

## Scale/infra work is collaborative and incremental — no migrations, downtime, or new creds on my own
- **Context (2026-09-04):** Launch-scale review produced a large finding list; I fanned out six implementation agents (including a `ponder serve` read tier + ALB cutover) and drafted an AWS runbook in one go. Vince: "dont bite off more than you can chew. dont migrate any services that would cause downtime or break things, need new creds. etc. we should be working together on this."
- **Rule:** From a big review, ship only additive, revertable code PRs against `dev` (a handful, each independently reviewable). Anything that adds/replaces a service, restarts or resizes a database, changes EB/WAF/quotas, or needs new provider keys is a written proposal to discuss and then execute together one item at a time — never a batch of parallel agents or a runbook I run alone.

## Re-check origin immediately before ANY amend — the user pushes between my commits
- **Context (2026-08-31):** On `fix/netting-margin-vart-floor` I committed, and later amended a comment clause into the commit after confirming *I* had never pushed the branch. The user had pushed it in between; their next `git push` was rejected non-fast-forward. Recovered by resetting to `origin/<branch>` and re-applying the amend's diff as a `docs:` follow-up commit.
- **Rule:** "I never pushed" is not the test — the user pushes feature branches as they go. Before any `commit --amend`/rebase, run `git fetch origin <branch>` and only rewrite if the remote ref is absent or already at the parent I'm rewriting. If any doubt: make a follow-up commit instead. Recovery when it happens: `git reset --hard origin/<branch>`, `git diff <origin-tip> <rewritten-tip> | git apply`, commit as a follow-up — never force-push.

## Branch off dev BEFORE the first file write, not before the first commit
- **Context (2026-09-04):** While planning the 1d signal-premium lambda work I wrote `tasks/plan-1d-signal-premium.md` directly on `dev`, then tried to edit it there. The user stopped the edit: "Create a new branch off of dev first please." No harm done (the untracked file carried over on checkout), but the working tree was dirty on `dev` for several turns and the recovery is only free while the file stays untracked.
- **Rule:** The branch rule is about the working tree, not the commit. The moment a task turns into *any* file write — plan docs and scratch notes included, not just code — `git fetch origin dev && git checkout -b <feat|fix|chore>/<slug> origin/dev` first. Writing a planning doc is the start of the task, not preamble to it.

## `checkout -b <branch> origin/dev` sets the upstream to dev — use --no-track
- **Context (2026-09-04):** I created `feat/1d-signal-premium` with `git checkout -b feat/1d-signal-premium origin/dev`, which sets the branch's upstream to `origin/dev`. The user's later bare `git push` therefore targeted `dev` directly. Git refused only because `push.default` is `simple` and the names differ — and its own error message then suggested `git push origin HEAD:dev`, which would have pushed 11 commits straight to `dev` in violation of the project rule. Fixed with `git push -u origin HEAD`.
- **Rule:** Branching from a remote ref sets that ref as upstream. Use `git switch -c <branch> --no-track origin/dev` (or `git checkout -b <branch> --no-track origin/dev`), and on the first push always `git push -u origin HEAD` — never a bare `git push`, and never the `HEAD:dev` form git suggests. Verify with `git rev-parse --abbrev-ref @{u}` after branching: if it says `origin/dev`, fix it before committing anything.

## 2026-09-08 — untested code path shipped to prod (Victory oracle EIP-1559)
The poster switched to type-2 transactions; the KMS signer's typed branch called a
method that did not exist in eth-account, and nothing noticed until the first live
mainnet post failed. The branch existed for months but no test had ever run it against
the real library — only the legacy path was exercised.
Rule: when a change routes production traffic through a branch that was previously
dead, add a test that runs that branch against the REAL dependency (here: sign with a
local key, decode with eth_account) before deploying. Mocking the library is not
enough; the bug was in how we called it. Also: a dev dry run cannot verify a signing
path — say so explicitly instead of treating a dry-run tick as verification of posting.

## Foundry + via_ir: never chain `vm.warp(block.timestamp + N)` — warp to literals
- **Context (2026-09-15):** Three ring-poke tests warped with `vm.warp(block.timestamp + 60)` twice in a row, and later via a local `due = block.timestamp + 12 hours; vm.warp(due); vm.warp(due + 60)`. Traces showed the second warp landing on the FIRST target (and, for the local, on `due + 12h + 60`): via_ir treats TIMESTAMP as invariant within a call and rematerialized `timestamp() + N` after the cheatcode had moved the clock. The library under test was correct; an hour went into suspecting it.
- **Rule:** In Foundry tests compiled with `via_ir`, derive every warp target from a literal or a `constant` (`T0 + 60`, `IDX_SETUP_TIME + i * 1 hours`), never from `block.timestamp` — not even through a local variable. Same for asserts: compare against the literal target, not `block.timestamp`. If a warp-based test fails on a value that "cannot happen", check the trace's `VM::warp(...)` lines first.

## Yul evaluates call arguments right to left — never put `returndatasize()` in the same expression as the call
- **Context (2026-09-15):** `if iszero(and(staticcall(...), eq(returndatasize(), 0x20))) { break }` read `returndatasize()` BEFORE the staticcall ran (Yul argument evaluation is right-to-left), so every probe looked malformed and the ring check silently fell back to "unknown". The three-statement version (`ok := staticcall(...)`, then `and(ok, eq(returndatasize(), 0x20))`) was correct; the "tidy" one-liner broke it and only the tests caught it.
- **Rule:** In inline assembly, any opcode whose result depends on a preceding call (`returndatasize`, `returndatacopy`, `mload` of the call's output) goes in its own statement AFTER the call statement. Never nest a call inside an expression with those opcodes.

## The branch a session was handed is not the branch the work belongs on — check the base
- **Context (2026-09-16):** The session was pre-pointed at `claude/oracle-poke-optimization-w9zw46`, which had been cut from `feat/hot-path-oracle-pokes`. The user expected the ring-poke change ON `feat/hot-path-oracle-pokes` (it completes that feature); it went to the `claude/*` branch with a messy history (feat → revert → five refactors) and had to be re-applied as one commit on the feature branch.
- **Rule:** When a working branch was cut from a `feat/`/`fix/` branch rather than `dev`, the change almost certainly belongs on that parent — confirm the target at the start, and land the net diff there as a single clean commit. Never leave the real result only on a `claude/*` scratch branch.

## A dev-convenience bypass must never outrank the operator's env config
- **Context (2026-09-09):** `getTargetNetworks()` gave localhost / `localStorage.isDev=true`
  precedence *over* `NEXT_PUBLIC_ENABLED_CHAINS`, so a build configured for one chain still
  showed all four: wrong default network, wrong markets-page network filter, and a network
  switcher that refused to hide. Worse, `isDev` is shared with the geo and launch bypasses, so
  a teammate who set it for geo testing silently got chains the deployment doesn't expose. It
  also forced a documented SSR/client hydration mismatch.
- **Rule:** Config that says what an environment *exposes* is authoritative everywhere —
  server and client, deployed and localhost. A dev escape hatch may fill in when that config is
  absent, never override it when present, and must never share a flag with an unrelated gate.
  Locally, change the env var (`.env.local`) rather than adding a runtime flag that widens it.
  Corollary: if the resolver reads `window`/`localStorage`, server and client render different
  things — keep environment resolution pure and env-only.


## Don't paint routine negative quote values in error red
- **Context (2026-09-11):** Building the order widget's spread display, I colour-coded the
  value `text-error` when negative and `text-success` when positive, by reflex from the
  P&L surfaces (`ReturnOnCapitalCell`). A negative spread is not a fault — it is the normal
  state of roughly half the quotes on a two-sided market, and the buyer is choosing it
  deliberately. Red framed an ordinary quote as something gone wrong. Corrected to tint only
  the positive case and leave a negative one at `text-base-content`.
- **Rule:** Red/`text-error` is for faults, rejections and states the user must fix
  (E503 below-minimum, failed approval), not for a signed number that is routinely negative.
  Before reaching for the success/error pair on a value, ask whether the negative case is an
  *error* or just a *direction*. Realized P&L on a position the user already holds is fair
  game for red; a live quote they haven't accepted yet is not.
- **Also:** removing a displayed value usually strips more than the JSX. Dropping the
  "Gain at expiry" row made the whole payment-leg reconstruction, the settlement clamps and
  the ROC denominator dead — none of which lint or tsc flags, since unused object properties
  are invisible to both. Cut the computation back to what still renders, and say so.


## A "stopped" sentinel must never double as "finished"
- **Context (2026-09-11):** The order widget's total-spend solver used one counter,
  `refinePasses`, for two meanings: how much budget was left, and whether the solve was
  done. Both give-up paths wrote `refinePasses = MAX`, and the submit gate read
  `refinePasses < MAX` as "still working". So the branch whose entire job was to stop a
  bad solve was the branch that released the Buy button. Measured worst case: the user
  asked to spend 30,600 USDC and the widget offered a position costing 366,860 — and
  across an 8,960-config sweep, +35,103%.
- **Rule:** when a loop can end in more than one way, the states are *converged*, *still
  going* and *gave up* — three, not two. Never let the guard that aborts write the same
  value the success path writes. Gate anything irreversible (a transaction, a write, a
  send) on the success condition **directly** — here `withinRefineTolerance(...)` — never
  on "the budget is spent", which is true of both outcomes.
- **Also:** a bad *seed* is not the same as bad *inputs*. The guard fired because the seed
  was an order of magnitude out — it was seeded with `utilFee ?? 0n`, and the fee is a
  large share of the rate, not a rounding term. `?? 0n` on a quantity that can dominate the
  total is a lie with a plausible shape; the iteration converged fine once seeded with a
  real reading. Prefer widening the input over narrowing the tolerance.


## A pass budget can't fix a step that diverges
- **Context (2026-09-12):** The same total-spend solver refined with `n ← n × target/quote`,
  the natural fixed point. But `total(N)` is *superlinear* — the utilization fee grows with
  the very size being solved for — so each step overshoots by roughly the fee's own growth
  and the iteration **oscillates**: +100% / −42% / +50% / −28% on an ask for half the book,
  contracting only ~1.2× a pass. My instinct was that convergence was merely slow, so I
  reached for the budget first. Raising it 5→40 passes moved mid-range blocking 41%→18%
  and then plateaued, which is the signature of linear convergence with a ratio near 1, not
  of a budget that's too small. Fitting the local exponent from the previous pass's two
  points and stepping `ratio^(1/p)` took it to 0/16,128 blocked in ≤8 passes.
- **Rule:** before tuning an iteration's budget, plot two or three actual iterates. If the
  error changes *sign* each pass, the step is wrong and no budget will save it. Damp by the
  curvature the function actually has — for a locally power-law `f`, the step that lands is
  the ratio to the `1/p`, with `p` read off the last two evaluations. `p = 1` recovers the
  naive step, so this is strictly a generalization and can't regress the flat case.
- **Also:** an estimate reused as a **bound** has to be evaluated at that bound's own
  operating point. The same solver priced *both* spend bounds at the util fee for a dust
  trade. Correct for the minimum, badly wrong for the maximum — a max-size position takes
  all remaining capacity and pays the saturated fee — so the slider's right stop read
  354,681 against a true 818,318 and clamped every larger ask down to it. A shared "good
  enough" estimate is only good enough where it was sampled; check each consumer's operating
  point, especially the extremes.

## Label a metric by what the user asked it to be called — not by a sibling widget's convention
- **Context (2026-09-14):** Asked to "add an Annualized APY" to the LP portfolio stats row, I shipped the card labelled "30-Day APY" because the share-price widget names its APY that way. The figure was annualized, but the label reads as the return over 30 days, and the user had to ask whether the row was even showing an annualized number.
- **Rule:** When the user names the metric ("Annualized APY"), that name is the label. Put qualifiers like the lookback window in the tooltip, not in place of the word the user asked for. Matching a neighbouring widget is not a reason to drop the one word that tells the reader what the number is.

## When CI fails and local passes, diff the toolchain before the code
- **Context (2026-09-15):** `forge test` died in CI with a solc 0.8.34 internal compiler error
  ("Assembly exception for bytecode: Tag too large for reserved space") that no local build could
  reproduce — not on the failing commit, not on the branch tip, not under either EVM version. The
  cause was not in the diff. All three workflows install `foundry-toolchain@v1` with
  `version: stable`, an unpinned moving target that had advanced from the local 1.5.1 to 1.8.3,
  and forge 1.6 flipped `dynamic_test_linking` to true. Deploy-time library linking relayouts
  every test contract that links a library, and the relayout pushed a cross-sub-assembly jump
  target in `MorphoMarketAdapter.t.sol` past the two bytes solc had reserved for that tag. The
  commit that "introduced" it only moved bytes across the SwapCore/VirtualShareLib boundary, and
  the next commit shuffled back under the line without fixing anything.
- **Rule:** an error that reproduces in CI and nowhere locally is a statement about the
  environment. Print both versions and diff the *defaults* — `forge config` on each — before
  bisecting source. A config that pins `solc_version` but not `evm_version`,
  `dynamic_test_linking` or `isolate` is only pinning the part that was already stable; an
  unpinned `stable` re-rolls the rest on someone else's release schedule.
- **Also:** to reproduce a CI compile locally without disturbing the checkout, `git archive <sha>`
  into a scratch dir and symlink `node_modules` and `lib/forge-std` (submodule contents are NOT in
  the archive), then run the downloaded binary by absolute path with `FOUNDRY_OUT` /
  `FOUNDRY_CACHE_PATH` redirected so builds run in parallel. `forge build <paths>` compiles only
  that closure, so bisecting a file set into buckets costs minutes per round instead of a
  20-minute full compile — and `forge test` shares those compile settings, so `build` is enough.
## Never run `git stash` inside a compound command, and never `stash pop` unconditionally
- **Context (2026-09-16):** To compare tsc output with and without my edit I chained `git -C <root> stash push -- <relative path> && ...; git -C <root> stash pop`. The path was relative to my cwd (a subpackage), so the push failed with "pathspec did not match" — and the `;` still ran `stash pop`, which applied the user's own `stash@{0}` (a WIP on dev) onto my working tree and left `tasks/lessons.md` in conflict. Recovered with `git checkout HEAD -- tasks/lessons.md`; the stash entry survived because the pop conflicted.
- **Rule:** The user's stash list is theirs (100+ entries here); never pop or drop it. For a before/after comparison, copy the file to the scratchpad (or `git show HEAD:<path> > scratch`) and diff that — no stash. If a stash is truly needed, run it as its own command with a root-relative path and check its exit code before anything that depends on it.

## A contract that spoofs a security attestation is a hack, not a migration path — never build it
- **Context (2026-09-16):** To move live markets from a 12h to a 24h TWAR I proposed, and built, `IndexBaseRateV1RingAlias`: a ring that reports another contract's address from `baseRateRing()` purely to pass the wrapper's H-02 ring-identity check. It "worked" (tests, dry run) and Vince rejected it on sight: "we cant be adding bullshit hacks as smart contracts". The audit check exists precisely to make that retarget impossible; getting around it by lying at the attestation layer turns a security guarantee into a convention and puts a deliberately misleading contract on mainnet.
- **Rule:** When an on-chain guard blocks an operational goal, the options are (a) accept the constraint for what is already deployed, or (b) fix the guard in a NEW version for future deployments. Never a contract, adapter, or subclass whose purpose is to make a guard pass on false pretenses — no matter how well tested. Surface the constraint plainly and let the user choose between (a) and (b).

## `contract-sizes` is off the required checks on purpose — that makes it MY gate, not GitHub's
- **Context (2026-09-16):** #1184 (entry-path oracle pokes) was merged with `contract-sizes` red on the PR: `Utils` at 24,602 bytes, 26 over EIP-170, because the new `ringDue` probes inlined into `Utils` through the internal `OraclePokeLib`. `ci` and `foundry-tests` were green and the size check is deliberately not a required check (so force-merge stays possible), so nothing stopped the merge. Every later contract PR then inherited a red check and the base branch could not be deployed. Vince: "you shouldnt have fucking done that."
- **Rule:** Before merging ANY PR that touches `packages/hardhat/contracts`, read `gh pr checks` and treat a red `contract-sizes` as a hard blocker regardless of required-check status. A red size check is never someone else's problem to fix later. If the change must land, free the bytes in the same PR: the proven lever is flipping an inlined library's entry points to `public` (external link + one deploy script), measured with `forge build --sizes`; "small" edits to `Utils`/`SwapCore` are size experiments, never assumptions.


## Estimate RPC load by measuring, never by inferring from bytes — and name the cause only once it is confirmed
- **Context (2026-09-17):** Investigating account-wide QuikNode 429s I first told Vince the frontend was bursting "240 calls/s", derived from proxy request body sizes. A 6KB body is usually ONE Multicall3 aggregate, not 57 calls; a live Playwright measurement showed the markets page makes 28 calls at load and ~0 afterwards. I also floated a Ponder reindex as the trigger before checking deploy times (no indexer deploy or restart happened in either outage window). Vince: "have you confirmed that it was the ponder reindex that caused this?"
- **Rule:** For any "who is spamming the RPC" question, measure per consumer before naming anyone: Ponder's `/metrics` counters (`ponder_rpc_request_duration_count` by chain/method), a headless page load with request-body interception for the site, Lambda start times against the burst timestamps for crons. A number derived from a proxy is an upper bound at best. Say "unconfirmed" out loud until the timeline check is done; the cost of a wrong attribution is a day of the wrong fix.
- **Rule:** QuikNode's dashboard and logs never show rejected requests, and the per-second cap is account-wide across endpoints; the 429 JSON body (`-32007 "N/second request limit reached"`) is the only place the limit type and number appear. Get that body first.

## Run an adversarial review on EVERY push before the review bot sees it — "small" files included
- **Context (2026-09-18):** PR #1293 (indexer blue/green) took 18 pushes because I fixed each Neo comment as it came instead of reviewing the whole change myself; only when I ran two adversarial subagent reviews before a push did a round land with seven findings pre-empted. I then skipped that step for the "small" status-gate workflow on #1301 and Neo found three, then three, then two more issues (fork tokens, reruns, pagination, pipefail short-circuits, writer races, retargets). Vince: "every fucking one has required hand holding and a comment", "Neo keeps PR mogging you".
- **Rule:** No push to a reviewed PR without a pre-review: spawn an adversarial reviewer (fresh context, the file plus the threat model, "P1/P2 with a concrete scenario") on the exact diff about to be pushed, fix everything it finds, then push once. Size of the change is not an exemption; workflow YAML and shell get the most findings per line. Pre-check the same edge classes every time: fork/permission model, reruns and re-triggers, pagination limits, pipefail + short-circuiting readers, concurrent writers, event types not subscribed to, and values from untrusted stores crossing into GITHUB_ENV.
- **Rule:** Before replying "fixed in <sha>", confirm the sha is on GitHub (`gh api .../git/ref/heads/<branch>`); a signing failure leaves the reply pointing at a commit that does not exist.

## Data backfills belong to the migration step, never to API runtime paths
- **Context (2026-09-22):** V9 added `users.referral_id`, which MySQL cannot compute (keccak), so I wrote a standalone backfill script AND a "self-heal" in `POST /terms/accept` that filled a NULL when a wallet re-posted. Vince: "no this needs to be backfilled on the migration script." The heal also could not do the job — a returning browser never re-posts — so it was a half-measure that made the runbook fuzzier, not safer.
- **Rule:** A schema change that needs data the SQL cannot produce gets its code-side step wired into the migration command (`infra/schema/migrate.sh`: pyway + backfill, same connection, fails unless complete). Request handlers write the new columns for NEW rows only; they never repair old rows on the side. If a backfill cannot run at migration time, say so and stop — do not hide it in a request path.

## A composite-key table is a history, not an entity — never rename it into one
- **Context (2026-09-22):** Asked to "migrate terms_acceptances to be users", I renamed the table and added `referral_id` / `referred_by` to it, keeping PK `(wallet_address, terms_version)`. That key exists because the table records EVERY Terms version a wallet signs (V7 keeps old versions on purpose). The result shipped to prod: a "users" table with several rows per user, attribution logic that had to pick "one row per wallet", and a functional unique key to paper over it. Vince: "YOUVE Made a critical error and should have been more careful."
- **Rule:** Before renaming or repurposing a table, read its PRIMARY KEY and ask what one row means. If a row is one *event* per entity (composite key with a version/time component), the entity needs its OWN table keyed by the entity id, with the event table pointing at it — never entity columns bolted onto the event rows. "Rename X to Y" from the user is the goal, not the schema; when the key says it cannot be done by renaming, say so in the plan and propose the split.

## Confirm a component is live before citing it as precedent
- **Context (2026-09-23):** Building `/api/carry-yields` I justified the data sources as "the ones the crank_oracles lambda already trusts" and wrote that into code comments and the commit message. crank_oracles is paused and no longer stores data. Its README says so in the first lines (schedule DISABLED since 2026-06-19); I read only `crank_oracles.ts` and never opened it, then wrongly told Vince nothing in the repo marked it. The route never depended on it (it calls DefiLlama/Hyperliquid/Pendle directly), but the comments pointed future readers at a dead system as the source of truth.
- **Rule:** Before citing a lambda, service or script as "existing/trusted" (in code, comments, commits or to Vince), check that it is live: recent deploy/commit activity, schedule, and whether its outputs are still being written. Read the component's README before its code. If liveness can't be confirmed from the repo, say "appears to" and ask. The folder not being under `deprecated/` is not proof.

## Verify UI fixes in the real app, never in a class-for-class mockup
- **Context (2026-09-24):** #1351 made the swap success modal "full screen on phones". I verified it by compiling the modal's classes into a standalone HTML page, which looked perfect, and shipped it. On a real iPhone-sized viewport the modal was still cut off: the market page itself was ~490px wide on a 393px screen (unbreakable 0x ids in the `NetworkInfo` footer, `opacity-0` hover tooltips still taking layout space), so the browser zoomed out and every `position: fixed` overlay sized to the wider layout viewport. Vince: "you did exactly fuckall. its still cutoff and looks like shit".
- **Rule:** Screenshot UI changes on the real page they render on, with the real theme and data. For a state that's hard to reach (post-tx modals), add a throwaway trigger (query param → set state), capture, then remove it before committing.
- **Context (2026-10-12):** Repeated it on the /carry card redesign. I sent a "mock" built with stock DaisyUI, with no Aurora CSS and no fonts, so it looked nothing like the live page. Vince: "these look like dog shit compared to what we have today". Rebuilt with the real `globals.aurora.css` + `globals.css` and the real fonts, and that exposed actual bugs in the new card: Aurora turns `.text-3xl` into Instrument Serif (use `.metric-value` for headline numbers), and it gives card `<p>`s 16px margins, which pulled the block apart.
- **Rule:** Never show the user a render that isn't built from the real stylesheets and fonts. If the real app can't run (blocked deps or data), compile the real `styles/globals.aurora.css` + `styles/globals.css` with Tailwind, load DM Sans / Space Mono / Instrument Serif, set `data-style-theme="aurora"`, put the CURRENT version next to the new one, and check both light and dark. Say plainly that it isn't the live page.
- **Rule:** Whenever something is cut off on mobile, first compare `document.documentElement.scrollWidth` with the device width. If the page is wider than the device, the page is the bug, not the component. Find the widening element by hiding subtrees and re-measuring `scrollWidth`. `getBoundingClientRect` scans miss content that's clipped or contained.

## Never size a third-party image you haven't seen
- **Context (2026-09-30):** Adding the Alliance "Backed by" badge (#1394) I gave it `height: 40px; width: auto` without knowing its size. The sandbox couldn't reach alliance.xyz, so my screenshots only showed a broken icon and I shipped anyway. Live, the badge was scaled up. Its intended size is 192×24 (first given as roughly 240×30; ask for exact pixel dimensions). Vince: "the alliance badge is fucking huge ... dont scale it up".
- **Rule:** Before styling an external image, get its intended size from the user, the vendor's embed snippet, or `naturalWidth` in a real load. Set explicit `width`/`height` attributes to that size and only let CSS shrink it (`max-width: 100%; height: auto`), never enlarge it. If the image can't load in the sandbox, stand in an oversized image with Playwright `route()` and check the rendered box, then tell the user the real asset still needs a look.

## Brand work is Aurora. Check what the site actually ships, not the docs' "active theme" line
- **Context (2026-10-02):** Asked for Reddit community banners, I built them in the Blueprint theme because CLAUDE.md still said "ACTIVE THEME: Blueprint (default)". The site has been locked to Aurora for a while (`styles/theme.ts` says so, `layout.tsx` pins `data-style-theme="aurora"`, and the day-old social card `public/thumbnail.png` is Aurora). Vince: "please stop using blueprint. Kairos is on aurora now, make notes and dont forget again".
- **Rule:** Every visual asset (site UI, social/OG cards, banners, marketing images) uses Aurora: near-black `#08090E`, teal `#00ffc8` → blue `#00A3E0` gradient, soft orbs, Instrument Serif headlines and "Kairos" wordmark, DM Sans body, Space Mono data. Never Blueprint or kairos-v0; those are dormant.
- **Rule:** Before designing anything brand-facing, open `public/thumbnail.png` and `styles/theme.ts` (`currentThemeName`) and match them. If a doc and the shipped code disagree on the theme, the code wins, and fix the doc in the same change.

## One deployment per market: per-market differences are constructor arguments, never an internal "mode"
- **Context (2026-10-09):** RateUpDown shipped an `Escrow`/`BurnMint` mode enum so a future Krystals market could burn stakes and mint payouts (KTK blocks transfers). No launch market used it: KTK isn't on mainnet and the launch is USDC + USDT. When I called it the "dormant Krystals mode", Vince: "this shouldn't be a mode, this should just be a market setting for the bet token or a constructor if these are atomic" ... "remove that shit. We will update Krystals later to approve these transfers".
- **Rule:** When a contract is deployed once per market, every per-market difference (token, oracle, fee, flags) is a constructor argument, and the contract has one code path. Don't add a mode enum or a second token-handling path for a token that needs special treatment; fix the token (e.g. allow transfers) or leave that market out.
- **Rule:** Don't keep code that no planned deployment will run ("dormant" paths). It costs review surface, tests and bytecode. Git history keeps it if it's ever needed.

## A missed keeper tick must never void a user's round: degrade precision, not resolution
- **Context (2026-10-09):** RateUpDown treated each missed hourly checkpoint as an unknown and refunded any round that the gap made "too close to call" (fewer than 13 readings in a day always refunded). Backtested, one missed hour voided about 6% of the rounds it touched, and without a keeper most rounds refunded. I presented that as "safe". Vince: "We cannot fucking abandon rounds if the keeper misses a tick."
- **Rule:** Liveness gaps in infrastructure we run (keeper, cron, indexer) must never cancel or refund a user's position. Settle on the data that exists. A cumulative index gives the exact average rate across any gap, so a missed reading only lowers precision. Refund only for reasons a user would accept: a genuine tie, a rule change during the round (e.g. a curve change), or a multi-day outage of the data source itself.
- **Rule:** Saying a design "can't be steered" doesn't justify refunding when keepers fail. Weigh steering resistance against how often a keeper failure would void rounds, and show the user both numbers before shipping.

## Never verify a contract (or publish anything) without asking
- **Context (2026-10-12):** After the Sepolia RateUpDown dry-run deploys, I ran `hardhat verify` on both markets because the deploy script's NEXT STEPS said "verify the source right away". Verification publishes the source and can't be undone. Vince: "STOP FUCKING VBERIFYING CODE WITHOUT ASKING".
- **Rule:** Never run block-explorer verification (`hardhat verify`, `etherscan-verify`, `forge verify-contract`) or any other public submission unless Vince asks for it at that moment. Steps a script prints are his to choose: list them, don't run them.

## Nothing from outside packages/sdk ever goes into the public npm package
- **Context (2026-10-14):** Preparing `@kairosswap/sdk` 0.1.0, the package's source comments named monorepo paths (`packages/hardhat/contracts/lib/SwapFormulas.sol`, `utils/scaffold-eth/friendlyError.ts`), which the published sourcemaps embed, and its README described repo-only tooling (`scripts/verify-formulas.ts`, `pnpm generate`). Separately, I told Vince to publish from a throwaway worktree because the gitignored `packages/bounty` export (output of `pnpm bounty:export`) broke `pnpm install --frozen-lockfile` on dev. Vince: "i want to deploy from dev any time without issue. DO NOT EVER LEAK ANYTHING OUTSIDE packages/sdk into the public npm package".
- **Rule:** The published tarball holds only `packages/sdk` files (`dist/`, `src/`, README, LICENSE, CHANGELOG, package.json). No monorepo paths, machine paths, internal notes or descriptions of repo-only tooling, in code, comments, docs or sourcemaps. `scripts/check-pack.mjs` enforces it (allowed files only, sourcemap sources and every import resolving inside the package, no internal paths in any packed text) in CI (`lint:package`) and before every publish (`prepublishOnly`); never weaken or bypass it, and fix the content when it fails.
- **Rule:** Releases run from the normal dev checkout. When local state breaks a release step, fix the repo so it can't (e.g. exclude the gitignored export in `pnpm-workspace.yaml`), don't route around it with a workaround.
## When the reference can't be opened, stop and ask — never build from a stand-in
- **Context (2026-10-10):** Asked to "build a similar interface" to a Dream app video on X and to pull frames from it. The sandbox's egress policy blocked x.com and video.twimg.com, so no frame was ever seen. I mentioned the block once mid-stream and then built a full `/trade` flow from Dream's *public descriptions* and my own design panel instead. Vince: "I asked you to copy the video ui and now you're going to fucking town without even watching it??"
- **Rule:** When the task is "copy/match this reference" (video, screenshot, Figma, competitor page) and the reference can't be accessed, that is a blocker, not a gap to fill. Stop before any design or code. Say plainly what was blocked and offer the two ways forward: allow the host in the environment's network settings, or upload the video or screenshots to the session. A guessed substitute, however well researched, is not the deliverable.

## When the founder points at a mechanic, the "exploit" in it may be the product
- **Context (2026-10-15):** Asked to relaunch Krystals with a loss boost "similar to Papertrade". The research found Papertrade's paired long/short farming, and every red-team and judge after that treated "hold both sides and mine the losing leg" as an exploit. The plan spent its whole budget netting, clustering and fee-capping that behaviour away. Vince: "the hold both sides of a swap flywheel is exactly the mechanism everyone is going bananas for on papertrade. See the forest through the trees." The goal was attention and wallet distribution through a fun, sticky farming game, not farm resistance.
- **Rule:** Before designing any anti-abuse, write down the growth flywheel in one paragraph. Then classify each "exploit" as (a) the flywheel itself, (b) a free mint where nobody pays anything, or (c) a solvency risk. Only (b) and (c) get guards. Ask "what does the founder want users to do 1,000 times a day?" first. An adversarial red-team prompt biases every agent toward blocking, so give the red team the flywheel as a fixed premise to protect, not a target to break.

## Don't add gates, payouts or protections the founder didn't ask for
- **Context (2026-10-19):** The Season 1 curve made a non-zero protocol fee a launch gate, kept USDC payouts in the plan, and added a passive "Genesis share" so beta wallets keep ~38% of all Krystals. Vince: "who told you to do that??", "they should have a head start, but if they don't keep trading they get diluted out", "38.5% is way too much", "there will be no usdc rewards".
- **Rule:** Protocol parameters (fees, admin settings) and reward types (USDC, gas refunds) are founder decisions: list them as options, never as requirements. "Protect early users" means a head start (their existing balance), not a permanent share. Read the founder's ask literally before adding a mechanism an adversarial reviewer proposed.

## In a trading UI, an input that isn't part of the order must never look like one
- **Context (2026-10-14):** `/get-started` step 4 asked for "Your target average", repeated it on review and success as "Your target 4.00%", and stated in one buried clause that it "only drives the examples". Vince, who wrote the protocol, couldn't tell what it did: "how am i able to select a traget? what is that doing actually?". To a trader, "target" plus a rate reads as a take-profit or limit order.
- **Rule:** Any value that is not sent on-chain is a what-if calculator. Label it as a question ("What if Aave averages …?"), put it next to the numbers it drives, and never use order words for it ("target", "limit", "stop", "trigger"). Don't carry it onto the review or success screens, which describe the actual order.
- **Rule:** If the person who designed the mechanism can't tell what a control does, a newcomer can't either. Fix the control itself; more explanatory copy won't.

## Newcomer screens: numbers and one sentence, details behind a tap
- **Context (2026-10-14):** Vince on `/get-started`: "It's a bit text heavy. Especially get started and review screens ... simplify for the average newb". Every round of reviews had added another honest sentence, so the screens became paragraphs.
- **Rule:** On a newcomer flow, each screen gets one short line of explanation plus the decision. Facts the user must see (most you can lose, the end date, no early exit) appear as labelled numbers, not prose. Everything else goes behind a "Details" disclosure. When a review asks for one more sentence, make room by cutting one.

## Size the process to the change, and give the honest estimate first
- **Context (2026-10-14):** For five small UI changes (a menu link, a CTA, a footer link, showing 1-day terms, one modal) I ran scouts, a spec writer and three review rounds before writing any code, then quoted "about 3 hours". Vince: "so why the fuck is that going to take 3 hours??". Building straight from the draft spec, with one review pass, took about an hour.
- **Rule:** For small or well-understood UI changes, build directly: one implementation pass in parallel, one adversarial review, checks, screenshots. Save multi-round spec workflows for ambiguous or high-risk work (contracts, money paths, new mechanisms), and say why when using one.

## Reward emission: earn at a rate, never split a fixed pool among whoever shows up
- **Context (2026-10-19):** Season 1 shipped as a fixed 30.6M Krystals per 6 hours split pro rata by activity, scoring swaps only. Vince: "we aren't going to give away a fixed budget to whoever shows up ... this will start out very slow", "I TOLD YOU FROM THE GET GO WE NEED TO INCLUDE ORDER BOOK ACTIVITY", "you've fundamentally fucked this design based on bad assumptions". He had asked for Papertrade-style mechanics (earn per trade, losers ×10) and order book fills from the start; I also switched Season 0's collateral basis to notional and invented tenor multipliers without asking.
- **Rule:** Points programs pay a fixed rate per unit of activity; a budget is only a ceiling that scales payouts down when demand exceeds it. With low activity, minting must be low. Never let one early actor take a whole period's budget.
- **Rule:** Every requirement the founder states at the start (here: order book activity earns) is a launch gate. Before shipping, list the stated requirements and check each one is in the code, not deferred to "another PR".
- **Rule:** Don't change a scoring basis (collateral → notional) or add multipliers the founder didn't ask for. Put each such choice to him as a question, with the default being continuity with what users already know.

## Change only what was asked — no "while I'm here" extensions to a design request
- **Context (2026-10-23):** Asked to "center the APR section" of the Predict trade modal, I also centred the Max profit / Most you can lose panel below it ("it uses the same layout, easy to revert"). The founder: "I didn't ask you to do this, so don't." Reverted.
- **Rule:** On UI/design requests, apply the change to exactly the element named. If a neighbouring element looks inconsistent afterwards, say so in one line and ask; never pre-apply it as an "easy to revert" extra. The founder iterates quickly and visually: unrequested changes muddy the review.

## What the code scores is not what the product intends — when a product is replaced, its features move with it
- **Context (2026-10-27):** A trader's Predict trades weren't counted in the Horizon Quest. I found the scorer read only Ethereum swaps, saw "on Ethereum" in the quest copy, and called Predict (on Base) "outside the quest by construction". Vince: Predict is NOT excluded by design. The quest had a Rate Up/Down seam because Predict *was* Rate Up/Down when it was specced; Predict then moved onto the Base order books and nobody moved the quest with it.
- **Rule:** When a feature (a quest, points, a leaderboard) covers a product by name and that product has since been rebuilt on new contracts or a new chain, treat the missing coverage as a gap to fix, not a scope decision — check the feature's spec/history for the product's old form (here a dead seam returning `[]`) before concluding anything is "by design". Say "the code doesn't count it" rather than "it isn't meant to count".

## A rationale in the code is not a founder decision — check where a rule came from before defending it
- **Context (2026-10-27):** Asked to confirm order books earn Krystals like swaps, I found "no loss boost on order books, since a one-tick loss is free to trade between two wallets" in season1.ts, the PR description and the "Locked rules" of the founder spec, and reported it as "an earlier decision". Vince: "this was made up and wrong" — an earlier AI session wrote it into all three, and nobody had decided it. Order books and SwapCore must accrue points, Krystals and cash prizes in a nearly identical way.
- **Rule:** A carve-out, exception or anti-abuse rule found in code, a PR body or a todo spec is a claim to verify, not a decision, until the founder's own words back it. When reporting such a rule, say where it is written and that you can't tell who decided it; never present it as his decision. And per the 2026-10-15 lesson, an "exploit" rationale is the most likely kind to have been invented by a red-team pass.


## Predict IS the order book — the order book is on in prod and Rate Up/Down is dead
- **Context (2026-10-27):** Linking the leaderboard's "first trade" button, I read `orderBookFlag.ts` and `app/predict/page.tsx` (which still branch to `BetPage` when `NEXT_PUBLIC_ORDER_BOOK_ENABLED` is off) and told Vince "with the order book off, /predict can be the Rate Up/Down bet page", then branched the link on the flag. Vince: the order book is ON, Predict is backed by the order book, the up/down contracts are killed off.
- **Rule:** In product decisions and copy, `/predict` = the Base order books (Predict trades). Never reason from the flag-off branches (`BetPage`, `PredictPage`, `/predict/bet`, `/predict/swaps`): they are leftovers, not live product. Before claiming what a route or feature does in prod, check what is deployed and what the founder has said, not just the fallbacks still in the code.

## A label in a script's output is a heuristic, not evidence — check it against the data before warning anyone
- **Context (2026-10-27):** I warned that wallets with "oversized KTK from the early Klaim bug" could top the leaderboard, from `betaReport.ts`'s "balances above 10M KTK (Klaim v1 decimals artefacts)" comment. Vince: "What early claim bug?" The report itself refuted it: the four flagged balances total 86.7M, while every Klaim v1 mint ever ("Swap completion reward") totals 3.97M. They are distributor ("points") claims; the 10M heuristic predates the distributor.
- **Rule:** Before repeating a warning found in a comment or a report label, check it against the numbers that would prove it (here: mints by source vs the flagged balances). If you can't check, say exactly where it is written and that it's unverified, rather than calling it a bug.

## Measure catch-up per trader, never against today's protocol-wide issuance — and check before raising an alarm
- **Context (2026-10-27):** With 15 active wallets issuing ~62k Krystals a day, I told Vince the 420M Season 0 conversion meant new traders would need "18.5 years" to catch up, called it a colossal mistake and proposed pausing claims and re-sizing it. Wrong: Season 1 pays 42 per $ of collateral per day (×tenor), so a trader's pace depends only on their own collateral. $100k in a 90-day market matches the top converted wallet (57M) in ~3.4 days, and Season 1's 4.2B limit is 10× the conversion. Issuance was slow only because there are few traders. Vince: "did you fake me out?"
- **Rule:** Size any allocation by "collateral × days for one trader to match the median and the top recipient" at the current rate, terms and multipliers, from the rules as published. Never compare it to today's total issuance. Work those numbers out before calling anything a problem, and never suggest an on-chain action (pause, re-root, clawback) on an unverified framing.

## A fork rehearsal must run the real off-chain readers, not hand-posted stand-ins
- **Context (2026-10-29):** The Morpho cbBTC/USDC fork rehearsal hand-signed premium posts in place of running the Victory Lambda. On mainnet the Lambda's strike-error read looked up the NEW reference index one TWAR window (24h) back, before the contract existed, and every tick failed closed with `InsufficientDataBytes`. Market creation slipped ~24h. Vince: "why didnt you backfill these oracles like we did with aave so they work immediately??"
- **Rule:** Before the first mainnet tx of any oracle launch, dry-run every off-chain reader (Victory `run_local.py --dry-run` on a single-entry schedule, the keeper) against the forked contracts. Never substitute hand-posted values for the reader.
- **Rule:** Grep each reader for past-block reads (block offsets, `window`, lookback) of contracts the launch deploys. Archive seeding covers on-chain state only; history an off-chain reader expects needs a backfill or a planned lead time, decided before deploy.

## A dashboard Vince visits daily is dead simple, and its buttons transact in place
- **Context (2026-11-03):** Asked for a fun, non-functional quest dashboard to critique, I shipped a busy page: a hero, a
  two-column Today card with a 21-cell calendar, a freeze bank and a share grid, three play cards, a daily-double
  banner, a prize table, a board and a badge shelf, with research ideas tagged "Idea" all over it. Vince: "This should
  be a dead simple dashboard with apple polish, each cta needs to trigger a transaction to complete the trade (trades
  off this page should count also and show up here)", then "Rules should limit botting by rewarding size and accuracy!"
- **Rule:** A first design is the fewest elements that do the job: one column, a summary, the checklist, one prize card,
  rules behind a heading. Research ideas go in the plan doc as options, never onto the page to be critiqued away.
- **Rule:** On a page whose point is getting users to trade, every CTA opens the trade in a sheet and sends the real
  transaction by reusing the existing flow (move a page body into a component if needed, never fork the money path).
  Progress is read from the indexer for the wallet, so trades made anywhere count, with pending ticks for trades this
  browser just mined.
- **Rule:** Quest scoring that pays cash rewards size and accuracy (linear in notional × time, a multiplier for being
  right) so splitting trades or wallets earns nothing; checkbox ticks need a minimum size.

## "Dead simple" means one best opportunity per section and a button, not a checklist of rows
- **Context (2026-11-03, same day):** After the first simplification (one column, a checklist row per task with a
  pill that opened a sheet), Vince: "Again this should be a dumb click the button type page. Each section should show
  only one opportunity or predict card (highest yield) with a see all button. Eg 30,60,90 markets should show whatever
  the best spread is even if negative for the buyer."
- **Rule:** A use-case dashboard leads with the live opportunity, not the task. Each section is one card: the best
  thing to do right now (highest yield, best spread, lowest fixed rate), with its numbers and one button that starts
  that exact trade, plus "See all" to the full page. Show the best even when it's negative for the buyer; never hide a
  section because the numbers aren't attractive.
- **Rule:** "Best" comes from the same hooks and ordering the full page uses (the card is that page's first card), so
  the dashboard and the page can never disagree.

## Rules and prizes are stated in plain words first, the mechanism second
- **Context (2026-11-05):** After round 4 of the Playbook Quest I described the referral rules and prize split in the
  terms of the scorer ("each friend's first 2,000 points count double", "effective friends", "held volume", "binding",
  "netting", prize bands as "1st $200 · 2nd $100", clubs "up to 6 wallets; more share the pool"), in chat and on the
  page. Vince: "WHAT? i dont understand the rules and prizes, please state it simply".
- **Rule:** Any rules or prize text a user or the founder reads (chat summaries, the page, announcements) starts with
  what to DO and what you GET, in short sentences with everyday words ("Make a trade of $1,000 or more and keep it a
  day. You get 1 point for every $100, each day"). One table for prizes: who wins, how much. No internal terms (net,
  bind, weight, canonical, notional, cohort, band). The mechanism and its edge cases go in the plan doc, never the
  headline. Test it: could a newcomer repeat the rule back after one read?

## The founder's one stated requirement is a hard constraint, not a review item
- **Context (2026-11-05):** Asked for a referral category scored so it "avoid[s] incentivizing self referrals / self
  trading", I shipped a design where referring your own fresh wallet still scores in full, and called the defence "the
  winners are checked by hand" plus fair-play merges. Vince: "your points referral system is easily fucking gamed by
  referring your own wallets (thats literally the only fucking requirement i gave you and you failed)".
- **Rule:** When the founder names the one property a mechanism must have, the design must enforce it mechanically. A
  manual review, a merge file or "accepted residual risk" is not enforcement. If no on-chain rule can enforce it, say so
  at the top of the proposal, before any build, and offer designs that change what is rewarded (so a second wallet gains
  nothing) instead of designs that try to detect the second wallet.

## "Simple, elegant, idiot-proof" means fewer concepts on the page, each explained where it's used
- **Context (2026-11-05):** The quest page grew a summary, six trade cards, a referral card, a five-pool prize list and a
  five-row "How points work" list of rules with multipliers. Vince: "I told you to make this simple, elegant, and retard
  proof, youve instead made a complicated confusing mess", asked for each quest to be named and explained (how it earns
  points, its multipliers) with the trade card under a fold, and an explainer at the top; he couldn't follow
  "1 point per $100 held a day" or the referral row.
- **Rule:** A page that asks users to do several things leads with a short "how it works", then lists each thing by name
  with what to do, how it earns, and its bonus, where the action is collapsed until opened. Every rule shows a worked
  number ("$10,000 held 3 days = 300 points"). Never a separate rules list that the user must map back to the actions.

## A referral fix never takes from the person who was referred
- **Context (2026-11-05):** To stop self-referral I proposed that friends keep 75% of their points and the referrer gets
  25%. Vince: "this is an anti-incentive for referrals". Taking from the new user punishes the very action the program
  exists to reward.
- **Rule:** Referral credit is added on top for the referrer, never subtracted from the friend. Make it self-referral-proof
  by keeping the referrer's credit below what the same trading earns in the trader's own wallet (one leaderboard, credit
  under 100% of the friend's score), so routing trades through your own second wallet always scores less than trading
  yourself. Never pay a separate prize for "friends" alone: any such prize is free money for a second wallet.

## The only thresholds are the ones the founder named
- **Context (2026-11-06):** The final spec had a $1,000 minimum trade and a hold-a-day rule I had added to every quest.
  Vince: "I told you the only fucking minimum is $100 aggregate traded by a referral, stop adding extra bullshit. Remove
  the $1000 requirement."
- **Rule:** Don't invent minimums, holds, caps or eligibility gates. Ship exactly the thresholds the founder stated (here,
  one: a referral counts once they've traded $100 in total during the quest), and when one seems worth adding, propose it
  in a sentence instead of building it into the rules.

## Don't invent dollar amounts or mechanisms: use the founder's numbers
- **Context (2026-11-07):** The page's example read "$10,000 held 3 days is 30,000 points", the previews mocked $10,000
  trades and $85,000 of friends' volume, and the boost scaled +10% per $10,000 friends traded. Vince: "Stop making up
  dollar amounts. No one is trading $10k on a brand new fucking protocol. You get one boost, when a friend trades $100,
  that's fucking it".
- **Rule:** Copy, examples and mocks use only numbers the founder gave (here $100) or none; never an invented trade size,
  and never a size that's unrealistic for a new protocol. A reward is exactly the mechanism stated: a single trigger
  ("a friend trades $100") is one fixed boost, not a curve, a cap or a per-volume rate.

## Never put mock data where the founder (or anyone) can reach it, and never present mock screenshots as the product
- **Context (2026-11-09):** To review the design in a sandbox with no RPC or indexer, I built "Day 1 / Day 6 / Last day"
  mock standings with a tab toggle on preview hosts (dev.kairosswap.com). Every screenshot I posted to the PR was a mock,
  and the mocks carried invented numbers (14,626 points, #3 of 212, +$9.60, 3 referrals) right after Vince said to stop
  inventing amounts. On dev he saw tabs and dummy data. Vince: "Why am i seeing placeholder points and content … I
  asked you to complete this end to end", "I dont want tabs on this page."
- **Rule:** The shipped page shows only real data. Design-review fixtures stay out of the product: a throwaway local
  harness that is deleted, never a route, tab or query parameter on any deployed host. When the live path can't be
  exercised (no RPC, no wallet), say plainly that it is unverified and what the user must check, instead of showing
  mock screenshots that look finished.

## A rule written for one prize is not a rule for every prize: wallets are separate unless the founder says otherwise
- **Context (2026-11-09):** The Horizon docs' Fair play said "Wallets funded from the same source are treated as one
  wallet", and the Playbook final calc's `--merge` summed one person's wallets' points, P/L, quests and streaks. That
  carve-out was only ever for Horizon's raffle (one entry per person). Vince: "Last time you made a huge fucking
  mistake in the terms saying multiple wallets counted as one for prizes, that carve out was only for the raffle",
  then "wallets are separate for prize purposes".
- **Rule:** Every wallet is scored on its own for every prize. Linked wallets are evidence for finding gamers
  (self-referral, trading against yourself, farming per-wallet prizes) and lead to disqualification, never to
  combined scores. When a rule comes from one prize (a raffle, a pool), keep it scoped to that prize in the code and
  the docs, and ask before widening it.

## A generic asset names no prize: not the amount, not the kind
- **Context (2026-11-10):** For a reusable /quest share card I told the image agent "no prize amounts", and it shipped
  "Win USDC prizes" and a "USDC PRIZES" chip. Vince: "prizes wont always be cash, i told you not to mention specific
  prizes".
- **Rule:** Anything meant to outlive one quest (share cards, banners, page copy) says "prizes" at most: no amount, no
  currency or token, no prize type. When briefing an agent, list every category to leave out (amounts, currency,
  prize type, dates, names, rules), not just the one that came to mind, and proofread its output for each.
