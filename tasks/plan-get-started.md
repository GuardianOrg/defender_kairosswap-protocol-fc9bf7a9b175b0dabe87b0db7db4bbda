# Plan: `/get-started`, "The Glass" (the guided first trade, redesigned off Dream) (2026-10-13, v2.2)

**Status:** build spec. Branch `feat/simple-trade` (PR #1442, unmerged). The order pipeline stays exactly as it is. What changes is the page's look, its copy, the instrument at its centre and its route.

**Why:** the founder liked v2 (`tasks/plan-trade-dream.md`) but it reads as a copy of the Dream app. It has to become Kairos's own, and it has to be branded as a getting-started page where a newcomer makes a first trade.

**Decision:** three concepts were judged (curve 21.5, **hourglass 21**, termsheet 20.5). The founder chose **The Glass (hourglass)**. This file replaces the earlier version of this plan, which specified the curve concept. The generic sections (route, rename touch points, intro rules, what must not change, harness and acceptance) carry over where they are still true.

**Inputs (scratchpad, not committed)**, root `…/scratchpad/getstarted/`:
- **`hourglass-v2/index.html?s=<screen>`** is the visual reference for this spec. Where the prototype and this text disagree, the text wins. Screens: `intro`, `rate`, `side-up`, `side-down`, `term`, `term-down`, `target`, `target-down`, `target-drag` (the value while dragging), `amount-up`, `amount-down`, `review-nc`, `review-allow`, `review-down` (Down, Open step), `opening`, `lock-0`, `lock-1`, `lock-2`, `success`, `success-down`.
- `hourglass-v2/png/<screen>-390.png` (390×844 @2x) and `<screen>-1440.png` (1440×900). `<screen>-390-full.png` shows the whole page for the screens that scroll. `contact-390.png` is all 20 phone screens on one sheet. `hourglass-v2/shoot.js` renders all of them and reports the smallest rendered text and any horizontal overflow (every screen at both widths: minimum 10 px, overflow 0).
- `hourglass-brief.json`: the judges' notes, the Dream fingerprint audit, the getting-started research and the brand inventory.
- `concepts/hourglass/` (v1 of this concept), plus `concepts/curve/` and `concepts/termsheet/` (the graft sources).
- Dream frames: `…/scratchpad/dream/crops/` and `…/sheets/`. v2 next to Dream: `…/scratchpad/v2-final/sbs/`.

**v2.1** applied the third review round (§1.6). **v2.2 (this revision)** applies the fourth (Dream-likeness adversary, first-time user at 390, staff engineer against the code): no digit roll anywhere, the "only the average counts" lesson qualified wherever it is taught, an additive merge plan that compiles in any order behind WP-0's stubs, the phone slot-card contracts, the LevelStep fallback, and a copy gate that can pass. §1.7 lists every finding and where it is resolved.

---

## 1. The concept

### 1.1 The idea

Kairos is Greek for the decisive moment, and the Kairos mark is an hourglass: two triangles that meet at a single neck, with flat bars at the top and bottom (`public/logo.svg`). On `/get-started` that mark becomes **the instrument**. One large glass, drawn from the logo's exact outline, sits beside the questions (beside them at desktop, under the question on phones). Each step marks it with one labelled line.

| Part of the glass | What it literally is (the label on screen) | Added at |
|---|---|---|
| Lower bulb, as a whole | A scale: **"↑ Aave's rate, averaged over the term"**, whole-percent ticks on its left wall | always |
| Amber dashed line | **Aave's rate now** (amber means Aave's rate everywhere on the page) | 1 Rate |
| Teal line splitting the lower bulb | **The fixed rate.** Above it is the Up zone (mint), below it the Down zone (blue), with the fee gap hatched between the two break-evens | 2 Side |
| Sand in the top bulb | **The term**: 30, 60 or 90 days, ticked on the top bulb's wall | 3 Term |
| Violet line ending in a grip (a plain dot, no capsule) | **Your target average** (a slider) | 4 Target |
| The neck and the floor bar | **Your limits.** For Up the neck is "most you can make" and the floor is "most you can lose"; for Down they swap. Outcome rows sit beside the lower bulb, each tied to its exact height | 5 Amount |
| Dashed ring at the neck | **Sealed until you open**: nothing runs before the block you open in | 6 Review |
| The neck opens and one stream falls to Aave's average so far | The term starts; the block's time is stamped beside the neck | Success |

**Literal first, metaphor second.** Every part of the glass carries a plain label before any sand language is used. The copy never says "pour", "how much sand", "left on the glass" or "on the clock". Sand appears in the top bulb only, because the top bulb is the term (time). The level in the lower bulb is never a volume: it is only where a rate sits on the scale. Nothing falls through the neck until the position is open.

### 1.2 The signature moment: "The neck opens"

It fires only when the Open-position receipt has been read (the mined `SwapCreated` event), never on click and never on submit. The mined event flips the ticket step to its done phase, and the success column replaces review with a **150 ms crossfade (no rise)**. So the h1 and the lead are on screen from the first frame at every width, and the page never empties down to one object. The glass is the moment, and the block-time stamp is its hero.
1. **0 ms:** the dashed seal at the neck blooms into three rings, and the stream starts to draw from the neck towards Aave's average so far. The header chip **crossfades** (200 ms, no roll) from `OPENING` to `FIXED 5.56% LOCKED` as the block arrives, so the chip never says "opening" beside a confirmed block. Focus moves to the success h1 (`#trade-success-title`).
2. **~450–1250 ms:** the block's time rises out of the neck point to its slot beside the glass (scale .6 → 1, opacity 0 → 1). The stream finishes drawing (400 ms) and then **holds as a static dotted line**: it never loops.
3. **~1400 ms:** settled. *14:02:09* is set in Instrument Serif italic with the teal-to-blue gradient (56 px desktop, 42 px phone), with `UTC · TUE 13 OCT 2026` and `BLOCK 21,034,118` in Space Mono under it. The rings settle to one faint ring and the `AAVE'S AVERAGE SO FAR · DAY 0 OF 30` label fades in.

The time and block come from the receipt (`blockNumber`) and the block's timestamp (the event's `entryTimestamp`, which is that block's timestamp, or `getBlock(blockNumber).timestamp`). **They never come from the client clock.** Under reduced motion it is a 150 ms crossfade to the settled state. On desktop the one aside `GlassCard` plays it; on phones the success screen's own `GlassCard` (`stamp` preset) plays it on mount (§6.2). It plays once per transaction hash. The three frames are `png/lock-{0,1,2}-{390,1440}.png`.

### 1.3 Screens and step ids (fixed decision 1)

The six internal step ids in `utils/trade/urlState.ts` **do not change**, so session drafts, analytics step names and every harness `?step=` link keep working. Term and target stay two screens. **Build r2:** the address bar spells each step by its screen (`URL_STEP_NAMES`: `side`, `term`, `target`, `review`; `rate` and `amount` as they are), and both spellings read back (§1.9, dream-2-2).

| Screen | Internal id (`TRADE_STEPS`) | User-facing | Question (h1) |
|---|---|---|---|
| Intro | none (before `rate`; not a step) | none | Make your first *rate trade.* |
| Rate | `rate` | 1 of 6 · Rate | Which rate are you *watching?* |
| Side | `direction` | 2 of 6 · Side | Pay or *receive fixed?* |
| Term | `period` | 3 of 6 · Term | Choose how long *it runs.* |
| Target | `level` | 4 of 6 · Target | It settles on the *average.* |
| Amount | `amount` | 5 of 6 · Amount | Choose your *amount.* |
| Review | `ticket` (`phase: "step"`) | 6 of 6 · Review | Check it, then *open it.* (`#trade-ticket-title`) |
| Success | `ticket` (`phase: "done"`) | Done · 6 of 6 | Your fixed rate is *locked in.* (`#trade-success-title`) |

`review` is now the written spelling of `ticket` (it was the first version's legacy alias). `STEP_LABELS` in TradeFlow becomes `["Rate","Side","Term","Target","Amount","Review"]`.

**Who renders the h1 on `ticket`.** TradeFlow hides the `QuestionHeader` h1 on `ticket` (as `showQuestion` does today). `ReviewStep` and `SuccessStep` render their own eyebrow and h1; review's is `#trade-ticket-title`, which the harness's fiber walk climbs from to `ReviewStep`'s props, and success's is `#trade-success-title`, a stable id for TradeFlow's focus effect (today both phases focus `#trade-ticket-title`, `TradeFlow.tsx:437-440`; the effect now picks the id by `lock?.phase === "mined"`). The page never has two h1s.

### 1.4 Grafts from the other concepts

| # | Graft | From | Lands in |
|---|---|---|---|
| G1 | **Outcome rows** with diverging bars (teal gains to the right, neutral grey losses to the left, never red), placed on the lower bulb as its readable table: each row is tied by a leader to its exact height | termsheet | `glass/OutcomeRows.tsx` |
| G2 | **Worked-example formula row**, `42,984 USDC × (6.10% − 5.57%) × 30/365 ≈ +$18.72`, which replaces every "you'd get back" or "your return" line | termsheet | `glass/WorkedExample.tsx` (amount card, review column) |
| G3 | **Counterparty line**: "The other side is always the Kairos pool: liquidity providers, not another trader." | termsheet | `DirectionStep`, `ReviewStep`, success card key |
| G4 | **Colour key** "Amber always means Aave's rate" | termsheet | rate step, glass card caption |
| G5 | **"Live on Ethereum Mainnet"** chip, worded as in `thumbnail.png` (chain name from `targetNetwork`) | termsheet | intro, rate card header |
| G6 | **Wallet-step copy**, taken whole, plus the 100.51 explanation in the acknowledgement | termsheet | `ui/WalletTrack.tsx`, `ReviewStep` |
| G7 | **Tap the Up or Down zone** on the lower bulb to pick a side (twin of the side rows) | curve | `glass/Hourglass.tsx` (`onPickSide`) |
| G8 | **Labelled step rail** as the stepper and the recap (answers under each label), replacing dots and the mad-lib sentence | termsheet / hourglass v1 | `ui/StepRail.tsx` |
| G9 | **CTAs that name the choice**: "Continue with USDC", "Continue with Up", "Continue with 30 days", "Continue with 6.10%" | curve | steps |
| G10 | **Term table** (TERM / YOU PAY / ENDS) instead of big-numeral tiles | termsheet | `ui/TermTable.tsx` |
| G11 | **"Stays at today" line**: "If it just stays at 5.10%, you pay 5.56% and receive 5.10%, so you lose a little." | first-timer judge | `WorkedExample` |
| G12 | **End preview on the term step**: "When it ends, you claim it in Portfolio. You can also close early there." | termsheet | `PeriodStep` |
| G13 | **Today's clause in each side row**: "If it stays at today's 5.10%, you lose a little." / "…you come out a little ahead." (sign of `payoffAtAverage(today)` per side), so the choice is measured against the fixed line at the point of choice | first-timer judge, round 3 | `DirectionStep` |

### 1.5 mustFix ledger (every item, all three judges)

PNG names are under `hourglass-v2/png/`.

| # | Judge | mustFix | Resolution | Where (file · proof) |
|---|---|---|---|---|
| A1 | Adversary | Remove the "Ready to open" dot status row | Gone. The card foot is mono meta only: `QUOTE 14:01 UTC` (or `UPDATING`) on the left and `OTHER SIDE · KAIROS POOL` on the right. The status is the header chip, with no dot and never the word "ready" (§4.8 ladder). | `glass/GlassCard.tsx` · review-allow-1440 |
| A2 | Adversary | Drop the d/h/m countdown hero | No countdown anywhere. Success shows "Settles Thu 12 Nov" in the card key and the dated timeline. Progress is the top bulb's sand and nothing else. | `steps/SuccessStep.tsx` · success-1440 |
| A3 | Adversary | Delete the Today / Break-even / From today list on the target step | Deleted, including the phone legend. The numbers are labels on the glass's own lines. "From today" appears nowhere. | `steps/LevelStep.tsx` · target-390, target-1440 |
| A4 | Adversary | Rewrite "Pick the one you want to trade", "Pick the side you think…", "where will it settle?", "you'd get back $X, +$Y", "Review my call"; retire "call" | Rewritten (§4.10). The formula row replaces "you'd get back". The CTA is "Continue to review". "Call" is banned from user copy; the user's view is their **target**, their choice their **side**. | all copy · §7 grep |
| A5 | Adversary | Restructure amount so the glass carries the size; floor and neck labels update as you type; scenarios on the lower bulb, not a stacked what-if | Amount's left column is only: question, one line, the field with inline chips, the CTA. No stat row, no scenario block, no readout sentence. The neck and floor labels carry the dollar limits and update with the amount. The scenarios are outcome rows tied to the lower bulb (G1). | `steps/AmountStep.tsx`, `glass/OutcomeRows.tsx` · amount-up-1440, amount-up-390 |
| A6 | Adversary | Cut the hourglass count | **One glass per screen.** No glyph in the side rows, no mini glasses in term tiles (they are now a table), no scenario glasses. The only other mark is the site header's logo. | §2 rows 14–16, 19–22, 33 · contact-390 |
| A7 | Adversary | Drop the boxed 1/2 and ↵ keycaps | No keycaps. A plain mono hint "Enter to continue" beside the CTA, hidden on touch (`(hover: none)`). Keys U/D still choose silently (build r2: 1/2 dropped, and no key moves on by itself). | `ui/FlowButtons.tsx` · side-up-1440 |
| A8 | Adversary | Success: one primary plus one quiet link, not a three-pill row | **See it in Portfolio** (`btn-primary`) plus the quiet text link **Open another position**. No Share, no Post, no Edit. | `steps/SuccessStep.tsx` · success-1440 |
| F1 | First-timer | Fix the success contradiction | The claim beat reads exactly: "When it ends on Thu 12 Nov, claim it in Portfolio (a keeper may do it for you)." "Settles to your wallet" is banned. | `ui/NextTimeline.tsx` · success-390-full |
| F2 | First-timer | Literal first; label the lower bulb "Aave's rate, averaged over the term" with readable ticks; replace "Pour in a term" / "how much sand" | The caption under the floor reads "↑ Aave's rate, averaged over the term" (phone: "↑ Aave's average over the term (lower glass)"). Whole-percent ticks are at least 10 px. The term step asks "Choose how long it runs." with no sand words. | `glass/Hourglass.tsx`, `PeriodStep` · term-390 |
| F3 | First-timer | Restore the phone intro's Connect now (optional), Swaps 101, Terms + free signature, two-transaction note and US restriction | All five are on the phone intro, in that order under the lists. | `GetStartedIntro.tsx` · intro-390-full |
| F4 | First-timer | Restore "Your target only drives the preview; it doesn't change the position" on the phone | It is the target step's sub-line on every width: "Make a guess at that average: it only drives the examples on the next step and doesn't change the trade." | `LevelStep` · target-390 |
| F5 | First-timer | Mock and test Down | Designed and rendered: the Down row and zone chosen, swapped neck and floor labels, blue zone, Down rows and formula, the "a little ahead" line. Newcomer test is a launch gate (§7, §8). | §3.7 · side-down-*, amount-down-* |
| F6 | First-timer | Never animate the glass while waiting | Pending states use DaisyUI `loading-spinner` in the CTA and the chip. The glass is static and sealed while sending (`opening`). Nothing falls until the event is read. | `glass/Hourglass.tsx` · opening-1440 |
| C1 | Craft | Rewrite every "pour / how much sand" line so volume never implies the level | As F2. The lower bulb never holds sand; its level marks are lines on a scale. The success stream falls onto the "average so far" mark and makes no pile. | §3.5 |
| C2 | Craft | Design and render Down | As F5. | §3.7 |
| C3 | Craft | Minimum label spacing on the lower bulb at 390; let the mono facts carry the numbers | `glassMath.placeLabels` enforces 18 px between labels on phones (26 px desktop) and moves labels along leaders; a label that cannot fit is dropped by priority and its number stays in the outcome rows. 10 px minimum font, checked by `shoot.js`. | `glass/glassMath.ts` · all *-390 |
| C4 | Craft | Keep the six step ids or alias period/level | Kept (fixed decision 1). `urlState` gains only the path constant. | §1.3, WP-0 |
| C5 | Craft | Stamp from the receipt's blockNumber plus block timestamp, never the client clock | `hooks/trade/useLockStamp.ts` (§6.3). | WP-D |
| C6 | Craft | Every figure from `summarize()` / `payoffAtAverage` on the live quote | All glass figures are built in one pure function, `glassMath.buildGlassModel`, from `summarize`, `payoffAtAverage`, `pnlForDisplay` and `formatRatePct`. The prototype's numbers are a fixture. | WP-A tests |
| C7 | Craft | Never use the glass as a spinner; drop the glyph from the side rows | As F6 and A6. | — |

**Decision 4 checklist (each named item, where it is met):** one glass (A6) · literal labels first (F2) · no pour or sand copy (C1) · no "call" (A4) · no countdown hero (A2) · no "ready" row (A1) · no target stats list (A3) · formula row (G2) · diverging-bar outcome rows on the lower bulb (G1, A5) · success with one primary and one quiet link (A8) · "Enter to continue" with no keycaps (A7) · no glass spinner (F6) · lock stamp from the block (C5) · every figure from `summarize`/`payoffAtAverage` (C6) · Down designed and rendered (F5) · phone intro complete (F3) · label spacing at 390 (C3) · success claim copy (F1).


### 1.6 Review round 3 (v2.1): every finding and its resolution

PNG names are under `hourglass-v2/png/`. "Adversary" is the Dream-likeness adversary, "First-timer" the first-time user at 390, "Staff" the staff engineer reading this spec against `feat/simple-trade`. **This table is history:** where round 4 changed a resolution (the review lead, the amount sub-line, the target h1 and caption, the success target line, the early-exit wording), §1.7 and the section it points to win.

**Blocking**

| # | From | Finding | Resolution | Where · proof |
|---|---|---|---|---|
| B1 | Adversary | The review lead "You put in $100.01: that is the most you can lose" paraphrases Dream's "You can never lose more than you put in", and the §7 gate missed it | Lead: "It posts **$100.01** as collateral, and that is the most you can lose. The most you can make is **+$90.88**, and it ends **Thu 12 Nov**." (matches success's "posted as collateral"). The `!canProfit` variant changes the same way. "you put in" is banned (§4.1) and in the §7 gate. It cannot match the kept acknowledgement ("I can lose all I put in") or the input's aria-label ("Amount to put in…"). | §4.8 · review-nc, review-allow, review-down |
| B2 | First-timer | "Up or down from here?" anchors the choice on today's rate, but Up and Down are measured against the fixed line, so a newcomer expecting "up a bit from 5.10%" picks Up and loses | H1 "Pay or *receive fixed?*". The sub-line measures both sides against the fixed rate. Each side row ends with today's clause from `payoffAtAverage(today)`: Up "If it stays at today's 5.10%, you lose a little.", Down "…you come out a little ahead." It sits inside the rows, so both rows' titles still fit at 390 above the sticky bar. | §4.4, G13 · side-up-390, side-down-390 |
| B3 | Staff | The parallel merge plan cannot compile: WP-B, C and D remove props and exports that other packages still pass | Every package change is **additive**: old props stay optional and ignored, and `StepHint`, `StatList` and the WheelPicker re-exports stay. The interim table in §6.4 names each one and who still uses it. WP-E's integration commit removes them, and `check-types` must pass after every merge. | §6.4 |
| B4 | Staff | "One `GlassCard` that never re-mounts" is false on phones (a per-step portal target re-mounts), which leaves the phone lock undefined | One aside `GlassCard` at ≥1024 px (never re-mounts). Below that, **one card per step slot**, with no portal and no CSS reordering. TradeFlow owns a `playedLocks` ref (a set of tx hashes) passed to every card. The success slot's `stamp` card plays the 0 / 450 / 1400 ms sequence on mount when `lock.phase === "mined"` and the hash has not played yet. The lock-*-390 frames are that card. | §6.2, §1.2 · lock-0/1/2-390 |
| B5 | Staff | A sticky review CTA hosted in `FlowBar` would let TradeFlow's Enter handler press Allow or Open | Review and success **never register a CTA with `FlowBar`**. `ReviewStep` renders its own sticky `.ts-review-bar` inside its section, keeps `ConnectGate` and the `.ts-cta` class, and `SuccessStep` does the same. A new e2e assertion checks that Enter on review never approves or buys. | §6.1, §6.6, §7 |

**Non-blocking, taken**

| # | From | Finding | Resolution | Where · proof |
|---|---|---|---|---|
| N1 | Adversary | At 390 the rail swapped step names for answers and read "USDC · UP · 30D · 6.10% · $100 · REVIEW", Dream's sentence pills | Phone rail: **step names only**. The answers are the glass card's meta line and chip. The desktop rail is unchanged (name over a small value). | §3.10 · contact-390 |
| N2 | Adversary | The target screen reads as Dream's strike-price beat | It leads with the lesson: h1 "Only the average *counts.*", sub "A spike late in the term barely moves Aave's 30-day average…". The target is prefilled (`defaultTarget`) and the CTA names it. Not taken: "Skip: use break-even". The prefilled CTA already skips, and a break-even target would make every example read $0.00. | §4.6 · target-*, target-down-* |
| N3 | Adversary | "Your target is +0.53 pt past it" inherits "+9% Increase" | Dropped. Caption: "Up comes out ahead if the average lands above the teal line, 5.57%." Slider valuetext: "6.10%, above break-even 5.57%". | §4.6 · target-1440 |
| N4 | Adversary | A bare "Continue" next to "Enter to continue" is "Continue ↵" in two pieces | "Continue with 6.10%", which follows the value. | §4.6 |
| N5 | Adversary | The 390 amount screen kept Dream's order, ending on a highlighted gain above the CTA; $50/$100/$250 repeat Dream's ruler labels | Phones: the worked example sits at the **top** of the glass card, above the glass and its rows. The screen ends on the rows (the last is "all lost" or "gains stop") and the caption. Chips: `$100 · $250 · $500 · Max`. | §3.8, §4.7 · amount-up-390-full, amount-down-390-full |
| N6 | Adversary | The reward rhythm: one object left on screen, something issues from a narrow opening, and a status rolls | The stamp is the hero (56/42 px). The stream draws once and then holds as a static dotted line. The chip crossfades. The success lead is visible from frame 0 at every width (ticket → success is a 150 ms crossfade). | §1.2, §3.9 · lock-0/1/2 |
| N7 | Adversary | "Up or down from here?" with UP/DOWN as the sides' names is close to "What's your prediction?" | H1 "Pay or *receive fixed?*". UP and DOWN stay as the rows' eyebrow tags (Kairos Predict's precedent). | §4.4 |
| N8 | Adversary | "THE GLASS YOU'LL FILL IN · ONE LINE PER ANSWER" and "Each answer adds one line to the glass" describe Dream's fill-in mechanic | "HOW TO READ THE GLASS" (no chip), and "Each step marks the glass." | §4.2, §4.3 · intro-1440, rate-1440 |
| F-a | First-timer | Review glass sub-labels were 10 px at about 2.7:1 | Glass sub-labels use `--ts-ink-3` (.62): about 5:1 on the phone card. | §3.2 · review-*-390-full |
| F-b | First-timer | "A sharp move against you can close it early" can sound good | "…can close it early, and you could lose up to $100.01 before it ends." This also qualifies the intro's "Why only the average counts". | §4.7 |
| F-c | First-timer | $100 becomes $100.01 with no reason given | Amount sub-line: "It posts **$100.01**, the closest amount the pool can price, and backs…" (TradeOrder's own "The closest is…" wording). | §4.7 |
| F-d | First-timer | The success lead can read as owing 5.56% of 42,984 USDC; "Your rate is locked in" can read as a locked return | "…Only the difference is settled, against your **$100.01**." H1: "Your fixed rate is *locked in.*" | §4.9 · success-* |
| F-e | First-timer | The target step's teaching line was desktop-only | Shown at every width under the −/+ panel, with its own key ("Amber: Aave's rate, day by day. Violet: its average over the term."). | §4.6 · target-390-full |
| F-f | First-timer | On phones the rate step labels the lower glass "Aave's average" while the only mark is today's spot rate | Phone note: "The amber line is Aave's rate now, not its average over the term." The phone caption is literal-first: "↑ Aave's average over the term (lower glass)". | §4.3 · rate-390 |
| F-g | First-timer | Amount Down: the 5.00% target line drew on top of the 5.10% today line | **Line split rule** (§3.5): when Aave's-rate line and an average line are closer than 6 px on phones or 8 px on desktop, today takes the left half of the bulb and the average the right half, both at their exact heights. The Down fixture now uses levelMath's real default, 5.05%. | §3.5 · amount-down-*, target-down-* |
| F-h | First-timer | The top phone rows sat beside the top-bulb sand | Phone rows start 30 px above the neck: the top row is the neck's own wall row. Leaders are solid at 70% with a dot at both ends. | §3.8 · amount-*-390-full |
| F-i | First-timer | On success, violet moved from "your target" to "average so far" | The target stays as a faint violet dashed line, "Your target 6.10%". The dot is labelled "Aave's average so far". The key says "Violet means an average" (§3.1: violet = an average). | §4.9 · success-* |
| F-j | First-timer | Lock frame 0 said OPENING with a spinner beside "Confirmed in block…" | The chip crossfades to `FIXED 5.56% LOCKED` when the block arrives. | §1.2 · lock-0 |
| F-k | First-timer | Down was rendered for side and amount only | Rendered: `term-down` (header YOU RECEIVE), `target-down`, `review-down` (swapped neck and floor, Open step) and `success-down` ("You receive 5.56% fixed…"), at 390 and 1440. | §3.7 · *-down-* |
| F-l | First-timer | Intro marker 4 pointed only at the floor, the term had no marker, and the "What you need" boxes looked like to-dos | 4 marks both the neck and the floor. A fifth item, "How long it runs: the top holds the term", has marker 5 on the sand. "What you need" uses a neutral bullet until met and a teal tick when met. | §4.2 · intro-390-full, intro-1440 |
| F-m | First-timer | Chip "DOWN · GET FIXED" vs row "Receive 5.56% fixed."; early-exit fee jargon | `DOWN · RECEIVE FIXED` everywhere. The timeline reads "closing early costs a fee of 25% of the result, taken from a gain or added to a loss." (The ~33 px side zone tap targets stay: the rows are the 44 px accessible twins.) | §4.9 |
| S-1 | Staff | Removing `simAvg` drops TradeOrder's null-target fallback | `buildGlassModel` shows `targetWad ?? defaultTarget(side, breakEvenWad, rateFloorWad)`, display-only, plus a clamp rule for a restored target outside the walls. | §3.8 |
| S-2 | Staff | No data source for the per-term YOU PAY, per-card live rate and history, or both sides' previews | `TermRow`, `RateCardSource` and `PreviewSource`, each one hook call per instance. | §6.2, §6.3 |
| S-3 | Staff | "Open position" / "Opening position" contradict the no-edit `ticketAction` | Review shows `ticketAction`'s labels verbatim ("Open Up position · 100.01 USDC", "Opening your position…", "Approve in your wallet…"). The PNGs show them. | §4.8 · review-down, opening |
| S-4 | Staff | The ±$0.02 formula gate cannot hold on display-rounded operands | The test computes from the exact WADs. The UI always shows "≈" and the row's `payoffAtAverage` result. The capped and `!canProfit` forms are defined. | §3.8 |
| S-5 | Staff | A slider nested in `role="img"` fails axe | Only the SVG art is `role="img"`. `GlassSlider` and the `OutcomeRows` listbox are sibling overlays outside it. | §6.3 |
| S-6 | Staff | At ≥1024 px the focus lookup never searches the card, and focus drops after Start | `data-step-focus` lookup in the current stage, then in the aside card. Start focuses the rate radio, and ← Intro focuses the intro h1. | §6.1, §5.3 |
| S-7 | Staff | Unclear who renders the review h1 | §1.3: TradeFlow hides its h1 on `ticket`, and ReviewStep and SuccessStep render theirs. | §1.3 |
| S-8 | Staff | Missing rename touch points | `fillcheck/e2e.mjs:311,328` `waitForURL(/\/trade/)`; comments in `utils/orderCalculations.ts:36`, `urlState.test.ts:277,319`, `styles/trade.css:1279`; `urlState.ts` comment lines 2, 16, 24, 86, 306. | §5.4 |
| S-9 | Staff | No owners for Completed, Target Set and Reminder Added | Owners, plus a single `Target Set` dedupe in TradeFlow. | §5.4.9 |
| S-10 | Staff | Intro hydration; QuestAnnouncement's path check | `TradeLoading` until the intro decides. An overlay-hold store instead of a path check. | §5.3 |
| S-11 | Staff | WP-A, C and D cannot see their CSS at `/get-started` until WP-E lands | WP-0 moves the route on day one with stub stylesheets and `isGetStartedPath`. | §6.4 |
| S-12 | Staff | Network mapping, chain display name, Safe hash | `apiNetworkFor(chainId)`, `chainDisplayName(chainId)`, and the Safe stamp fallback. | §6.3 |

**Accepted as generic (no change):** the 1/2 wallet track, the rate cards' content order, "Open another position" as the quiet link, "See it in Portfolio" as the primary, the full-width sticky teal CTA on phones, and the dark glass cards. The adversary's remaining note, that the six beats keep Dream's count and order, is fixed decision 1. It is softened by N2 to N4 and recorded as a risk in §8.

### 1.7 Review round 4 (v2.2): every finding and its resolution

Same roles as §1.6. This round supersedes §1.6 wherever they differ. PNG names are under `hourglass-v2/png/`.

**Blocking**

| # | From | Finding | Resolution | Where · proof |
|---|---|---|---|---|
| C1 | Adversary | The spec kept Dream's scrub-and-roll on the target value (§2 row 50, §3.2, §3.9, WP-B's `RollingNumber` "fixed-cell mode"). It is invisible in stills and obvious in use: drag a capsule, the big centred number rolls digit by digit (c_016, `wheel_motion.png`, sheet_03 frames 34-35). | **No digit roll anywhere.** While the target moves (pointer, keys, wheel, a held −/+), the value updates in place in Space Mono 700 with tabular figures (violet, 42 px desktop / 32 px phone), and a mono line under the panel reads `DRAGGING · 6.35%, ABOVE BREAK-EVEN 5.57%`. On release it crossfades back to Instrument Serif (120 ms). `ui/RollingNumber.tsx` is **deleted** (WP-E, after its callers in TradeFlow, RateStep, PeriodStep, LevelStep, AmountStep and PayoutSimulator are gone); it never gets a fixed-cell mode. FlipLine stays only on the h1 accent phrase, which holds no digits. §7 gains a gate: no element on `/get-started` animates digits in columns or blurs digits mid-change. | §2 row 50, §3.2, §3.9, §7 · target-drag-390, target-drag-1440 |
| C2 | First-timer | "Only the average counts" is taught four times (intro item 2, term sub, target h1 and sub, the sketch), but early close works on the losses so far, not on the final average (`payoff.ts:25-35`). At about 430× (42,984 USDC on $100.01), a few days of Aave at 30-40% wipes out a Down position. The only explicit warning was inside the collapsed fine print (`TicketFinePrint.tsx:57`). | The lesson is stated as settlement and qualified wherever it is taught. Target h1 "It settles on the *average.*". Sketch key per side: Up "…The late spike hardly moves it, but a sharp move against you can still close a position early."; Down "…but a big enough spike can still close a Down position early." The target sub adds, for Down, in bold: "A short spike in Aave's rate can still close a Down position early, and you would lose your whole amount." Intro item 2: "**What it settles on.** Aave's average, not where the rate ends. A sharp move can still close it early." (callout 2: "…what it settles on"). Term sub: "It settles on Aave's average across the whole term…". The visible risk lines are now side-specific: the amount sub, the review lead (Down: "a short spike in Aave's rate can close it early"), the review footer and the success timeline. "only the average counts" and "the only thing that counts" join the §7 gate. | §4.2–§4.9 · target-down-390, target-down-1440, review-down-390, amount-down-390, success-down-390-full, intro-390-full |
| C3 | Staff | "A–D merge independently, in any order" cannot compile. WP-D's `analyticsProduct: "get_started"` (`TradeOrder.tsx:193`, typed `ProductLine` at `useSwapOrder.ts:149`) fails with TS2322 until WP-E widens the union. C and D import modules that A and B create (`GlassCard`, `WorkedExample`, `glassMath.todayClause`, `ChoiceGroup`/`ChoiceRow`, `LearnLink`), and D passes C's new `AmountStep` props. | **WP-0 lands every cross-package surface first**, so A–D compile in any order. It adds `"get_started"` to `ProductLine` (WP-E removes `"trade"`). It ships typed **stub modules** with the final exported signatures (§6.4 stub table), and it adds the new optional props to `FlowPrimary`, `QuestionHeader` and `AmountStep`'s props type (types only, ignored by the v2 bodies). Each owner WP replaces its stub's body. Recommended order: 0, then A and B, then C, then D, then E. `check-types` must pass after each merge. | §6.4 |
| C4 | Staff | No contract carries a phone slot card (or its model, `playedLocks`, `targetLive`, `onTarget`) into a step. RateStep, DirectionStep and PeriodStep have no props listed. DirectionStep needs today's rate for its clause, RateStep needs `chainId`, and the model TradeFlow builds has no path back down to AmountStep, ReviewStep and SuccessStep. | **TradeFlow builds the slot card and passes it down as `glass?: ReactNode`** to every step and to `TradeOrder`, which forwards it to whichever of `AmountStep`, `ReviewStep` and `SuccessStep` it renders. A step renders `{glass}` at its §3.10 position and nothing when it is undefined (≥1024 px, where the aside card is used). The full props for RateStep, DirectionStep (with `todayWad`, both previews and `pickRef`) and PeriodStep are written out. | §6.2, §6.3 |
| C5 | Staff | The §7 grep cannot pass as written. The kept `TicketFinePrint` says "you lose all you put in" (`:56`), "What you put in" (`:179`) and "Quoted from today's rates" (`:67`). The moved layout's description says "Pick a rate…". No package owned the §5.2 metadata. | WP-D rewrites those fine-print strings (§4.8 list). WP-0 writes the new title and description in the route-move commit. The gate becomes a string-literal scan (comments and identifiers no longer hit) with a checked-in allowlist. "put in" is now banned outright: the acknowledgement and the input's label are reworded. | §4.8, §5.2, §6.4, §7 |
| C6 | Staff | LevelStep regresses. v2 falls back to `defaultTarget(side, todayWad, floor)` when the preview is `unavailable` or `oracleInvalid` (`LevelStep.tsx:51-58`). The new contract gave LevelStep neither `todayWad` nor a preview status, so on an unpriceable preview the target stays null and the CTA sticks on "Loading rates…". | `PreviewSource` reports `{ quote, summary, status }` with `status: "loading" \| "ready" \| "unavailable" \| "oracleInvalid"`. `LevelStep` takes `todayWad` and `previewStatus` and keeps v2's rule: break-even when priced, today's rate when unavailable or oracle-invalid, otherwise wait. `buildGlassModel`'s display fallback applies the same rule. | §6.3 |

**Non-blocking, taken**

| # | From | Finding | Resolution | Where · proof |
|---|---|---|---|---|
| D1 | Adversary | The six beats keep nearly Dream's order | Accepted under decision 1. The intro stays, "Six short steps" stays tied to the rail's named columns, and nothing may shrink the flow back to a bare six. | §8 |
| D2 | Adversary | The violet capsule handle with ⌃⌄ chevrons is a cousin of c_016's capsule thumb | A plain grip: the line runs on to a 6 px violet dot with a dark core and a faint halo, plus a ring while focused or dragging. The hit area is an invisible 44 px. | §3.9, `GlassSlider` · target-*, target-drag-* |
| D3 | Adversary | The 1440 target card ends with a profit-condition footnote (c_016's slot) | Replaced by the colour key: "Amber is Aave's rate now. Violet is an average: here, your guess at it. Teal is break-even." | §4.6 · target-1440 |
| D5 | Adversary | The review's final block is the receipt's spine | It stays a vertical track on the page and is **never** boxed in a dark inset card. | §2 row 45 |
| D6 | Adversary | A status label on the object changes when the transaction lands | The chip states a product fact and stays in the card header's right corner, never in a full-width bar above the glass. | §4.8 |
| D7 | Adversary | See it in Portfolio + Open another position maps to Dream's first and last toolbar items | Never add Share or Post beside them. | §3.11 |
| D8 | Adversary | "I can lose all I put in" is the last use of Dream's money verb | "I can lose up to 100.51 USDC, even before it ends." Small: "That is the $100.01 plus a 0.50 allowance in case the rate moves before my transaction lands." The harness selector becomes `label:has-text('I can lose up to')` (WP-F). | §4.8, §6.1, §6.6 · review-allow-390-full |
| F1 | First-timer | Two maxima: the lead's $100.01 "most you can lose" and the acknowledgement's 100.51 | The lead no longer names a hard maximum ("you can lose all of it"). The acknowledgement carries the only maximum and says how it relates to $100.01. | §4.8 |
| F2 | First-timer | "as collateral" is loose: $100.01 is collateral + bounty + protocol fee (`payoff.ts:435`) | "Your order takes **$100.01**, collateral plus small fees" on amount, review and success. "It posts" is gone. | §4.7–§4.9 |
| F3 | First-timer | The fixed-to-break-even gap is never explained, and on review 5.57% appears only inside the formula | The side step's fee note: "Break-even is the fixed rate after fees: 5.57% for Up, 5.55% for Down. In between, both sides lose a little." Every worked example gets a key line `6.10% YOUR TARGET · 5.57% BREAK-EVEN (FIXED 5.56% + FEES)` (Down mirrors), on amount and review. | §4.4, §3.8 · side-*-1440, review-*-390-full, amount-*-1440 |
| F4 | First-timer | term-down at 390: "YOU RECEIVE" runs into "ENDS" | Phone columns `.95fr 1.1fr 1fr 20px` with an 8 px gap. | term-down-390 |
| F5 | First-timer | The review never says what to do when it ends | The lead ends "It ends **Thu 12 Nov**; you claim it in Portfolio then (a keeper may do it for you)." The fine print gains a claim line. | §4.8 |
| F6 | First-timer | Success sounds safe, and its card names no side | "Follow the average" opens with the side's risk: Up "If Aave's rate falls hard, it can be closed early and you lose the $100.01."; Down "A short spike in Aave's rate can close it early, and you lose the $100.01." The meta line names the side: `USDC · 30D · UP` (phone), `USDC · AAVE V3 · 30 DAYS · UP · #1,284` (desktop). | §4.9 · success-390-full, success-down-390-full |
| F7 | First-timer | The row "5.10% TODAY −$16.61" can read as "I am down $16.61 today" | The caption is `TODAY'S RATE`, under the header `IF AAVE'S RATE AVERAGES…`. | §3.8 · amount-* |
| F8 | First-timer | "It posts $100.01" is jargon with an unclear "It" | "Your order takes **$100.01**, the closest amount the pool can price: collateral plus small fees. It backs a **42,984 USDC** position. …" | §4.7 |
| F9 | First-timer | The sticky bars have no opaque backdrop ("STEP 2 OF 2" over faded text; "ahead." ghosting) | `.ts-review-bar` and `FlowBar` are solid `--color-base-100`, with a 14 px fade above. | §3.10 · review-down-390, side-*-390 |
| F10 | First-timer | Side at 390: the chosen Down row's consequence is under the sticky CTA | Choosing a row (tap, zone tap, 1/2, U/D) scrolls it into view when its bottom is hidden behind the bar (`scroll-margin-bottom` = bar height + 12 px, `block: "nearest"`; instant under reduced motion). Phone rows are 2 px tighter. | §3.10 · side-down-390 (after the scroll) |
| F11 | First-timer | On success, violet marks both the target (dashed) and the average so far (dot); on Down they overlap (5.05% and 5.10%) | The success target line is **neutral** (white 70%, dashed, `YOUR TARGET`). On success only the average so far is violet, so the key "Violet means an average" holds. The phone legend shows `┄ YOUR TARGET` in ink. | §3.6, §4.9 · success-down-390 |
| F12 | First-timer | "25% of the result" leaves "the result" undefined | "You can also close it yourself in Portfolio, for a fee of 25% of your gain or loss at that point." | §4.9 |
| F13 | First-timer | The rate h1 doesn't say this is the rate being traded; the intro's teal and violet lines have no key | Rate sub: "You trade one of Aave's live borrow rates: …". The intro's numbers wear their line's colour (1 amber, 2 violet, 4 white) on the glass and in the list, so the list is the key. | §4.2, §4.3 · intro-*, rate-* |
| S1 | Staff | `Get Started Completed` is keyed on `playedLocks`, which the stamp card fills first (child effects run first), so it never fires on phones | A separate `completedLocks` set, owned by TradeFlow (WP-E). TradeFlow fires Completed from its `onGlass` handler on an observed `sending → mined` transition for a hash not in the set. | §5.4.9, §6.2 |
| S2 | Staff | Some states have no data source: the transactor returns the hash only after the receipt (`useTransactor.ts:161,240`), `useSwapOrder` exposes only `isBuying`, and no quote time is exposed | The chip ladder merges what cannot be told apart: `isApproving` → `ALLOWING USDC`, `isBuying` → `OPENING` (covers both the wallet prompt and the network). The wallet track says "Confirm in your wallet · then usually under a minute". No hash shows before the receipt (`SENT · 0x…` is gone). `QUOTE 14:01 UTC` is client-stamped when TradeOrder's quote key changes; it is display-only, and the lock never uses the client clock. | §4.8 · opening-1440 |
| S3 | Staff | After the fill the live quote goes null, so the success glass would lose its data or show pre-fill figures | On done, `OrderGlass.quote = filledQuote(snapshot.view.quote, swapFillFromLog(args)) ?? snapshot.view.quote`, as `TicketStep.tsx:243-248` does. | §6.2 |
| S4 | Staff | Unclear how slot and aside cards mount | By a JS media query (`useMediaQuery("(min-width: 1024px)")`, `undefined` until mounted), never by CSS hiding. Until it resolves, neither card renders and the aside column keeps its width. The focus effect checks that focus landed (`document.activeElement === el`) and otherwise keeps trying. | §6.1, §6.2 |
| S5 | Staff | The amount field is both an always-on input (PNGs, §6.1) and a button → input toggle (harness, `AmountStep.tsx:63-103`) | Always-on `<input>` with `aria-label="Amount in USDC"` (the token's symbol) and `data-step-focus`. The `button[title='Tap to type an amount']` toggle goes, and e2e `typeAmount` fills the input. | §4.7, §6.1, §6.6 |
| S6 | Staff | A zone tap through `onPickSide` skips DirectionStep's auto-advance, which lives in its `pick()` (`DirectionStep.tsx:78-86`) | DirectionStep publishes its `pick` through `pickRef`. TradeFlow's `onPickSide` calls `pickRef.current?.(side, "glass")`, so a zone tap and a row tap run the same code. | §6.3 |
| S7 | Staff | `useRateHistory(marketId?, chainId, days)` puts a required parameter after an optional one (TS1016); the endpoint defaults to `5m`, LIMIT 10000, every tenor; 404 for no rows; the API accepts `sepolia` | `useRateHistory(chainId: number, marketId?: string, termSec?: number, days = 30)` with `timeframe=1h` and one `tenor`. A 404 means `unavailable`. `apiNetworkFor(11155111) = "sepolia"`. | §6.3 |
| S8 | Staff | Bars use `pnl / maxLoss`, which passes ±1 when `bestCaseGain > maxLoss`; the +$90.88 bar touched its label | `bar = pnl / max(maxLoss, bestCaseGain)`. The bar column has a fixed width, and the longest bar is half the column minus 4 px (26 px desktop, 25 px phone), so no bar meets its value. | §3.8 · amount-up-1440 |
| S9 | Staff | `GetStartedIntro` and the page-level `TradeLoading` render outside TradeFlow's scene, losing the tokens, the forced dark mode and the orbs | `Scene` hoists to `app/get-started/page.tsx` and wraps the intro, the loading state and the flow. TradeFlow stops rendering a scene in WP-E. | §5.3, §6.4 |
| S10 | Staff | The success h1 needs a stable id, and `useLockStamp` imports `TicketDone` from a file WP-E deletes | `#trade-success-title`. `TicketDone` and `TicketNotice` move to `components/trade/types.ts` in WP-0 (TicketStep re-exports them until it is deleted). | §1.3, §6.4 |
| S11 | Staff | `onGlass` passes objects up from a child effect and can loop | It is called from an effect keyed on primitives, and TradeFlow's setter bails out when `sameOrderGlass(prev, next)`. | §6.2 |
| S12 | Staff | The gate hits comments and identifiers; the LCP baseline has no capture point; F5's newcomer test is not a §7 checkbox | A string-literal scan plus an allowlist. The LCP baseline is captured before WP-0 moves the route. The newcomer test is a §7 checkbox. | §7 |
| S13 | Staff | The new tests run in CI only after WP-E; §5.4.8 omits the fps probes | WP-0 makes `test:trade` run every `*.test.ts` under the flow's folders, so each package's tests run on its own merge. `demo/work/fps-probe{,2,3}.mjs` join §5.4.8. | §6.4, §5.4.8 |

**Not taken.** D4, the adversary's phone amount reorder (the glass card right under the sub-line, with the field and chips docked above the sticky CTA). It would stack two sticky layers over the iOS keyboard, and it would push the field below a 400 px card, so the first control would no longer be visible at 390 (§3.10's fit target). The adversary accepted the current forms as new, and the phone card still opens with the worked example and ends on the rows. D9, the generic items (TODAY and BREAK-EVEN rows, the $100/$250/$500 chips, the Enter hint, "Continue with …", FlipLine on the h1): no change, as the adversary advised.
### 1.8 Build review round 1 (the r1 app against the prototype): every finding and its resolution

Fidelity (prototype PNGs against r1 shots at 1440/390/375/360), a first-time user, a Dream-likeness adversary and a code review. This round amends the sections it names; where it differs from the prototype frames, it wins.

| # | Finding | Resolution |
|---|---|---|
| fidelity-1-1, newcomer-1-9 | Side step on phones: the Down row's title sat under the sticky bar; a seeded Down row was never scrolled into view | Phone sub to three lines (each row carries its side's rate), a shorter `side` glass preset, tighter phone card chrome, the risk clause in the row's caption size. Both titles clear the bar at 390. A side already chosen on mount is revealed like a tap (§4.4). |
| F1 | The 650 ms side auto-advance fired after the screen had started to leave, pushing the user forward over their own navigation | Cancelled the moment the screen stops being current (`useStagePresent`, same commit), picks ignored while it fades, and TradeFlow drops a continue that arrives off the side step. |
| F2 | The quest modal opened over a fresh landing's intro: the intro's own hold landed one commit late | The page holds first-visit overlays from the hydration commit while the intro is pending or up (§5.3). |
| newcomer-1-1, fidelity-1-6 | The transactor's "Transaction completed successfully! 🎉" after Allow read as "your trade is done"; its toasts covered the rail and the lock | `/get-started` holds the transactor's progress toasts (`utils/scaffold-eth/quietTxToasts.ts`: prompt, waiting, success) while it is mounted; the chip, the wallet track and the lock say the same in place. Errors, Safe notices and refusals still toast, and a write that outlives the page still reports wherever the user went. |
| newcomer-1-2 | "You lose a little" for a 16% loss | The side rows say a share of the amount; amount and review say money (§4.4, §3.7). |
| fidelity-1-8, newcomer-1-3 | Two different "today's" rates on one screen | One printed today (floored, as the rail); the side-adverse rounding only works the results (§4.4). |
| dream-1-1 | "…you never owe more than your order takes" paraphrased Dream's amount subtitle | The gloss moves into an ⓘ on the position with the success lead's own wording; §7 bans `never (lose\|owe) more than` (§4.7). |
| newcomer-1-4 | The most you can lose said three ways; the 0.50 called "margin" and "allowance" | The review lead names the acknowledgement's figure; "margin for rate moves" everywhere; the learn sheet names it too (§4.8). |
| newcomer-1-5 | The early-close fee only clear after opening, and worded two ways | One line (`labels.earlyExitFeeLine`) on the review body, the success and the fine print, a loss-side version on the term step (§4.5, §4.8, §4.9). |
| newcomer-1-6 | "Tick the box to continue" did nothing while the box sat below the fold | It brings the box into view, focuses and lights it (§4.8). |
| newcomer-1-7 | Break-even vanished from the review glass; "(fixed 5.56% + fees)" beside a 5.56% break-even | The review and opening glass label the teal line break-even; the key says "(the fixed rate)" where the two read the same (§4.8). |
| newcomer-1-8 | "It's unlimited; you can revoke it in your wallet" alarmed without explaining | Reworded (§4.8). |
| fidelity-1-2 | Page text read through the translucent tab bar | The tab bar is solid and unblurred on this page (`styles/trade.css`). |
| fidelity-1-3 | Term table cut at 390; the rate card's live chip wrapped at ≤ 375 | The term risk clause moves under the table on phones (§4.5); the card header tracks tighter at ≤ 400 and ≤ 370 px so meta and chip share a row. |
| fidelity-1-4 | Target Down's panel cut at 360; the review's worked example under the bar at 360/375; the amount card ending on an empty rim | Down's spike line under the panel on phones (§4.6); the review lead's keeper parenthetical desktop-only and its up-to clause short; the amount sub back to four lines with phone rows starting 14 px above the neck, so the 390 fold falls on the sand and never on the top row's gain (R14). At 360 the review's worked example and the side step's Down title still sit under the bar (a seeded or tapped side is scrolled into view). |
| fidelity-1-5 | The Down chip wrapped under the card's meta | One row at 390 and 375 (tighter tracking); only a narrower phone wraps it, never truncating either. |
| fidelity-1-7 | The site's share banner above every connected screen and the success | Not rendered on `/get-started` (§3.11's no-Share rule). |
| F3 | A vertical swipe that began on the target line's band (off the grip) became a drag and committed on pointercancel | Only the grip drags on touch; off the grip only a still tap sets the target; a cancelled drag puts the value back and commits nothing (§4.6). |

### 1.9 Build review round 2 (the r2 app): every finding and its resolution

Same four lenses as §1.8. This round amends the sections it names and wins over §1.6–§1.8 and the prototype frames where they differ.

| # | Finding | Resolution |
|---|---|---|
| fidelity-2-1, newcomer-2-9, seeded-reveal | A side chosen before the step mounted was revealed by scrolling the h1 under the sticky site header (390) or off screen (375/360); the reveal also measured the arriving screen mid-rise (16 px off) | The seeded reveal never scrolls the question under the header (it stops 8 px below `.kv1h`), measures where the arriving screen will settle (the translations on the row and its ancestors are taken out), scrolls in page coordinates (so it takes over from the flow's scroll to the top), and stops once the user wheels, touches or presses a key. A tap still reveals its row in full (§4.4). |
| newcomer-2-1 | On a fee market the success compared Aave's average only with the fixed line, which is not where the position starts making money | Where fees part them, the success glass keeps a dashed teal break-even line and label ("4.17% BREAK-EVEN / FIXED 4.67% − FEES"), the phone legend names it, and the Follow beat says "Otherwise you're ahead while it averages below 4.17%, the fixed 4.67% less fees." (§4.9). |
| dream-2-1 | The side step auto-advanced 650 ms after a pick, with "Choose Up or Down" as a disabled instruction: Dream's direction-step rhythm, and the only step that moved on by itself | A pick only chooses, as on rate and term; "Continue with Up/Down" or Enter moves on. The timer and its race guards are gone; U/D still choose silently, 1/2 are dropped (§3.9, §4.4, row 18, A7). |
| dream-2-2 | The URL spelled Dream's flow (`step=direction/period/level/ticket`) | The ids stay internal (draft, analytics, code); the address bar spells the screens: `side`, `term`, `target`, `review`. Both spellings read back, so old links and harness URLs keep working (§1.3, `urlState.URL_STEP_NAMES`). |
| fidelity-2-2, fidelity-2-5 | Under 380 px the second rate card, the Down title, the third term and the review's worked example sat under the sticky bar | Under 380 px the `strip`, `side` and `sealed` glasses are shorter (`glassMath` `SHORT_PRESETS`), the card chrome and rows are tighter, the side/term/review cards drop the literal caption (the rate card keeps it, where it is taught), the rate note is one line ("Amber is Aave's rate now, not its average."), and the review lead is a touch smaller (§3.4, §3.10). |
| fidelity-2-3 | The stamp's final italic digit was sheared (gradient text paints only its box) | Italic gradient text gets inline padding for its overhang, given back with a negative margin (`.tg-stamp__t`, `.tg-cap__em`). |
| fidelity-2-4 | The desktop review's left column ran past the fold | At 1024 px and up the early-close fee line lives in the fine print only, the Allow description is two lines and the gaps are tighter, so the acknowledgement ends inside the first viewport (§4.8). |
| newcomer-2-2 | Two "most you can lose" figures; "if the rate moves" read as Aave's rate | One ceiling: the review glass's "most you can lose" is the acknowledgement's figure (`maxTotalIn`); the lead says "(up to $100.51 if the price moves before it lands)" and the acknowledgement "in case the price moves" (§4.8). |
| newcomer-2-3 | The phone sub spoke of one shared fixed rate while the rows showed two | Phone sub: "Up pays a fixed rate and receives Aave's; Down receives a fixed rate and pays Aave's. Only the difference is ever paid." With no side chosen, the glass names each side's fixed rate when they differ (`5.57% UP FIXED`, `4.86% DOWN FIXED`) (§4.4). |
| newcomer-2-4 | Preview figures changed by a hundredth at the amount step with no "about" | Side titles read "Pay about 5.57% fixed."; term cells read "≈5.57%" (§4.4, §4.5). |
| newcomer-2-5 | "Falls hard" / "short spike" with no mechanism on the main path | The amount sub and the review lead say how it closes early: "It closes early, losing all of it, if losses use up the collateral first: a sharp fall (Down: a short spike) in Aave's rate can do that." No trigger level is printed: liquidation works on the losses so far, so the all-lost average is not the early-close trigger (§4.7, §4.8). |
| newcomer-2-6 | "GAINS CAPPED AT 8.13%" beside "+$90.88 MOST YOU CAN MAKE" read as a cap on the return | The review walls say where they sit: `IF IT AVERAGES ≥ 8.13%` / `≤ 2.78%` (Down mirrored) (§3.6). |
| newcomer-2-7 | "You receive 4.67% and pay 5.10%, so you lose about $27.10" did not add up on a fee market | The stays line names the protocol fee where there is one: "…plus about $14.57 in fees, so you lose about $27.10." (§3.7). |
| newcomer-2-8 | The term step's "a 25% fee" read as 25% of the whole amount | The term step uses `labels.earlyExitFeeLine` (or the cut-a-loss line on a gain-capped market); the example reads "(if you're $20 down, closing costs about $25)" everywhere (§4.5). |
| newcomer-2-10 | Violet meant your target on steps 4–6 and Aave's average on success | Violet is the average it settles on and your guess at it, to the end: the success target stays violet (faint, dashed); Aave's average so far is Aave's rate, so amber. Key: "Amber is Aave's rate / Violet is your target" (§3.6, §4.6, §4.9). |
| quiet-toasts-global-swallow | A write started on another page lost its success toast on arriving at `/get-started` | The transactor snapshots the hold when a write starts and quiets a toast only when the hold existed then and now (`useTransactor`, `quietTxToasts`). |


### 1.10 Build review round 3 (final): every finding and its resolution

A first-timer, the PR reviewer bot and a code review of the r3 app. This round amends the sections it names and wins over §1.6–§1.9 and the prototype frames where they differ.

| # | Finding | Resolution |
|---|---|---|
| final-1 (blocking) | "Collateral plus small fees" understated the order: on a fee market (the 0.5%/yr mock) $14.57 of $100.01 is a protocol fee that never comes back | Wherever the total is explained, it is split from the quote (after a fill, from the receipt): "$83.76 collateral, a $1.68 bounty (returned unless it's liquidated) and a $14.57 protocol fee (never returned)"; without a protocol fee, "$98.04 collateral and a $1.97 bounty (returned unless it's liquidated)" (`labels.orderParts`, `AmountStep.OrderSplit`). The fee and the bounty round up to the cent and the collateral is the rest, so the three add up to the total as shown; a fee under a cent shows as $0.01. On the amount sub, the review's worked area (a line under the worked example: "The $100.01 is …", so the phone's worked example still clears the sticky bar; the lead keeps "Your order takes $100.01 (up to $100.51 if the rates move before your transaction lands)") and the success's Opened line ("Your order took $100.01 at block 21,034,118: …"); the learn sheet names the three parts in words. "Small" is never said. Phones beside a protocol fee leave the bounty's note to the fine print, so the split costs one short line (§4.7–§4.9). |
| final-2 (blocking) | The side step's reveal measured against the bar's current position and skipped the "already visible" check (wrong at ≥ 1024 px, where the bar is inline), and a tap on Down pushed the h1 under the translucent site header | The reveal runs only while the bar is sticky (below 1024 px) and only when the chosen row's bottom is actually under where the bar sticks; it never scrolls the question above the header (it stops 8 px below `.kv1h`) and never scrolls up against the user. At 360–390 the Down row's last line can stay under the bar after a tap: the question wins (§4.4). |
| final-3 (blocking, PR bot P2) | The quest modal could open before the intro's hold registered and stayed open, since a later hold never cleared it | The page holds first-visit overlays from its first render until the intro has decided, in a layout effect (`overlayHold.useOverlayHold`), so the hold is in place before QuestAnnouncement's passive effects of the same commit; and a hold that becomes active while the announcement is open puts it away without dismissing it (it comes back when the hold ends). Checked with the quest live: a fresh `/get-started` shows the intro and never the modal; Start, a returning reader and other pages show it as before (§5.3). |
| final-4 | At 1440 the side step's CTA sat flush with the viewport bottom, under the site's fixed desktop footer strip (868–900 px) | From 1024 px the flow fills the first viewport under the header (the compliance footer starts at the fold, not under the strip), `scroll-padding-bottom: 72px` keeps anything scrolled into view clear of it, and the side rows and notes are a little tighter so "Continue with Up/Down" ends at 860 px (§3.10). |
| final-5 | Phone glass cards labelled only even percents though five ticks were drawn | Phones label every whole percent when the ticks are at least 11 px apart (the 10 px text's height plus a pixel), else even ones only; desktop keeps 16 px (§3.5). |
| final-6 | "(if you're $20 down, closing costs about $25)" read as a $25 fee | "(if you're $20 down when you close, the fee adds $5, so you'd lose $25 in all)" everywhere it appears: the term step, the review, the success and the fine print (`labels.earlyExitExample`). |
| final-7 | "Price" (nothing is called a price) and "margin" (reads as collateral) on the review | The lead: "Your order takes $100.01 (up to $100.51 if the rates move before your transaction lands)."; the acknowledgement: "That is the $100.01 plus up to 0.50 USDC more if the rates move before my transaction lands."; the same words in the balance fault and the learn sheet; the E510 notice and chip say "The rates moved"; the fine print's row is "If the rates move". Never "allowance" for the 0.50 (that is step 1's word). |
| final-8 | The review dropped the amount step's "If it just stays at today's rate… you lose about $X" line | The review's worked example shows the stays line too (§4.8). |
| final-9 | The glass's "most you can lose" blanked (fell back to a lower figure) while a quote was updating | TradeOrder holds the last quoted ceiling with the figures it was quoted with, for the same amount, while a re-solve runs; the glass, the lead's "may take up to" and the acknowledgement keep it. Display only: the balance check and the buy use the live figures. |
| final-10 | From 1024 px the early-exit fee line was only in the collapsed fine print | It shows in the review body at every width (§4.8). The desktop acknowledgement now ends below the first viewport; the content wins over the build r2 fold rule. |
| final-11 | "In between, both sides lose a little" sat under rows saying Up loses about 17% at today's rate | "Break-even is the fixed rate after fees: 5.57% for Up, 4.86% for Down. Between the two, neither side comes out ahead: the gap is the fees." (no second sentence when the two read the same); the learn sheet says the same (§4.4). |

### 1.11 Build review round 4: every finding and its resolution

A first-timer at 390 (the default mock and the 0.5%/yr fee mock), a code review of the final round and a visual-fidelity pass. This round amends the sections it names and wins over §1.6–§1.10 where they differ.

| # | Finding | Resolution |
|---|---|---|
| r4-1 (blocking) | With a protocol fee the fine print counted the fee twice: "Returned when it ends, plus any gain or minus any loss. The 14.57 USDC protocol fee isn't returned.", while every gain and loss shown already takes it off (payoff's pnl, the break-even, the stays line) | The "What your order takes" row: "Comes back when it ends, plus any gain or minus any loss. Every gain and loss shown already counts the 14.57 USDC protocol fee." Without a fee: "Returned when it ends, plus any gain or minus any loss." (§4.8). |
| r4-2 (blocking) | "Only the difference is settled, added to or taken from your $100.01" (the amount ⓘ) and "…against your $100.01" (the success lead) sat beside "a $14.57 protocol fee (never returned)" | With a protocol fee both name the collateral: "…added to or taken from your $83.76 collateral." and "…settled, against your **$83.76** collateral." Without one they keep the total (§4.7, §4.9). |
| r4-3 | Phones beside a protocol fee dropped the bounty's note, so a first-timer could count the bounty as a second fee | Every phone says the bounty's note short, "(returned)", with or without a fee; from 761 px it stays "(returned unless it's liquidated)". Without a fee the 390 amount sub is back to five lines (§4.7). |
| r4-4 | The protocol fee went by several names ("in fees", "protocol fee", "the fees"), and nothing near the split said the results already count it | The stays line: "…plus the $14.57 protocol fee, so you lose about $27.10." (§3.7). The split's fee note: "(never returned, and already counted in every gain and loss shown)", on the review at every width and on the amount sub from 761 px (a phone's amount sub stays short; its stays line names the fee). The learn sheet says the same. |
| r4-5 | The side note's "Break-even is the fixed rate after fees" sat beside an equal fixed rate; on a fee market nothing on the side step said most of Up's stays loss is a one-off fee | "Break-even is the fixed rate: 5.57% for Up, 4.86% for Down. Between the two, neither side comes out ahead: the gap is the pool fee." With a protocol fee: "Break-even is the fixed rate after the protocol fee: 6.27% for Up, 4.16% for Down. Between the two, neither side comes out ahead. The protocol fee is paid once and is already in each result above." To keep "Continue with Down" above the site's strip at 1440 × 900 (860 px with the fee, 840 without), the counterparty note is one line there: "The other side is the Kairos pool: liquidity providers, not a trader." (§4.4). |
| r4-6 | The cut-a-loss line said "the fee" before naming it; and the early-exit fee is a share of what is settled (`Utils.calculateEarlyExitSettlement`), which leaves out a protocol fee that the page's "$20 down" counts | The cut-a-loss line names it: "…can only cut a loss (if you're $20 down when you close, a 25% fee adds $5, so you'd lose $25 in all)." Where the order pays a protocol fee (the side's preview on the term step, the quote on review and in the fine print, the fill on success): "Closing early in Portfolio costs a fee of 25% of what is settled at that point (if $20 is settled against you, the fee adds $5, so you'd lose $25 plus the protocol fee in all)." (`labels.earlyExitExample`; §4.5, §4.8, §4.9). |
| r4-7 | The acknowledgement mixed units: "I can lose up to 100.51 USDC… the $100.01 plus up to 0.50 USDC more" beside the lead's "$100.51" | In the lead's unit: "I can lose up to $100.51, even before it ends." Small: "That is the $100.01 plus up to $0.50 more if the rates move before my transaction lands." The fine print's table keeps "100.51 USDC" (§4.8). |
| r4-8 | Under 380 px the side glass labelled only 4% and 6% (its ticks are 10.5 px apart) | Phones label every whole percent when the ticks are at least 10 px apart (a 10 px digit is about 7 px tall); `glassMath.test` covers the short side card (§3.5). |
| r4-9 | After a Down pick on a phone (a tap or a seeded side), the Down row's risk clause stayed under the sticky bar at 390 and 360: the h1 clamp and the row could not both hold | The phone side step is shorter above the Down row: the side card drops the literal caption on every phone and its padding is 10/8 (8/6 under 380 px); the rows sit 8 px below the card and apart, with 8 px padding; under 380 px they are 6 px apart with 6 px padding, a 23 px title and tighter line heights. After a Down pick the whole Down row clears the bar with the h1 still 8 px under the header: row bottom 706 / bar 712 at 390, 668 / 680 at 375 (no clamp needed), 641 / 648 at 360 (§3.10, §4.4). |
| r4-10 | The translucent site header let the step rail show through, crisp, once a phone's side step scrolled | On this page `.kv1h` is solid base-100 with no backdrop filter, as the mobile tab bar already is (§3.10). |
| r4-11 | At 1440 × 900 the success with a protocol fee ran "See it in Portfolio" into the site's fixed bottom strip (888 vs 868) | From 1024 px the timeline's beats are tighter (20 px above, 12 px between, tighter date, title and text gaps), so the CTA ends at 813 px without a fee and 833 with one (it was 868 and 888). The harness checks every step's CTA bottom ≤ 860 at 1440 × 900 with the fee on (the review scrolls by design) (§3.10). |
| r4-12 | Desktop review: the split and the early-exit line pushed the acknowledgement further below the fold | From 1024 px the worked area, the counterparty, the early-exit and not-connected lines and the wallet track are tighter: the not-connected acknowledgement moves up 44 px (984 to 940 at 1440 × 900; 981 with the fee) and, connected (no "Next:" line), starts inside the first viewport. Not connected, it still starts below the fold; final-10 stands. |
| r4-13 | Phone review: the worked example's stays line sat across the sticky bar | The review's sealed card drops the literal caption on every phone, as the side card does, which lifts the stays line by about 20 px. The formula and its result clear the bar at every width; the stays line's last line can still sit under the bar at 360–390, where the page scrolls on to it (§4.8). |
| r4-14 | The focused amount field drew Aurora's square 3 px `:focus-visible` ring inside the rounded field | `.ts-amount__input:focus-visible` draws no box shadow; the field's own `:focus-within` ring is the focus mark (§4.7). |
| r4-15 (not changed) | The side step's preview figures differ by 0.01 from the amount and review figures (5.57 / 5.56), and its "about 17%" from the amount step's $15.91 | Previews are priced before the amount is known and say "about" (newcomer-2-4); a share rounds a loss up. Left as is. |
---

## 2. Element map: every Dream-derived element → its new form

Paths are relative to `packages/nextjs/components/trade/` unless they start with `app/`, `hooks/`, `utils/` or `styles/`. The numbers are the fingerprint audit's (`hourglass-brief.json` → `dreamFingerprint.elements[n]`). "WP" is the work package that builds it (§6.4).

| # | Current element (v2 file) | Verdict | New form | Lands in | WP |
|---|---|---|---|---|---|
| 0 | Navy night sky with stars (`ui/NightScene.tsx`, `.ts-sky*`) | replace | The Aurora atmosphere: delete `:root:has(.trade-scene) .aurora-deco { display:none }` so the site's own orbs come back (teal top-left, blue bottom-right, faint centre); add a scene-local **absolute** 64 px grid at 2.2% white with a radial mask; base `#08090E`. Phones: static, unblurred orbs and no noise. Down nudges the blue orb up; the lock brightens the teal orb for 1.2 s (desktop only). | `ui/Scene.tsx`, `styles/trade.css` | B |
| 1 | Glowing horizon band in the bottom third | replace | Removed. No landscape. Glow only in the orbs and the glass's halo. | `styles/trade.css` | B |
| 2 | Six centred step dots with a white pill (`ui/StepDots.tsx`) | transform | **Labelled rail**, six ruled columns `1 RATE · 2 SIDE · 3 TERM · 4 TARGET · 5 AMOUNT · 6 REVIEW`. Done columns: teal→blue rule, the answer in teal mono (`USDC · 5.10%`, `UP · PAY FIXED`, `30 DAYS · 5.56%`, `AVG 6.10%`, `$100 · 42,984 USDC`, `OPENED 14:02 UTC`), and they are buttons that jump back. Current: white rule, `now`. Upcoming: dim. Intro mode shows what each step decides. Phones: `← Back` and `2 of 6 · Side` over six segments labelled with **step names only** (never the answers, which would rebuild the sentence-pill row; the answers are the glass card's meta and chip). | `ui/StepRail.tsx` | B |
| 3 | Kairos header and mobile tab bar | keep | Unchanged. | — | — |
| 4 | Compliance footer | keep | Unchanged in function; copy and analytics attribute renamed (§4.9, §5). | `TradeFooter.tsx` | B |
| 5 | Narrow centred ~560 px column, same stack on every screen | transform | **Aurora split** at ≥1024 px: left column `minmax(0,1fr)`, the glass card 604 px on the right, gap 64, max width 1168. Below 1024 px one column in the per-step order of §3.10. | `TradeFlow.tsx`, `styles/trade.css` | E, B |
| 6 | Bold DM Sans question | transform | Instrument Serif 56/34 px with one italic teal→blue gradient phrase per screen, and a mono eyebrow `2 OF 6 · SIDE` with `← Back` on the right. | `ui/QuestionHeader.tsx` | B |
| 7 | Grey sub line | keep | Kept as the plain-words line (DM Sans, 62% ink), new copy. | `ui/QuestionHeader.tsx` | B |
| 8 | Mad-lib sentence ("I think [..] will average [..] … with [..]") | replace | **Deleted.** The recap is the rail plus the labelled lines on the glass. | — | E |
| 9 | Pill states (white-ring current, dashed empty, glass filled) | replace | Deleted with the sentence. Selection is the homepage rate-card gradient ring on rows. | `ui/ChoiceRow.tsx` | B |
| 10 | Arc drum wheel (`ui/WheelPicker.tsx` arc) | replace | **Rate cards**: a radiogroup of glass cards: token mark, `USDC`, "Aave v3 · borrow rate", live rate in **amber** mono, `NOW`, a 30-day amber sparkline and `30 DAYS 4.62–6.21%`. No history: no sparkline, "30-day range unavailable", never a synthesised line. Arrow keys and type-to-search kept. | `steps/RateStep.tsx`, `ui/RateCard.tsx`, `ui/ChoiceRow.tsx` | C, B |
| 11 | Selected-item glass capsule (`ui/GlassPill.tsx`) | replace | Deleted; the selected rate card is the selection (radius 16, 3% fill, gradient ring). | — | C |
| 12 | "● Live rates · scroll, drag or type a name" | replace | The thumbnail's chip `● LIVE ON ETHEREUM MAINNET` in the card header, plus the key line `AMBER ALWAYS MEANS AAVE'S RATE` under the cards. No hint. | `glass/GlassCard.tsx`, `steps/RateStep.tsx` | A, C |
| 13 | Type-to-search / keyboard | keep | Ported from WheelPicker into `ChoiceGroup` (`typeAhead`). | `ui/ChoiceRow.tsx` | B |
| 14 | Direction tray, two side-by-side cards | transform | **Two stacked rows**, no tray, **no glyph**: mono `UP`/`DOWN` eyebrow with an accent bar, serif "Pay 5.56% fixed." / "Receive 5.56% fixed.", then "You come out ahead if…" and today's clause (G13). Plus tapping the zone on the glass (G7). The h1 is "Pay or *receive fixed?*", never "up or down". | `steps/DirectionStep.tsx`, `glass/Hourglass.tsx` | C, A |
| 15 | Hockey-stick mini payoff chart (`ui/MiniPayoffChart.tsx`) | replace | Deleted. The glass's Up and Down zones are the picture. | — | A |
| 16 | Card footer: round arrow, "The rate will go up", "Pay fixed", boxed 1/2 chip | transform | Kairos order (side, mechanism, condition). No round arrow, no "will go up", no keycap. | `steps/DirectionStep.tsx` | C |
| 17 | Disabled cream CTA "Pick a side" | transform | `btn btn-primary` disabled look (solid `#0f2b27`, 42% ink), still focusable, reading "Choose Up or Down"; chosen: "Continue with Up". | `ui/FlowButtons.tsx`, `DirectionStep` | B, C |
| 18 | Auto-advance after picking a side | replace (build r2) | A pick only chooses, as on rate and term: the zone wash and the row selection play, and "Continue with Up/Down" or Enter moves on. | `DirectionStep` | C |
| 19 | Big rolling weekday date ("Wednesday, Nov 11") | transform | **Term table** row `30 days · 5.56% · Thu 12 Nov`. The date follows from the term and is never a hero. | `ui/TermTable.tsx` | C |
| 20 | Middot facts line under the date | transform | Split into the table row and the glass labels. No middot sentence. | `TermTable`, `Hourglass` | C, A |
| 21 | Curved timeline ruler with amber needle (`ui/ArcRuler.tsx`) | replace | Deleted. The term is the top bulb's sand, ticked `30D · 60D · 90D` on its wall. | `glass/Hourglass.tsx` | A |
| 22 | Hourglass markers under the ruler | replace | Deleted. | — | C |
| 23 | Ruler hint ("Drag or scroll the timeline…") | replace | Deleted. | — | C |
| 24 | Value drum with ghost values and curved rail (`steps/LevelStep.tsx`, WheelPicker rail) | replace | The **violet target line on the lower bulb is the slider** (`role="slider"`, pointer, wheel while focused, keys). Its grip is a plain dot at the line's right end (no capsule, no chevrons; 44 px invisible hit area). Its keyboard twin is the −/+ panel. | `glass/GlassSlider.tsx`, `steps/LevelStep.tsx` | A, C |
| 25 | Green glowing target card with italic serif label (`ui/TargetCard.tsx`) | transform | Plain glass panel: mono violet label `YOUR TARGET AVERAGE`, the value between − and +: Instrument Serif at rest, Space Mono with tabular figures while it moves (never a roll, §3.9). No tint, no glow, no ⓘ label. | `steps/LevelStep.tsx` | C |
| 26 | Stats card with Dream-blue value pills (`ui/StatList.tsx`) | replace | Deleted with its blue tokens. No facts list on the target step (A3). | — | B |
| 27 | Footnote "The USDC rate must average above … to profit." | transform | The glass labels `UP AHEAD ABOVE 5.57%` / `DOWN AHEAD BELOW 5.55%` and the side rows' plain line. | `Hourglass`, `DirectionStep` | A, C |
| 28 | Dotted-underline labels with ⓘ (`StatTip`) | keep | `StatTip` kept and restyled (Space Mono label, teal ⓘ) for the fine print; plus a quiet "How it works" link per step that opens `BottomSheet` with a `LearnPredict` `RULES` entry. | `ui/StatList.tsx` (StatTip only), `ui/LearnLink.tsx` | B |
| 29 | Big centred amount | keep | Instrument Serif 62/48 inside an always-on Aurora `<input>` (`aria-label="Amount in USDC"`; no tap-to-type button): teal caret, `USDC` unit, wallet balance in mono. | `steps/AmountStep.tsx` | C |
| 30 | "opens a 42,984 USDC position · max loss $100.01" | transform | Plain words in the sub-line, leading with what the order takes and what can be lost: "Your order takes $100.01, the closest amount the pool can price: collateral plus small fees. It backs a 42,984 USDC position. A sharp fall in Aave's rate (Down: a short spike) can close it early and lose all of it." The dollar limits are on the neck and floor. | `AmountStep` | C |
| 31 | Log amount ruler with amber needle | replace | **Quick chips** `$100 · $250 · $500 · Max` (not Dream's ruler labels), inline with the field; only in-bounds values; Max = min(wallet, term max), shown when the balance is known. | `ui/AmountChips.tsx` | C |
| 32 | Amber needle and accent (`--ts-needle`) | replace | Deleted. **Amber means Aave's rate only** (today line, sparklines, the live rate). | `styles/trade.css` | B |
| 33 | Payout simulator card (title, header, corner labels, guides, draggable dot) | transform | The **glass is the simulator**: the outcome rows tied to the lower bulb (a listbox; picking a row moves the target), the draggable target line, and the formula row (desktop: under the glass; phones: at the top of the card, so the screen never ends on a highlighted gain above the CTA). No chart corners, no dot. | `glass/OutcomeRows.tsx`, `glass/WorkedExample.tsx` | A |
| 34 | "Your return would be $119.43 [1.1×]" + "+$19.42 profit" | replace | No pill, no multiplier. The selected row plus the formula `42,984 USDC × (6.10% − 5.57%) × 30/365 ≈ +$18.72`. | `WorkedExample` | A |
| 35 | Cream "Continue ↵" pill with keycap | replace | `btn btn-primary` (mint gradient `#00ffc8 → #33ffd6`, ink `#08090E`, radius 14) plus the plain mono hint "Enter to continue". | `ui/FlowButtons.tsx` | B |
| 36 | Round dark-glass back button | transform | `← Back` in the eyebrow row (desktop) and the phone rail header; done rail columns jump back. Disabled while a transaction is pending. | `ui/QuestionHeader.tsx`, `ui/StepRail.tsx` | B |
| 37 | Enter to continue, sticky action bar | keep | `FlowBar` kept for **steps 1–5 only**. Sticky above the tab bar below 1024 px; inline under the left column at ≥1024 px. Review and success never register a CTA with it; they render their own `.ts-review-bar` (§6.1), so Enter can never press Allow or Open. | `FlowBar.tsx`, `ReviewStep`, `SuccessStep` | B, D |
| 38 | Printer bar ("Printing your ticket…" / "Your ticket is ready") | replace | Deleted. Status is the glass card's header chip (§4.8), no dot, never "ready". | `glass/GlassCard.tsx`, `steps/ReviewStep.tsx` | A, D |
| 39 | Paper feeding out of the slot | replace | "The neck opens" (§1.2, §3.9). | `glass/Hourglass.tsx` | A |
| 40 | Cream receipt with scalloped edge (`ui/Receipt.tsx`) | replace | No receipt. Review is the left column plus the sealed glass card; success is the same card, open and stamped. | `glass/GlassCard.tsx` | A |
| 41 | Ticket title "USDC 30D · Up · fixed 5.56%" | transform | Thumbnail-style mono meta top-left (`USDC · AAVE V3 · 30 DAYS · $100`) and a chip top-right (`UP · PAY FIXED`, `DOWN · RECEIVE FIXED`, `FIXED 5.56% LOCKED`). | `GlassCard` | A |
| 42 | Receipt restates the sentence ("You're calling that…") | replace | Deleted. Nothing restates the choices as a sentence. | — | D |
| 43 | Perforated divider with notches and logo | replace | 6–8% white hairlines only. | `styles/trade.css` | B |
| 44 | 3×2 stats grid with "Countdown ● 30 days" | transform | No grid. Review lead (§4.8): "Your order takes $100.01, collateral plus small fees, and you can lose all of it if Aave's rate falls hard. The most you can make is +$90.88. It ends Thu 12 Nov; you claim it in Portfolio then (a keeper may do it for you)." Other facts are glass labels and rail values. No countdown, no amber dot. | `steps/ReviewStep.tsx`, `SuccessStep` | D |
| 45 | Black action box "Open it from your wallet" with numbered steps | transform | `TWO STEPS IN YOUR WALLET`: a vertical dotted track on the page, states done / now / next; one `btn-primary` whose label is `ticketAction`'s, **verbatim**, with "Step 1 of 2" beside it. **Never boxed** in a dark inset card. | `ui/WalletTrack.tsx`, `ReviewStep` | D |
| 46 | Risk acknowledgement and "Before you open: what to know" | keep | Kept. DaisyUI `checkbox checkbox-sm checkbox-primary`; new wording "I can lose up to 100.51 USDC, even before it ends." with the 100.51 explanation. `TicketFinePrint` restyled, and WP-D rewrites the strings §4.8 lists (they hit the copy gate) and adds a claim line. | `ReviewStep`, `steps/TicketFinePrint.tsx` | D |
| 47 | Two tiny centred caveat lines at the receipt foot | transform | Moved into the amount sub-line and the review lead (side-specific: "a sharp fall" for Up, "a short spike" for Down), the fine print and the page footer. | `AmountStep`, `TradeFooter` | C, B |
| 48 | Position ID styled as Dream's "Ref" | transform | Success eyebrow `POSITION #1,284 · OPEN` with "Copy ID" and "View transaction ↗". | `SuccessStep` | D |
| 49 | Toolbar: View in Portfolio / Post / Share / Edit / New ticket | replace | **See it in Portfolio** plus one quiet link, **Open another position** (A8). | `SuccessStep` | D |
| 50 | Odometer digits on every value (`ui/RollingNumber.tsx`) | replace | **No digit rolls anywhere** (round 4, C1). Values update in place or crossfade in 120 ms. The target value switches to Space Mono with tabular figures while it moves and crossfades back to the serif on release (§3.9), so scrubbing never rolls digits (Dream's c_016 / `wheel_motion`). The lock chip **crossfades** (`OPENING` → `FIXED 5.56% LOCKED`). `RollingNumber.tsx` is deleted. FlipLine stays only on the h1 accent phrase, which holds no digits. | callers; delete in E | A, C, D, E |
| 51 | Blur cross-fade between steps (`StagePresence.tsx`) | transform | Only the left column moves: it rises 16 px (420 ms, 40 ms stagger) and descends on Back; ticket → success is a 150 ms crossfade. **At ≥1024 px the glass card never re-mounts**; only new marks draw in. Below that each step has its own card in its slot (§6.2). | `StagePresence.tsx`, `TradeFlow.tsx` | B, E |
| 52 | Six beats ending in a printed ticket | transform | Intro, six labelled steps, then a success state that teaches what happens next, ending on the open glass. | `TradeFlow.tsx`, `GetStartedIntro.tsx` | E |
| 53 | Dream palette tokens (`--ts-ink #f2f1ed`, cream, receipt, pill-blue, needle, sky) | replace | Aurora tokens only (§3.1). Teal = fixed/Up, blue = Down, amber = Aave's rate, violet = an average, grey = loss, red = faults only. | `styles/trade.css` | B |
| 54 | Up = mint, Down = blue | keep | Kept; Down blue is Aurora's `#00A3E0` fill with `#00d4ff` text. | `styles/trade.css` | B |
| 55 | Dream references in source and comments | replace | Scrubbed from `components/trade/**`, `styles/trade*.css`, `app/get-started/**`, `hooks/trade/**`, `utils/trade/**`, `utils/analytics/**`. Gate: `rg -i dream` returns nothing (§7). | all | every WP, final pass E |

**Residual echoes the judges found in hourglass v1** (all removed):

| # | Echo | Resolution |
|---|---|---|
| R1 | Target facts list Today / Break-even / From today (Dream c_016) | Deleted (A3). |
| R2 | "● Quote checked 14:01 UTC · Ready to open" row (printer bar) | Mono foot meta `QUOTE 14:01 UTC`, no dot, no "ready" (A1). |
| R3 | "LEFT ON THE GLASS 29d 23h 58m" (Dream "Countdown ● 63 Days") | Deleted (A2). |
| R4 | Amount stack in Dream's order (hero, stats, chips, scenarios, readout, CTA) | Field + chips + CTA; the what-if lives on the glass (A5). |
| R5 | Mini glass glyph in each side row (chart-in-card) | Deleted; zones on the big glass (A6, G7). |
| R6 | Keycap legends `[1][2]`, `[⏎]` | Plain "Enter to continue" (A7). |
| R7 | Success trio Portfolio / Share / Make another call | One primary + one quiet link (A8). |
| R8 | "call" as the user's noun; "Review my call"; "Your call, measured"; "on the clock" | Banned (A4, §4.1). |
| R9 | Term tiles with big serif numerals and mini glasses (big-date echo) | Term table (G10). |

**Residual echoes the adversary found in v2** (round 3; all removed):

| # | Echo | Resolution |
|---|---|---|
| R10 | Review lead "You put in $100.01: that is the most you can lose" (Dream: "You can never lose more than you put in.") | v2.1 "It posts $100.01 as collateral…"; v2.2 "Your order takes $100.01, collateral plus small fees, and you can lose all of it…". "put in" banned and gated (B1, C5). |
| R11 | Phone rail reading `USDC · UP · 30D · 6.10% · $100 · REVIEW` (the sentence pills, same values, same order) | Step names only at 390 (N1). |
| R12 | Target as a strike-price beat; "+0.53 pt past it" (heir of "+9% Increase") | Lesson-led h1, no distance caption (N2, N3). |
| R13 | Bare "Continue" + "Enter to continue" (Dream's "Continue ↵") | "Continue with 6.10%" (N4). |
| R14 | Amount ending on a highlighted gain just above the CTA (the slot of "Your return would be"); $50/$100/$250 chips | Formula at the top of the phone card; chips $100/$250/$500/Max (N5). |
| R15 | Reward rhythm: one object left, a stream from the neck like paper from the slot, a status roll in the top chrome | Lead visible from frame 0, stamp as the hero, stream drawn once then static, chip crossfade (N6). |
| R16 | "Up or down from here?" (Dream: "What's your prediction?") | "Pay or *receive fixed?*" (N7). |
| R17 | "THE GLASS YOU'LL FILL IN · ONE LINE PER ANSWER", "Each answer adds one line to the glass" (the fill-in mechanic in words) | "HOW TO READ THE GLASS"; "Each step marks the glass." (N8). |

**Residual echoes the adversary found in v2.1** (round 4; all removed):

| # | Echo | Resolution |
|---|---|---|
| R18 | Scrub-and-roll: the target value rolling digit by digit while the handle is dragged (c_016, `wheel_motion.png`, sheet_03 34-35) | No roll; Space Mono while moving, serif at rest; `RollingNumber` deleted; §7 motion gate (C1). |
| R19 | The violet capsule handle with ⌃⌄ chevrons on a slanted wall (c_016's capsule thumb on a curved rail) | A plain dot grip at the line's end (D2). |
| R20 | The target card's profit-condition footnote at 1440 (c_016's footnote slot) | The colour key line (D3). |
| R21 | "I can lose all I put in" above the final CTA (Dream's "You can never lose more than you put in") | "I can lose up to 100.51 USDC, even before it ends."; "put in" banned outright (D8, C5). |

**Files deleted** in WP-E's integration commit, once nothing imports them: `ui/NightScene.tsx`; `ui/WheelPicker.tsx` (its hooks move to `ui/hooks.ts`, type-ahead to `ChoiceGroup`); `ui/ArcRuler.tsx`, `ui/rulerMath.ts`, `ui/rulerMath.test.ts`; `ui/GlassPill.tsx`, `ui/SentencePills.tsx`, `ui/MiniPayoffChart.tsx`, `ui/DirectionCard.tsx`, `ui/TargetCard.tsx`, `ui/StepDots.tsx`; `ui/PayoutSimulator.tsx` (pointer/wheel/key code moves to `glass/GlassSlider.tsx`); `ui/TicketPrinter.tsx`, `ui/TicketToolbar.tsx`; `ui/Receipt.tsx`; `ui/RollingNumber.tsx`; `steps/TicketStep.tsx` (split into `steps/ReviewStep.tsx` and `steps/SuccessStep.tsx`); `app/trade/` (moved to `app/get-started/` by WP-0). `StatList` (the component) goes; `StatTip` stays. Every interim prop and re-export in the §6.4 table goes in the same commit.

---

## 3. Visual system

### 3.1 Tokens (`styles/trade.css`, scoped under `.trade-scene`; WP-B owns the file)

**Keep:** the Aurora dark block on `html:root:has(.trade-scene), .trade-scene` (`--color-*`, `--kv1-*`); the `@layer` order statement; `.trade-scene p { margin: 0 }`; the forced dark `color-scheme`.

**Delete:** every `--ts-sky-*`, `--ts-ground`, `--ts-star*`, `--ts-cream*`, `--ts-back*`, `--ts-receipt*`, `--ts-pill-*`, `--ts-current*`, `--ts-dash`, `--ts-wheel-*`, `--ts-needle`, the old `--ts-disabled-*`; every rule that uses them; `.ts-dots`, `.ts-sentence*`, `.ts-wheel*`, `.ts-ruler*`, `.ts-dir-tray`, `.ts-receipt*`, `.ts-printer*`, `.ts-toolbar*`, `.ts-kbd-enter`; and `:root:has(.trade-scene) .aurora-deco { display:none }`. Change `:root:has(.trade-scene) { background }` to `var(--color-base-100)`.

**Add** (raw colours live only in this file, per the house rule; components use classes and these tokens):

| Token | Value | Meaning |
|---|---|---|
| `--ts-ink` / `-2` / `-3` / `-4` / `-5` / `-6` | white at .95 / .78 / .62 / .46 / .30 / .12 | text ramp (`-4` labels, `-5` dim, `-6` rules) |
| `--ts-line` / `--ts-hair` | `rgba(255,255,255,.08)` / `.06` | borders / hairlines |
| `--ts-card` / `--ts-card-2` / `--ts-card-solid` | `.03` / `.05` white, `rgba(14,16,24,.88)` | glass fill / hover / phone cards (no blur) |
| `--ts-fixed` / `--ts-fixed-2` | `var(--color-primary)` `#00ffc8` / `#33ffd6` | fixed line, Up, selection, gains |
| `--ts-cyan` | `var(--color-secondary)` `#00d4ff` | gradient end, Down text |
| `--ts-down` | `#00A3E0` | Down zone fill |
| `--ts-float` | `var(--color-warning)` `#FBBF24` | **Aave's rate only** |
| `--ts-avg` | `#B4A2FF` (landing `--l-accent-3`) | an average: your target, the average so far |
| `--ts-loss` | `rgba(255,255,255,.40)` | loss bars (never red) |
| `--ts-grad` | `linear-gradient(135deg,#00ffc8,#00A3E0)` | accent phrase, done rules, selected ring |
| `--ts-btn` | `var(--kv1-gradient-green)` | primary CTA |
| `--ts-btn-off` / `--ts-btn-busy` | `#0f2b27` / `#123631` | solid disabled and busy CTA (never translucent over content) |
| `--ts-r-card` / `-glass` / `-btn` / `-input` / `-pill` | 16 / 20 / 14 / 12 / 999 px | radius scale |
| `--ts-ease` | `cubic-bezier(.16,1,.3,1)` | all motion |

Tone classes stay: `.ts-tone-up` → `--ts-fixed`, `.ts-tone-down` → `--ts-cyan`.

**Stylesheets, one owner each,** all imported by `app/get-started/layout.tsx`: `styles/trade.css` (WP-B: tokens, scene, rail, header, buttons, rows), `styles/trade-glass.css` (WP-A), `styles/trade-steps.css` (WP-C), `styles/trade-review.css` (WP-D), `styles/trade-intro.css` (WP-E). Each is scoped under `.trade-scene` and uses only `--ts-*` tokens.

### 3.2 Type scale

| Role | Face | Desktop | Phone (≤760) | Notes |
|---|---|---|---|---|
| Intro h1 | Instrument Serif 400 | 72 / .98, −.025em | 46 / 1.0 | gradient italic phrase |
| Step h1 (`h1.ts-question`) | Instrument Serif 400 | 56 / 1.02 | 34 / 1.05 | one gradient phrase |
| Eyebrow | Space Mono caps | 11, +.16em | 10.5 | accent dash; `← Back` right |
| Sub line | DM Sans | 16.5 / 1.55, ink-3 | 14.5 / 1.5 | figures inline in Space Mono |
| Row title (side) | Instrument Serif | 30 | 25 | |
| Term table term | Instrument Serif | 23 | 21 | other cells Space Mono 14/13 |
| Data, chips | Space Mono | 13–15 | 12.5–14 | |
| Glass label value / name / sub | Space Mono 700 / 400 caps / 400 caps | 14 / 10.5 / 10.5 | 12.5 / 10 / 10 | **10 px minimum**; names at `--ts-ink-4`, subs at `--ts-ink-3` (about 5:1 on the phone card; never `-5`) |
| Outcome rows | Space Mono | 12.5, captions 10.5 caps | 11.5, captions 10 | |
| Amount field | Instrument Serif | 62 | 48 | input, no roll |
| Target value | Instrument Serif at rest; **Space Mono 700, tabular figures, violet while it moves** | 64 (mono 42) | 46 (mono 32) | updates in place, never rolls; crossfades back to the serif 120 ms after release (§3.9) |
| Lock stamp | Instrument Serif italic, gradient | 56 | 42 | the hero of the lock; the time only, with `UTC · date` and the block in Space Mono under it |
| CTA | DM Sans 600 | 16 | 16 | |

### 3.3 Materials

- **Glass card:** 3% fill, 8% border, radius 20, `backdrop-filter: blur(22px)` above 760 px only (`--ts-card-solid` on phones), a teal→cyan 1 px top highlight, a faint teal corner glow. Inside: header row (meta + chip), the glass, then a caption row or a foot row separated by a hairline.
- **Rows** (rate cards, side rows, term rows, outcome rows): radius 16 (term table 16 outer, rows flush; outcome rows 8), hover fill 5%, selected = the homepage gradient ring (`kh-rate-card__shimmer` recipe) or, in tables, a 3 px inset teal bar. No inner glow.
- **Chips:** radius 999, Space Mono caps 11 / 10, 1 px border. Live chip: pulsing teal dot (`kh-pulseGlow` 2 s). Status chips: no dot; busy adds `loading loading-spinner loading-xs`.
- **Buttons:** `btn btn-primary` height 52 / 50, radius 14, mint gradient, dark ink. Disabled and busy are **solid** (`--ts-btn-off`, `--ts-btn-busy` with a 25% teal border) so the sticky bar never shows content through it. Text links: DM Sans, ink-2, dotted underline.
- **Hairlines** only. No perforations, scallops, notches or paper.

### 3.4 The glass geometry (from `public/logo.svg`)

The logo's outline is `M30 15 L70 15 L50 50 L70 85 L30 85 L50 50 Z`: bar-to-bar height 70, half-width 20, one neck point at mid-height. The glass uses that exact shape, scaled by its height `h` and placed by its centre `cx` and top `top`:

- half-width `hw = h × 20/70`; neck `= top + h/2`; floor `= top + h`; each bulb is `h/2` tall;
- outline points `(cx−hw, top) (cx+hw, top) (cx, neck) (cx+hw, floor) (cx−hw, floor) (cx, neck)`, round joins;
- wall offset from the centre at height `y`: `hw × |y − neck| / (h/2)`;
- the bars are the outline's own top and bottom edges, **flush with the corners, no overhang**, stroked heavier (8 px desktop, 5 px phone) with the logo's `#00ffc8 → #00d4ff` gradient along x; the outline stroke is 2.6 / 2 px with the diagonal gradient;
- glass material: a white-to-transparent body fill, a 6% inner outline, one 10% highlight streak on the upper-left wall; on desktop only, a blurred teal outline (`feGaussianBlur` 6) and a halo ellipse. **No SVG filters below 761 px.**

The SVG is drawn **1:1 in CSS pixels** (`viewBox` = pixel size, never scaled by CSS), so every label size in §3.2 is the rendered size. Presets (`glassMath.GLASS_SIZES`):

| Preset | Used for | SVG W × H | `h` | `cx` | `top` |
|---|---|---|---|---|---|
| `desktop` | the aside card at ≥ 1024 px (one geometry, never re-mounts); slot cards from 761 to 1023 px | card inner width (556) × 452 | 400 | 142 | 20 |
| `strip` | phone rate, term | container width × 180 | 150 | 78 | 14 |
| `side` | phone side (build r1: shorter, so both side rows' titles clear the sticky bar at 390) | container width × 156 | 130 | 72 | 10 |
| `sealed` | phone review and opening | container width × 198 | 150 | 78 | 14 |
| `target` | phone target | container width × 214 | 186 | 84 | 14 |
| `rows` | phone amount (rows from 14 px above the neck; build r1) | container width × 312 | 252 | 96 | 22 |
| `stamp` | phone success and the lock (beside the stamp) | 132 × 214 | 180 | 66 | 18 |
| `intro` | phone intro | 128 × 214 | 186 | 58 | 12 |

On phones the label column is `W − (cx + hw + 16)` and follows the container width (a `ResizeObserver` on the card). Below a 320 px container (a phone under 380 px, build r2) `strip`, `side` and `sealed` use shorter presets: 148 × `h` 130, 128 × `h` 112, 174 × `h` 130. Between 360 and 374 px the `rows` preset moves `cx` to 90 and narrows the bars to 40 px; the label renderer wraps a name under its value when the column is narrower than 180 px.

### 3.5 The lower bulb: scale, ticks, labels

**Scale.** The lower bulb maps a rate to a height, increasing upwards, **never flipped**: `y(r) = floor − (r − lo) / (hi − lo) × h/2`.
- From the amount step on, `[lo, hi]` comes from `summarize(quote)`: Up `[lossEdgeWad, gainEdgeWad]` (floor = all lost, neck = gains stop); Down `[gainEdgeWad, lossEdgeWad]` (floor = gains stop, neck = all lost). When `!summary.maxGainReachable` (Down cut off by Aave's 0% floor), the floor is `rateFloorWad` and its label is `BEST CASE · 0.00% · +$X` from `bestCaseGain`.
- Before the amount step, the same edges come from `useSidePreview(...).summary` for the chosen side and term (Up and the default term on the rate step). Because collateral and the pool's cap both scale with notional, the edges barely depend on the amount: **the glass does not rescale as you type**; only the dollar labels and row values change. Preview-derived figures are stated with "about" in sentences (existing rule) until an amount exists.

**Ticks.** Whole percents on the left wall (half-percent minor ticks on desktop only). A tick label is drawn for every whole percent when ticks are at least 16 px apart on desktop, or 10 px on phones (final round and round 4: the prototype's small cards label 7%…3%, the short side card too), otherwise for even percents only; nothing within 8 px of the neck. 10.5 / 10 px, 50% ink.

**Literal caption.** Desktop: SVG text centred 27 px under the floor bar, `↑ AAVE'S RATE, AVERAGED OVER THE TERM`. Phones: an HTML caption under the glass, literal meaning first: `↑ Aave's average over the term (lower glass)`.

**Line split.** Lines sit at their exact heights; they are never nudged. When Aave's-rate line (amber, dashed) and an average line (the violet target, or success's faint target) are closer than 6 px on phones or 8 px on desktop, today's line is drawn on the **left half** of the bulb (left wall to centre) and the average on the **right half** (centre to right wall, where the slider handle is). Both stay readable at their real heights; their labels still go through `placeLabels`. This happens in practice: Down's default target (break-even − 0.5 pt) often lands within 0.1 pt of today. `glassMath.splitLines(lines, minGap)` is pure and tested.

**Labels and de-collision** (`glassMath.placeLabels(items, { minGap, twoLineGap, top, bottom })`). Labels sit in a column right of the glass (`LX = cx + hw + 30` desktop, `+ 16` phone), each joined to its line's right end by a dotted elbow leader in its colour at 50%.
- Minimum gap: 26 px desktop, 18 px phone; a two-line label (value + sub) needs 36 / 34 px.
- A forward pass pushes labels down, a backward pass pulls them up inside `[top, bottom]`. `bottom` reserves 20 px (phone) / 22 px (desktop) when the lowest label has two lines, so its second line never meets the caption (the reason the review card uses the 198 px `sealed` preset).
- If the labels cannot all fit, drop by priority, lowest first: zone labels < term label < today < fixed / break-even < target < walls. A dropped number must still be visible in the outcome rows or the left column.
- Pure and unit-tested at 360, 390 and 1440 widths (no overlap, every gap ≥ minGap, dropped set matches priority).

### 3.6 Marks by step

| Mark | Rate | Side | Term | Target | Amount | Review / opening | Success |
|---|---|---|---|---|---|---|---|
| Amber today line (dashed) + label | ✓ `5.10% AAVE'S RATE NOW` | ✓ | ✓ | ✓ | ✓ (row) | ✓ `AAVE NOW` | – |
| Ghost term line `THE TERM · STEP 3` | ✓ | ✓ (desktop) | – | – | – | – | – |
| Teal fixed line + label | – | ✓ `5.56% FIXED · 30 DAYS` | ✓ | ✓ labelled `5.57% BREAK-EVEN / FIXED 5.56% + FEE` | ✓ (row) | ✓ | ✓ `FIXED · LOCKED` |
| Up / Down zones, fee gap hatched | – | both; chosen 100%, other 30%; tappable | chosen 55% | chosen 55% | chosen 90% | chosen 85% | 55% |
| Zone labels | – | `UP AHEAD ABOVE 5.57%`, `DOWN AHEAD BELOW 5.55%` | – | – | – | – | – |
| Top-bulb sand (term) + ticks | – | – | ✓ ticks 30D/60D/90D, label `30 DAYS THE TERM / ENDS THU 12 NOV 2026` | label `30 DAYS THE TERM` | ✓ | ✓ | slightly lower, surface dips |
| Violet target line | – | – | – | ✓ with a dot grip (slider) | ✓ (row, selected) | ✓ `YOUR TARGET` | violet, faint and dashed, `6.10% YOUR TARGET` (build r2: violet is the average it settles on and your guess at it, to the end) |
| Neck / floor wall labels | – | – | – | – | as rows | ✓ `+$90.88 MOST YOU CAN MAKE / IF IT AVERAGES ≥ 8.14%`, `−$100.51 MOST YOU CAN LOSE / IF IT AVERAGES ≤ 2.74%` (build r2: the loss is the acknowledgement's ceiling, `maxTotalIn`) | – |
| Outcome rows | – | – | – | – | ✓ | – | – |
| Neck seal | – | – | – | – | – | dashed ring; desktop label left of the neck `SEALED UNTIL YOU OPEN` | open |
| Stream + average-so-far mark | – | – | – | – | – | – | ✓ stream (drawn once, then static) to an **amber** dot at today's rate (Aave's rate as it has run, build r2), `5.10% AAVE'S AVERAGE SO FAR / DAY 0 OF 30` |
| Break-even once open | – | – | – | – | – | – | where fees part it from the fixed rate: a dashed teal line, `4.17% BREAK-EVEN / FIXED 4.67% − FEES` (build r2) |
| Stamp | – | – | – | – | – | – | ✓ |

### 3.7 Up and Down states (both rendered: `side-*`, `term` / `term-down`, `target` / `target-down`, `amount-*`, `review-allow` / `review-down`, `success` / `success-down`)

| | Up (pay fixed) | Down (receive fixed) |
|---|---|---|
| Chosen zone | above the Up break-even, mint (`gUp`) | below the Down break-even, blue `#00A3E0` |
| Neck (top of the lower bulb) | **gains stop** `≥ 8.14% · +$90.88` · "most you can make" (teal) | **all lost** `≥ 8.38% · −$100.01` · "most you can lose" (white) |
| Floor (bottom bar) | **all lost** `≤ 2.74% · −$100.01` | **gains stop** `≤ 2.98% · +$90.88` (cyan); or `BEST CASE` when `!maxGainReachable` |
| Rows, top to bottom | gains stop, a jump 7.00%, your target 6.10%, break-even 5.57%, today's rate 5.10%, a fall 4.00%, all lost | all lost, a jump 7.00%, break-even 5.55%, today's rate 5.10%, your target 5.05%, a fall 4.00%, gains stop |
| Default target | `levelMath.defaultTarget`: break-even + 0.5 pt, rounded up to the 0.05 grid (6.10%) | break-even − 0.5 pt, rounded down (5.05%; 0.05 pt from today in the fixture, so the line split applies) |
| Formula | `notional × (target − breakEven) × days/365` (`… (6.10% − 5.57%) … ≈ +$18.72`) | `notional × (breakEven − target) × days/365` (`… (5.55% − 5.05%) … ≈ +$17.66`) |
| Today's clause in the side row | "If it stays at today's 5.10%, you lose about 17% of your amount." | "If it stays at today's 5.10%, you make about 15% on your amount." |
| Stays line | "…you pay 5.56% and receive 5.10%, plus the $0.36 protocol fee, so you lose about $16.61." | "…you receive 5.56% and pay 5.10%, plus the $0.36 protocol fee, so you make about $15.89." (`payoffAtAverage(today)` in money, build r1; the protocol fee named where there is one, build r2, by its own name, round 4) |
| Chip / rail / orbs | `UP · PAY FIXED`, teal rail value | `DOWN · RECEIVE FIXED` at every width, cyan rail value (desktop), blue orb rises |
| Term table header | `TERM · YOU PAY · ENDS` | `TERM · YOU RECEIVE · ENDS` |
| Review and success | neck `+$90.88 MOST YOU CAN MAKE`, floor `−$100.01 MOST YOU CAN LOSE`; review lead "…you can lose all of it if Aave's rate falls hard…"; "You pay 5.56% fixed and receive Aave's USDC rate…" | neck `−$100.01 MOST YOU CAN LOSE / ALL LOST AT 8.38%`, floor `+$90.88 MOST YOU CAN MAKE / GAINS STOP AT 2.98%`; review lead "…you can lose all of it: a short spike in Aave's rate can close it early…"; "You receive 5.56% fixed and pay Aave's USDC rate…"; CTA "Open Down position · 100.01 USDC" |
| Risk line (amount sub, review lead and footer, success timeline) | "A sharp fall in Aave's rate can close it early…" | "A short spike in Aave's rate can close it early…" (and the target step's bold sub-line, §4.6) |
| `!canProfit` | no gain tint; the side row says "At today's fees this side can only lose."; the review lead uses its only-lose variant | same |

### 3.8 Outcome rows and the worked example (`glass/OutcomeRows.tsx`, `glass/WorkedExample.tsx`)

- **Rows** from `glassMath.outcomeRows(summary, quote, todayWad, targetWad, side)`: the two walls, break-even, today, your target, plus **a jump** (the whole percent nearest the midpoint between `max(today, breakEven)` and the upper wall) and **a fall** (the whole percent nearest the midpoint between the lower wall and `min(today, breakEven)`). A jump or a fall is dropped when it is within 0.25 pt of another row. The target, break-even and today never drop: today and the target can sit 0.05 pt apart (the Down fixture), and both rows stay, each with its own leader. Phones show five rows (walls, break-even, today, target).
- Each row's result is `pnlForDisplay(payoffAtAverage(quote, rateWad).pnl)`. Walls use `summary` (`maxGain` / `bestCaseGain`, and the loss of the whole `totalIn`). Bars: `bar = pnl / max(maxLoss, bestCaseGain)`, so it stays in −1..1 even when the best gain exceeds the most you can lose. The bar column has a **fixed width** (desktop grid `60px 86px 1fr 62px` on a 286 px row; phone 58 px), and the longest bar is half the column minus 4 px (26 px desktop, 25 px phone), so no bar meets its value. Teal to the right of a zero axis for gains, `--ts-loss` grey to the left for losses. **Never red.** Captions: `GAINS STOP`, `A JUMP`, `YOUR TARGET`, `BREAK-EVEN`, `TODAY'S RATE` (never a bare "today", which reads as "I am down $16.61 today"), `A FALL`, `ALL LOST`.
- **Layout.** Desktop: rows evenly spaced from the neck to the floor, with dotted leaders at 45%. Phones: rows evenly spaced from **14 px above the neck** to the floor (build r1; at 30 px the top row's gain sat at the 390 fold, R14) (the top row is the neck's own wall row), with **solid** leaders at 70% opacity and a dot at both ends, so no row reads as belonging to the top bulb. Each leader ends at a dot at the row's exact height on the right wall. Header `IF AAVE'S RATE AVERAGES…` (phone `IF IT AVERAGES…`).
- The rows are a `role="listbox"` labelled "If Aave's rate averages"; ↑/↓ move the selection; choosing a row writes `targetWad` through TradeFlow's `onTarget(wad, "row")` (the same value the slider writes). The target row is selected (violet inset bar).
- **The target shown.** `buildGlassModel` resolves `displayTargetWad = targetWad ?? defaultTarget(side, breakEvenWad, rateFloorWad)`, the same fallback TradeOrder's `simAvg` had (`TradeOrder.tsx:305-310`). The fallback's anchor follows LevelStep's v2 rule (`LevelStep.tsx:51-58`): the side's break-even when the preview is priced, **today's rate when the preview is `unavailable` or `oracleInvalid`**, and nothing while it is loading (so a slow preview never anchors on today and then jumps). It is display-only: it writes no flow state and never touches the acknowledgement or the lock. The first drag, key, −/+ or row pick writes `targetWad`. So a deep link or reload that reaches `amount` or `ticket` without visiting `level` (`clampStep` allows it) still shows the target row, the formula and review's example. **Clamp:** a restored `targetWad` outside the current wall domain `[loWad, hiWad]` is shown clamped to the nearer wall. The slider's range is the walls (`levelBounds`' old 25% cap no longer applies), and the stored value is left alone until the user moves it.
- **Worked example** (`YOUR TARGET, WORKED OUT`; review: `IF IT AVERAGES YOUR TARGET, 6.10%`): `{notional} USDC × ({target} − {breakEven}) × {days}/365 ≈ {pnl}` in Space Mono (Down: `({breakEven} − {target})`), target violet, break-even teal, result teal (or ink for a loss). Under it, a **key line** names both rates, so break-even is never an unexplained number next to a fixed rate one point lower: `6.10% YOUR TARGET · 5.57% BREAK-EVEN (FIXED 5.56% + FEES)` (Down: `5.55% BREAK-EVEN (FIXED 5.56% − FEES) · 5.05% YOUR TARGET`), mono caps 10.5/10 px, the rates in their colours. The operands are display-rounded (notional to whole units, rates to 0.01% via `RATE_DISPLAY_STEP_WAD`), and at $100 a 0.01% rounding alone moves the product by about $0.35. So **the UI always shows "≈", and the result is always the row's `payoffAtAverage` value, never the product of the shown operands.**
  - **Test** (`glassMath.test.ts`): from the exact WADs, `|notionalWad × (targetWad − breakEvenWad) × termSec / YEAR_SEC − payoffAtAverage(quote, targetWad).pnl| ≤ $0.02` for every fixture (Up and Down, several sizes up to the term max, targets inside the walls). It never compares the displayed operands.
  - **Capped:** a target beyond the gain wall shows `… ≈ +$103.51, capped at +$90.88` and the result is `maxGain` (`bestCaseGain` for Down when `!maxGainReachable`). A target beyond the loss wall shows `… capped at −$100.01, all lost`.
  - **`!canProfit`:** no target can show a gain, so the example switches to today: title `IF IT STAYS AT TODAY'S 5.10%`, `{notional} USDC × ({today} − {breakEven}) × {days}/365 ≈ −$16.61` (Down mirrors).
  - **Placement:** desktop, at the foot of the card under the glass. Phones, at the **top** of the amount card, above the glass and its rows, so the screen ends on the rows and the caption, never on a highlighted gain just above the CTA. Review shows it in the left column under the card.
- The stays line (§3.7) follows the formula.

### 3.9 Motion (easing `--ts-ease`)

| Moment | Motion |
|---|---|
| Step change | Only the left column moves: outgoing fades 160 ms; incoming rises 16 px over 420 ms, eyebrow → h1 → sub → controls, 40 ms apart. Back reverses. The h1 accent phrase rolls up in a fixed cell (FlipLine, 500 ms; words only, never a digit). Ticket → success is a 150 ms crossfade, not a rise. **At ≥1024 px the glass card never re-mounts**; below that each step's slot card mounts with its step, with the earlier marks settled and only this step's marks drawing in. |
| A mark is added | Lines draw from the centre outwards (`stroke-dashoffset`, 500 ms); the label fades in 120 ms later. Zones wash out from the fixed line, up or down, over 350 ms. |
| Rail | A finished column's rule fills left→right (300 ms); on desktop its answer fades in under the name (phones show names only). |
| Term change | The top bulb's sand surface eases to its new height (500 ms). No stream, no pouring: nothing passes the neck before opening. |
| Target drag | The violet line follows the pointer 1:1 and snaps to 0.05%; only the line, its label, the selected row, the formula and the panel value re-render (`targetLive` LiveValue); the flow state commits on release or keyup. **The value never rolls.** While it moves (pointer down, a key held, wheel, −/+ held) it is shown in Space Mono 700 with tabular figures (so the width never jitters) and updates in place on every snap, with `DRAGGING · 6.35%, ABOVE BREAK-EVEN 5.57%` under the panel (`aria-live` off; the slider's `aria-valuetext` carries it). 120 ms after release it crossfades back to the Instrument Serif value. The grip is a plain dot that gains a ring while focused or dragging (`png/target-drag-*`). |
| Numbers in general | **No digit animates in columns and no digit blurs mid-change, anywhere on `/get-started`** (the odometer was Dream's signature). A changed figure is replaced in place, or crossfades in 120 ms as a whole string. FlipLine is used only for the h1 accent phrase, which holds no digits. |
| Outcome row pick | The target line springs to the row's rate (260/22); the highlight slides between rows (220 ms). |
| Side pick | The zone wash plays; nothing moves on until Continue or Enter (build r2). Tapping a zone runs the same `pick()` as tapping its row (through `pickRef`, §6.3). On phones the chosen row scrolls into view above the sticky bar, when its bottom is hidden (§3.10). |
| Waiting (`opening`, Safe queued, re-quoting) | **The glass does not move.** DaisyUI `loading-spinner` in the CTA and the chip only. |
| **The neck opens** | 0 ms (the mined event): three rings expand from the neck to r 38 / 64 / 96 px (600 ms, ease-out; ×.55 on phones); the stream draws from the neck to the average mark (400 ms) and then **holds as a static dotted line (no loop)**; the header chip **crossfades** (200 ms) to `FIXED 5.56% LOCKED`; the success column crossfades in (150 ms) and focus moves to its h1. 450–1250 ms: the stamp rises from the neck point to its slot (scale .6 → 1, opacity 0 → 1, 800 ms). 1400 ms: the rings settle to one faint ring; the `AAVE'S AVERAGE SO FAR · DAY 0 OF 30` label fades in. Desktop: teal orb +.1 opacity for 1.2 s. Plays once per transaction hash (`playedLocks`, §6.2); any later mount shows the settled state. |
| Ambient | Live dot pulse (2 s). Orbs float on desktop only (existing Aurora decorations). |
| **Reduced motion** | Marks appear without drawing; step changes and the lock are 150 ms crossfades to the final state; the stream is a static dotted line; orbs static. Drag and keys still work. |

### 3.10 Mobile (360–390, checked at 360, 375, 390)

- 16 px gutters; no horizontal scroll from 360 to 430; site header, a sticky CTA bar above the tab bar (`FlowBar` on steps 1–5; `ReviewStep`'s and `SuccessStep`'s own `.ts-review-bar` on review and success, §6.1), and the page footer at the end of the content (168 px bottom padding so nothing hides under the bar).
- **Sticky bars are opaque:** `FlowBar` and `.ts-review-bar` paint solid `--color-base-100` behind the CTA and the "Step 1 of 2" caption, with only a 14 px fade above the button, so no page text ghosts through.
- **Side:** choosing a row (tap, zone tap, U/D, the arrows) scrolls it into view when its bottom is hidden behind the bar (`scroll-margin-bottom` = bar height + 12 px, `scrollIntoView({ block: "nearest" })`, instant under reduced motion), so the chosen row's consequence and today's clause are visible (`png/side-down-390.png` is after that scroll).
- The rail shows **step names only** (a finished segment: teal→blue rule, name in ink-3; current: white rule, name in ink; upcoming: dim). The answers live in the glass card's meta line and chip, never as values under the segments.
- No blur, noise, backdrop filters or SVG filters. The stream still animates (one stroke) unless reduced motion.
- **Text never below 10 px** (checked by `shoot.js` on every screen). Tap targets ≥ 44 px. The Enter hint is hidden on `(hover: none)`.
- **Order per screen** (question = eyebrow/rail, h1, sub):

| Screen | Order below 1024 px |
|---|---|
| Intro | eyebrow, h1, live chip + rate, lead, card "How to read the glass" (glass `intro` with numbered markers 1–5, marker 4 on both the neck and the floor, + the ordered list), "What you need" card, links, Terms note, footer (restriction, full form), sticky Start |
| Rate | question, glass card (`strip`, caption, amber-line note), rate cards, key line, quiet line, sticky CTA |
| Side | question, glass card (`strip`, header "TAP A ZONE OR A ROW"), side rows (each with today's clause; both rows' titles above the sticky bar; the chosen row scrolls fully into view), fee note (break-even after fees), counterparty, sticky CTA |
| Term | question, glass card (`strip`, term ticks), term table, end preview, sticky CTA |
| Target | question (Down: with the bold spike line), glass card (`target`, dot grip), value row `YOUR TARGET AVERAGE − 6.10% +`, quiet hint (while dragging: the mono `DRAGGING …` line), teaching sketch + key, sticky CTA |
| Amount | question, field, chips (one row, equal widths), glass card: header, **worked example + key line + stays line**, glass (`rows`) with outcome rows, caption; sticky CTA |
| Review | question, lead (with the side's risk line and the claim line), glass card (`sealed`, walls), worked example + key line, counterparty, (not connected line), wallet track, acknowledgement, fine print, footer (side-specific risk line), **ReviewStep's own** opaque sticky bar: CTA + "Step 1 of 2" under it |
| Success | rail "Done · 6 of 6", eyebrow, h1, lead (on screen from the lock's first frame), stamp card (meta `USDC · 30D · UP`, `stamp` glass + the stamp as the hero + legend `━ FIXED · ┄ YOUR TARGET (ink) · ● AAVE'S AVERAGE SO FAR (violet)`), timeline (its second beat opens with the side's risk line), quiet link, footer, SuccessStep's own sticky "See it in Portfolio" |

- **Under 380 px (build r2):** the `strip`, `side` and `sealed` glasses use `glassMath`'s `SHORT_PRESETS` (148 / 128 / 174 px tall), the card's vertical padding is 10/8, the side, term and review cards drop the literal caption (the rate card keeps it; round 4: the side and review cards drop it on every phone, §1.11), the rate note is one line, rate cards and side rows are 2–4 px tighter, and the review lead is 14.5/1.45. At 360×780 the second rate card's name, the Down title, the third term and the review's worked example (formula and result) clear the sticky bar.
- **Fit targets at 390×844:** on rate, side, term, target and amount the first control is visible without scrolling, and on side both rows' titles are (proved by the `*-390.png` viewport shots). Intro, target, amount, review and success scroll (`*-390-full.png`).

### 3.11 Not in v1

Light mode (the scene stays forced dark, as in v2); a client-side image export; Share and Post on success (and never later beside the success pair: with them it rebuilds Dream's toolbar); a Portfolio glass.

---

## 4. Copy

### 4.1 Voice and rules

A warm, plain friend talking to a smart newcomer: second person, present tense, sentences under ~20 words, one idea per line, numbers with units from the live quote, `labels.ts` rounding (never in the user's favour), explain a thing before naming it, no exclamation marks, no emojis. One italic gradient phrase per screen, shown below as `*…*`. Time words (moment, Kairos) appear only at the two ends: the intro and success.

**Banned in user-facing copy** (gate in §7): call, calling (about the user's choice); ticket, print; "pick a" as an instruction; "where will"; "your return would be"; "you'd get back"; "max loss"; countdown; "left on the glass"; "on the clock"; pour, sand; **"put in" in any form** (Dream's money verb: "how much do you want to put in", "you can never lose more than you put in"; v2.2 rewords the acknowledgement, the fine print and the amount input's `aria-label`, so it has no allowed hit); "from here"; "get fixed"; "one line per answer", "fill in" (about the glass); "live rates ·"; "scroll, drag"; "from today"; "settles to your wallet"; new ticket; Post, posts, posted (as the user's money verb; say what the order **takes**); Edit (as an action); bet, odds, wager, win, guaranteed, risk-free, prediction market; ready (as a status); indicative; **"only the average counts", "the only thing that counts"** (an absolute that hides early close; say what it **settles on**, and qualify it where it is taught).

**Settlement versus early close.** Wherever the copy teaches that the average is what settles (intro item 2, term sub, target h1, sub and sketch, fine print), the same screen says that a sharp move can still close the position early. The risk line is side-specific wherever a side is known: Up "a sharp fall in Aave's rate", Down "a short spike in Aave's rate".

The figures below are the prototype fixture; the build reads every number live.

### 4.2 Intro (`GetStartedIntro.tsx`) · `png/intro-*`

- Eyebrow: `— GET STARTED · ABOUT 3 MINUTES`
- H1: Make your first *rate trade.*
- Chip: `● LIVE ON ETHEREUM MAINNET` (from `targetNetwork.name`; testnets add "test network"), then "Aave's USDC borrow rate **5.10%**" (amber mono, `useCurrentReferenceRate`).
- Lead: "Six short steps. You'll see your break-even and the most you can lose before you sign anything."
- **What you'll learn** (numbers match the markers on the glass, and each number wears its line's colour: 1 amber, 2 violet, 3 teal, 4 white, 5 teal, so the list is the colour key):
  1. **What you're trading.** Aave's borrow rate, and why it moves.
  2. **What it settles on.** Aave's average, not where the rate ends. A sharp move can still close it early.
  3. **Up or Down.** Pay a fixed rate, or receive one.
  4. **Your limits.** Break-even, and the most you can lose or make. (Phone: "The neck and the floor: the most you can make or lose.")
  5. **How long it runs.** The top holds the term: 30, 60 or 90 days.
- Glass callouts (desktop): `1 AAVE'S RATE, LIVE` · `2 ITS AVERAGE OVER THE TERM: WHAT IT SETTLES ON` · `3 UP OR DOWN: ABOVE OR BELOW THE FIXED LINE` · `4 YOUR LIMITS: THE NECK AND THE FLOOR` (two leaders, one to each) · `5 THE TERM: 30, 60 OR 90 DAYS, IN THE TOP`. Phone markers: 1 today, 2 target, 3 fixed, **4 on the neck and on the floor**, 5 on the sand. Card header `HOW TO READ THE GLASS` (no chip; phone header adds the key `AMBER: AAVE'S RATE`). Caption: *Kairos* is Greek for the right moment. / "Here's how to act on one." Key: `AMBER ALWAYS MEANS AAVE'S RATE`.
- **What you need** (a neutral bullet until met, never an empty checkbox; a teal tick when connected and the balance is read):
  - **A wallet on Ethereum.** You only connect at the last step.
  - **USDC or USDT.** We start you at $100. You can change it. (The market minimum is shown live when it is above $100.)
  - **A little ETH for fees.** Two transactions the first time: a one-time Allow, then Open.
  - (Prod, only when `needsEarlyAccess() && !hasEarlyAccess()`) **An access code or invite link.** A `?rid=` visit fills it in for you.
- Note: "When you connect, you'll accept the Terms and sign a free message. It costs no network fee."
- Restriction (footer, also on phones): "Not available to U.S. persons or in restricted regions." If `useConnectGate().blockedLabel` is set, it shows here and Start reads "Not available in your region" (disabled).
- Testnet only: "Practising on a test network? Get test USDC →" (`/faucet`).
- CTA: **Start**. Links: "Connect now (optional)" (ConnectGate) · "Read Swaps 101 first" (`/learn`). Footer: "Done this before? Use the full order form →" (`/predict`).

### 4.3 Rate · 1 of 6 (`steps/RateStep.tsx`) · `png/rate-*`

- Eyebrow `1 OF 6 · RATE`, right `← Intro`.
- H1: Which rate are you *watching?*
- Sub: "You trade one of Aave's live borrow rates: what borrowers pay right now. They move with demand, block by block." (It says this is the rate being traded, which the h1 leaves implicit.)
- Cards (radiogroup "Rate to trade"): `USDC` · `AAVE V3 · BORROW RATE` · `5.10%` · `NOW` · `30 DAYS 4.62–6.21%`. No history: "30-day range unavailable", no line.
- Key: `AMBER ALWAYS MEANS AAVE'S RATE`
- Quiet: "You aren't buying a token. You're taking a view on this rate. How it works" (link opens the sheet with the four learn points).
- CTA **Continue with USDC**; none chosen: **Choose a rate**. Hint "Enter to continue".
- Glass card: meta `USDC · AAVE V3`, chip `● LIVE ON ETHEREUM MAINNET`; labels `5.10% AAVE'S RATE NOW`, `THE TERM · STEP 3`. Caption: "Each step marks the glass. This line is where Aave's rate is right now, not where it will average." Phone: caption `↑ Aave's average over the term (lower glass)` and the note "The amber line is Aave's rate now, not its average over the term."

### 4.4 Side · 2 of 6 (`steps/DirectionStep.tsx`) · `png/side-up-*`, `png/side-down-*`

- H1: Pay or *receive fixed?* (Never "up or down from here": that anchors the choice on today's rate, while both sides are measured against the fixed line.)
- Sub: "The 30-day fixed rate is about 5.56%. Up pays it and receives Aave's rate; Down receives it and pays Aave's rate. Only the difference is ever paid." Phones (build r1), three lines, the rows carrying each side's rate: "Up pays the 30-day fixed rate and receives Aave's rate; Down receives it and pays Aave's rate. Only the difference is ever paid." A side already chosen when the step mounts (the draft, or Back from the term step) is scrolled clear of the sticky bar once its row has its figures, as a tap does, but never so far that the h1 goes under the site's sticky header (it stops 8 px below it), and not once the user has wheeled, touched or pressed a key. Build r2: the phone sub is "Up pays a fixed rate and receives Aave's; Down receives a fixed rate and pays Aave's. Only the difference is ever paid." (each side has its own rate; the rows and the glass name them). A pick only chooses; a pick while the screen fades is ignored.
- Rows (radiogroup "Your side"):
  - `UP` · "Pay about 5.56% fixed." (build r2: a preview's rate says "about") · "You come out ahead if Aave's rate averages above 5.57%. If it stays at today's 5.10%, you lose about 17% of your amount." then the side's risk clause in the row's caption size (phones: on its own line).
  - `DOWN` · "Receive about 5.56% fixed." · "You come out ahead if it averages below 5.55%. If it stays at today's 5.10%, you make about 15% on your amount." then the side's risk clause.
  - **Today's clause** (G13; build r1 replaces "a little"): the preview's `payoffAtAverage(previewQuote, today).pnl` as a share of what the order takes (`maxLoss`), rounded against the buyer: a loss → "you lose about 17% of your amount" (rounded up, at least 1%); a gain → "you make about 8% on your amount" (rounded down; "under 1%" below one); within 0.01% → "you about break even". The result is worked at today rounded against the side (`todayForDisplay`), but **today itself is printed once for the whole screen**, floored like the rail, the rate card and the glass (`glassMath.todayRateText`), so the rows and the glass never show two different "today's" rates. Today's figure is amber. Hidden while today's rate or the preview is loading.
  - Paused: "Pricing is paused for this side right now." (disabled). `!canProfit`: "At today's fees this side can only lose." (replaces the whole line).
- Fee note (hatched swatch), round 4: "Break-even is the fixed rate: **5.57%** for Up, **4.86%** for Down. Between the two, neither side comes out ahead: the gap is the pool fee." With a protocol fee: "Break-even is the fixed rate after the protocol fee: **6.27%** for Up, **4.16%** for Down. Between the two, neither side comes out ahead: the gap is the pool fee and the protocol fee. The protocol fee is paid once, up front, and is already in each result above." (the second sentence only when the two differ at display precision.) (The one place that explains why the side rows say 5.57% next to a 5.56% fixed rate.)
- Counterparty (`LP` tag): "The other side is the Kairos pool: liquidity providers, not a trader." (round 4: one line at 1440, §1.11; was "The other side is always the Kairos pool: liquidity providers, not another trader.")
- CTA **Continue with Up** / **Continue with Down** (the only way on, with Enter: a pick never moves on by itself, build r2); none: **Choose Up or Down**; paused: **Pricing paused for this side**.
- Glass: zone words `UP` / `DOWN` inside the bulb; labels `5.56% FIXED · 30 DAYS`, `5.10% AAVE'S RATE NOW`, `UP AHEAD ABOVE 5.57%`, `DOWN AHEAD BELOW 5.55%`; chip `YOUR SIDE · UP` / `YOUR SIDE · DOWN`. Caption: "The fixed line splits the lower glass. Tap Up or Down on the glass, or choose a row." Phone card header: `TAP A ZONE OR A ROW`. With no side chosen and the two fixed rates apart, the glass labels both: `5.57% UP'S FIXED · 30 DAYS` and `4.86% DOWN'S FIXED · 30 DAYS` (phone `UP FIXED` / `DOWN FIXED`; build r2).

### 4.5 Term · 3 of 6 (`steps/PeriodStep.tsx`) · `png/term-*`

- H1: Choose how long *it runs.*
- Sub: "Each term has its own fixed rate. It settles on Aave's average across the whole term, not where the rate ends."
- Table (radiogroup "Term"), header `TERM · YOU PAY · ENDS` (Down: `YOU RECEIVE`): `30 days · 5.56% · Thu 12 Nov` / `60 days · 5.67% · Sat 12 Dec` / `90 days · 5.74% · Mon 11 Jan`. A term without early exit adds the tag `NO EARLY EXIT`. Closed term: `#trade-closed-notice` "The 30-day USDC market just closed to new positions. Choose another term."
- End preview: "When it ends, you claim it in Portfolio. Closing early in Portfolio costs a fee of 25% of your gain or loss at that point (if you're $20 down when you close, the fee adds $5, so you'd lose $25 in all)." (final round; round 4: where the side's preview has a protocol fee, "…costs a fee of 25% of what is settled at that point (if $20 is settled against you, the fee adds $5, so you'd lose $25 plus the protocol fee in all)", and the cut-a-loss line names the fee, "a 25% fee adds $5", §1.11) (`labels.earlyExitFeeLine`, build r2; a gain-capped market, read for the chosen term: "Closing early in Portfolio can only cut a loss (…)."; fee 0: "Closing early in Portfolio has no fee."; `!earlyExitAllowed`: "This term can't be closed early.") Term cells read "≈5.56%" (a preview, build r2). Phones (build r1): the sub's risk clause moves to the start of this line, so the three-row table clears the sticky bar at 390.
- CTA **Continue with 30 days**.
- Glass: ticks `30D · 60D · 90D`; label `30 DAYS THE TERM / ENDS THU 12 NOV 2026`; chip `UP · PAY FIXED` / `DOWN · RECEIVE FIXED` (`term-down` renders the Down header and chip). Caption: "The top of the glass holds the term. It starts to run at the block you open in, and not before."

### 4.6 Target · 4 of 6 (`steps/LevelStep.tsx`) · `png/target-*`, `png/target-down-*`

The screen leads with the lesson, not with "set a target": it is an optional guess that only drives the examples. The lesson is about **settlement**, and the screen says on the spot that early close is different (round 4, C2).
- H1: It settles on the *average.*
- Sub: "A spike late in the term barely moves Aave's 30-day average. Make a guess at that average: it only drives the examples on the next step and doesn't change the trade." **Down adds, in bold:** "A short spike in Aave's rate can still close a Down position early, and you would lose your whole amount." (Phones, build r1: the same bold sentence sits under the −/+ panel, so the panel clears the sticky bar at 360.)
- Panel: `YOUR TARGET AVERAGE` · − `6.10%` + · aside (desktop) "Drag the violet line on the glass, or use − and +. Steps of 0.05."; phone hint "Drag the violet line, or use − and +." While it moves, the value is Space Mono and the line under it reads `DRAGGING · 6.35%, ABOVE BREAK-EVEN 5.57%` (Down: `BELOW BREAK-EVEN 5.55%`); §3.9.
- Teaching sketch, **every width**, under the panel: a 64 px sketch (flat amber path with a late spike, flat violet average) and its key: "**Amber**: Aave's rate, day by day. **Violet**: its average over the term." then, Up: "The late spike hardly moves it, but a sharp move against you can still close a position early."; Down: "The late spike hardly moves it, but a big enough spike can still close a Down position early."
- Prefilled with `defaultTarget` (Up 6.10%, Down 5.05%), as today, so the CTA alone moves on.
- CTA **Continue with 6.10%** (the current value; it follows drags and keys). Never a bare "Continue".
- Glass: `6.10% YOUR TARGET AVERAGE`, `5.57% BREAK-EVEN / FIXED 5.56% + FEE` (Down: `5.55% BREAK-EVEN / FIXED 5.56% − FEE`), `5.10% AAVE'S RATE NOW`, `30 DAYS THE TERM`. Caption (desktop), the colour key, not a profit condition (that footnote was c_016's slot, and the side rows already say it): "**Amber** is Aave's rate now. **Violet** is an average: here, your guess at it. **Teal** is break-even." **No distance caption** (no "+0.53 pt past it").
- Slider: `role="slider"`, `aria-label="Your target average"`, `aria-valuetext="6.10%, above break-even 5.57%"` (Down: "5.05%, below break-even 5.55%").

### 4.7 Amount · 5 of 6 (`steps/AmountStep.tsx`, `glass/OutcomeRows.tsx`) · `png/amount-up-*`, `png/amount-down-*`

- H1: Choose your *amount.*
- Sub (final round: the split replaces "collateral plus small fees"): "Your order takes **$100.01**, the closest amount the pool can price: **$83.76** collateral, a **$1.68** bounty (returned unless it's liquidated) and a **$14.57** protocol fee (never returned). It backs a **42,984 USDC** position ⓘ. It closes early, losing all of it, if losses use up the collateral first: a sharp fall in Aave's rate can do that." (build r2: the mechanism, with no trigger level, which would not be honest: liquidation works on the losses so far) The ⓘ (`StatTip`, build r1) carries the newcomer gloss: "Rates are paid on that size. Only the difference is settled, added to or taken from your $100.01." (round 4: with a protocol fee, "…from your $83.76 collateral") (Never "you never owe more than…": that paraphrases Dream's amount subtitle, and the §7 gate bans `never (lose|owe) more than`.) (Down: "…: a short spike in Aave's rate can do that.") $100.01 is the quote's `totalIn` = collateral + bounty + protocol fee (`payoff.ts:435`), the same `maxLoss` figure review and success show; "as collateral" alone would be loose. When it equals the typed amount the first sentence is "Your order takes **$100**: collateral plus small fees." Preview-only figures keep "about".
- Field `$100` · `USDC` · `WALLET 1,240.00` (connected) / `WALLET —`. An **always-on `<input>`** (`inputMode="decimal"`, `aria-label="Amount in USDC"` with the token's symbol, `data-step-focus`); the v2 tap-to-type button (`button[title='Tap to type an amount']`, `AmountStep.tsx:63-103`) is removed, so the PNGs, §6.1 and the harness agree. Chips `$100 · $250 · $500 · Max` (in-bounds only).
- Quiet (desktop): "The glass shows what $100 can do: its neck and floor are your limits, and each row reads off the lower glass."
- Rows (Up): `≥ 8.14% GAINS STOP +$90.88` · `7.00% A JUMP +$50.52` · **`6.10% YOUR TARGET +$18.72`** · `5.57% BREAK-EVEN $0.00` · `5.10% TODAY'S RATE −$16.61` · `4.00% A FALL −$55.47` · `≤ 2.74% ALL LOST −$100.01`. Down: `≥ 8.38% ALL LOST −$100.01` · `7.00% A JUMP −$51.23` · `5.55% BREAK-EVEN $0.00` · `5.10% TODAY'S RATE +$15.89` · **`5.05% YOUR TARGET +$17.66`** · `4.00% A FALL +$54.76` · `≤ 2.98% GAINS STOP +$90.88`.
- Worked example with its key line (§3.8; phones: at the top of the card) and the stays line (§3.7).
- Faults: TradeOrder's wording in place (e.g. "Your wallet needs a little ETH to pay Ethereum's network fee."), each with its action link.
- CTA **Continue to review**: TradeOrder overrides `continueAction`'s enabled label "Continue" exactly as it overrides it with "Print my ticket" today (`TradeOrder.tsx:592-621`). Busy and disabled labels come from `continueAction`, verbatim (e.g. "Enter an amount").

### 4.8 Review · 6 of 6 (`steps/ReviewStep.tsx`) · `png/review-nc-*`, `png/review-allow-*`, `png/review-down-*`, `png/opening-*`

- H1 (`#trade-ticket-title`, **visible**): Check it, then *open it.*
- **Final-round lead** (wins over the text that follows): "Your order takes **$100.01** (up to **$100.51** if the rates move before your transaction lands)." then the build r2 lead from "It closes early…". The worked example carries the stays line; under it, the split: "The **$100.01** is **$83.76** collateral, a **$1.68** bounty (returned unless it's liquidated) and a **$14.57** protocol fee (never returned, and already counted in every gain and loss shown)." (round 4: phones say the bounty's note short, "(returned)"); the early-close fee line shows at every width (§1.10, §1.11).
- **Build r2 lead**: "Your order takes **$100.01** (up to **$100.51** if the price moves before it lands), collateral plus small fees. It closes early, losing all of it, if losses use up the collateral first: a sharp fall in Aave's rate can do that. (Down: a short spike in Aave's rate can do that.) The most you can make is **+$90.88**. It ends **Thu 12 Nov**; you claim it in Portfolio then." The keeper is the fine print's at every width. The 0.50 is "a margin in case the price moves" (never "the rate", which on this page is Aave's). At 1024 px and up the early-close fee line is the fine print's only, and the Allow description is "Lets Kairos take USDC only when you open a position. It has no cap, so you do it once; remove it any time (e.g. at revoke.cash)."
- Lead (r1), Up: "Your order takes **$100.01** (at most **$100.51** if the rate moves), collateral plus small fees, and you can lose all of it if Aave's rate falls hard. The most you can make is **+$90.88**. It ends **Thu 12 Nov**; you claim it in Portfolio then (a keeper may do it for you)." Down: "Your order takes **$100.01**, collateral plus small fees, and you can lose all of it: a short spike in Aave's rate can close it early. The most you can make is **+$90.88**. It ends **Thu 12 Nov**; you claim it in Portfolio then (a keeper may do it for you)." `!canProfit`: "At today's fees this can only lose. Your order takes $100.01, collateral plus small fees, and you can lose all of it." Build r1: the lead names the acknowledgement's figure in its parenthesis (from the same `maxTotalIn`), so lead, glass and acknowledgement agree; the 0.50 is a "margin for rate moves" everywhere (acknowledgement, balance fault, learn sheet), never an "allowance", which is wallet step 1's word. Phones leave "(a keeper may do it for you)" to the fine print, so the worked example clears the sticky bar. After the counterparty line the body says what closing early costs (`labels.earlyExitFeeLine`): "Closing early in Portfolio costs a fee of 25% of your gain or loss at that point (if you're $20 down when you close, the fee adds $5, so you'd lose $25 in all)." (gain-capped: "Closing early in Portfolio can only cut a loss (if you're $20 down when you close, the fee adds $5, so you'd lose $25 in all).") The claim clause answers "what do I do when it ends?" before the user signs.
- Worked example: `IF IT AVERAGES YOUR TARGET, 6.10%` / `42,984 USDC × (6.10% − 5.57%) × 30/365 ≈ +$18.72` / key line `6.10% YOUR TARGET · 5.57% BREAK-EVEN (FIXED 5.56% + FEES)` (Down: `IF IT AVERAGES YOUR TARGET, 5.05%` / `… × (5.55% − 5.05%) × 30/365 ≈ +$17.66` / `5.55% BREAK-EVEN (FIXED 5.56% − FEES) · 5.05% YOUR TARGET`). Where break-even and the fixed rate read the same at display precision the key says `5.56% BREAK-EVEN (THE FIXED RATE)`, never "(fixed 5.56% + fees)". Build r1: the review and opening glass draw the teal line at the side's **break-even** and label it `BREAK-EVEN` (sub `FIXED 5.56% + FEE` only where the two differ), as the target step does, so the number the intro promises before you sign stays on the glass.
- Counterparty: "The other side is the Kairos pool."
- Not connected, above the track: "Next: choose your wallet, accept the Terms and sign a free message. Then you come back here to open."
- `TWO STEPS IN YOUR WALLET`:
  - **1 Allow USDC** `ONCE`: "Lets the Kairos contract take USDC only when you open a position. It has no cap, so you won't need to do this again; you can remove it any time (for example at revoke.cash)." (build r1) Done: "Done. You allowed USDC."
  - **2 Open position**: "One transaction. It takes $100.01 and starts your 30 days at that block. Your wallet adds a small ETH network fee." While `isBuying`: spinner + `CONFIRM IN YOUR WALLET · THEN USUALLY UNDER A MINUTE` (`useSwapOrder` exposes only `isBuying`, which covers both the wallet prompt and the network wait, so the line names both). Mined: "Confirmed in block 21,034,118."
- Acknowledgement (round 4, in the lead's unit): "I can lose up to $100.51, even before it ends." Small: "That is the $100.01 plus up to $0.50 more if the rates move before my transaction lands." (final round; build r2 said "a 0.50 USDC margin in case the price moves") (100.51 is `maxTotalIn`; $100.01 the quoted `totalIn`.) Existing suffixes kept (" It can't be closed early." / " Closing early can only cut a loss."). Harness selector: `label:has-text('I can lose up to')`.
- Disclosure: "Before you open: what to know ▾" (`TicketFinePrint`). **WP-D rewrites these strings** (each hits the §7 gate or contradicts §4.1), and changes nothing else in its content:

  | `TicketFinePrint.tsx` | Old | New |
  |---|---|---|
  | `:55` | "Only the rate's average over the whole {term} counts, not where it ends." | "It settles on the rate's average over the whole {term}, not where it ends. Early close is different:" |
  | `:56-58` | "…the position is closed and you lose all you put in, even if the rate recovers later." (+ Down: " A short spike in Aave's rate can do this.") | "If losses before the end use up your collateral, the position is closed early and you lose everything your order took, even if the rate recovers later." (+ Up: " A sharp fall in Aave's rate can do this."; Down: " A short spike in Aave's rate can do this.") |
  | `:67` | "Quoted from today's rates and fees, not a promise. Numbers move until your transaction confirms." | "Quoted at the current rates and fees, not a promise. Numbers move until your transaction confirms." |
  | (new, after the early-exit line) | — | "When it ends, claim it in Portfolio (a keeper may do it for you)." |
  | `:179` (`Row` label) | "What you put in" | "What your order takes" |
- CTA: **`ticketAction`'s label, verbatim; ReviewStep never overrides it** (`ticketAction.ts` gets comment edits only, and `ticketAction.test.ts` passes unchanged). In order: **Connect wallet** (`ConnectGate`'s `connectLabel`) → "Tick the box to continue" (rule 8) → **Allow USDC** (rule 11) → busy **Approve in your wallet…** (rule 10) → **Open Up position · 100.01 USDC** / **Open Down position · 100.01 USDC** (rule 14) → busy **Opening your position…** with a spinner (rule 12). "Step 1 of 2" / "Step 2 of 2" sits beside it (phone: under it): 1 for `action === "approve"` and rule 10, 2 for `action === "submit"` and rule 12, hidden otherwise. `ticketAction`'s own `helper` text is not shown (the wallet track says the same). Rule 8, "Tick the box to continue", is the one disabled label that does something (build r1): pressing it scrolls the acknowledgement into view, focuses its box and lights it for 1.4 s (a pulse only without reduced motion), because the box is below the fold on every phone. Helper while screening (existing): "Finishing wallet checks. If your wallet asks you to sign the Terms, please do."
- **Where the CTA lives:** inside `ReviewStep`'s section, in its own `.ts-review-bar` (sticky above the tab bar below 1024 px, inline at desktop). It is never registered with `FlowBar`, so the flow's Enter handler cannot press it (§6.1). The buy button stays inside `ConnectGate` and keeps the `.ts-cta` class.
- Footer (review): "Gains are capped. A sharp fall in Aave's rate can close it early." (Down: "…A short spike in Aave's rate can close it early.") · "Use the full order form →". `TradeFooter` takes an optional `side`.
- Glass card: meta `USDC · AAVE V3 · 30 DAYS · $100`; foot `QUOTE 14:01 UTC` (fresh; also held, frozen, while opening) / `UPDATING` (re-solving) and `OTHER SIDE · KAIROS POOL`. The quote time is **client-stamped** by TradeOrder when its quote key changes (`useSwapOrder` exposes no quote time); it is display-only and never feeds the lock stamp. No transaction hash is shown before the receipt: the transactor returns it only after `waitForTransactionReceipt` (`useTransactor.ts:161,240`).
- **Header chip ladder** (Space Mono caps; no dot; never "ready"). It has only states the order can detect, and it stays in the card header's right corner (never a full-width status bar):

  | State (source) | Chip |
  |---|---|
  | quote shown | `UP · PAY FIXED` / `DOWN · RECEIVE FIXED` |
  | `isApproving` | `ALLOWING USDC` + `loading-spinner` |
  | `isBuying` (wallet prompt and network wait; not separable) | `OPENING` + `loading-spinner` |
  | Safe queued | `WAITING ON YOUR SAFE'S OWNERS` |
  | unconfirmed | `SENT · NOT CONFIRMED YET` |
  | maybe through | `IT MAY HAVE GONE THROUGH` |
  | fault | short form from `FAULT_STATUS`; "Check the ticket" becomes "Check the details" |
  | mined | `FIXED 5.56% LOCKED` |

### 4.9 Success (`steps/SuccessStep.tsx`) · `png/success-*`, `png/lock-*`

- Eyebrow `— POSITION #1,284 · OPEN`, right "Copy ID" · "View transaction ↗". No readable event: `— OPENED`.
- H1 (`#trade-success-title`): Your fixed rate is *locked in.* (Not "Your rate is locked in", which can read as a locked return.)
- Lead Up: "You pay **5.56%** fixed and receive Aave's USDC rate on **42,984 USDC** until **Thu 12 Nov**. Only the difference is settled, against your **$100.01**." Down: "You receive **5.56%** fixed and pay Aave's USDC rate on **42,984 USDC** until **Thu 12 Nov**. Only the difference is settled, against your **$100.01**." (round 4: with a protocol fee, "…against your **$83.76** collateral")
- Timeline (`ui/NextTimeline.tsx`):
  - `TODAY · TUE 13 OCT` **Opened** "Your order took $100.01 at block 21,034,118: $83.76 collateral, a $1.68 bounty (returned unless it's liquidated) and a $14.57 protocol fee (never returned)." (final round: the receipt's figures)
  - `UNTIL THU 12 NOV` **Follow the average** First the side's risk, so success never reads as safe: Up "If Aave's rate falls hard, it can be closed early and you lose the $100.01."; Down "A short spike in Aave's rate can close it early, and you lose the $100.01." Then (build r2) the line it wins against: "Otherwise you're ahead while it averages above 5.57%" (Down: below), with ", the fixed 4.67% less fees" where fees part the two. Then (build r1, the one wording shared with the term step, the review body and the fine print): "Closing early in Portfolio costs a fee of 25% of your gain or loss at that point (if you're $20 down when you close, the fee adds $5, so you'd lose $25 in all)." (the percentage from `earlyExitFeeWad`, which is charged on the early-exit result; or TicketStep's existing `earlyExitGainCappedCopy`, or "This term can't be closed early.")
  - `THU 12 NOV` **Claim** "When it ends on Thu 12 Nov, claim it in Portfolio (a keeper may do it for you)." · link "Add a reminder" (an `.ics` file; no address or amount).
- Unreadable log (existing): "Your position should appear in Portfolio shortly; it will have the exact figures."
- Actions: **See it in Portfolio** (`/portfolio`) · quiet link **Open another position** (amount step, same rate, term and side; disabled while a lock is set).
- Glass card: meta names the side, `USDC · AAVE V3 · 30 DAYS · UP · #1,284` (phone `USDC · 30D · UP`; the position number is in the eyebrow), chip `FIXED 5.56% LOCKED` (crossfaded in at the mined event); stamp `OPENED AT` / *14:02:09* / `UTC · TUE 13 OCT 2026` / `BLOCK 21,034,118`; labels `6.10% YOUR TARGET` (a **neutral** white-70% dashed line, so the target the user set is still there but violet is not used twice; on Down the target 5.05% and the average so far 5.10% sit 0.05 pt apart), `5.56% FIXED · LOCKED`, `5.10% AAVE'S AVERAGE SO FAR / DAY 0 OF 30` (violet dot where the stream lands). Caption: *Kairos* is Greek for the right moment. This one was yours. Key (build r2): `AMBER IS AAVE'S RATE` / `VIOLET IS YOUR TARGET` / `SETTLES THU 12 NOV` / `OTHER SIDE · KAIROS POOL`. Phone legend under the stamp: `━ FIXED 5.56%` (teal) · `╌ BREAK-EVEN 4.17% (FIXED 4.67% − FEES)` (teal, only where fees part them) · `┄ YOUR TARGET 6.10%` (violet) · `● AAVE'S AVERAGE SO FAR 5.10%` (amber). The target stays violet, faint and dashed; Aave's average so far is amber, like every other mark of Aave's rate.
- Footer: "Want more control? Use the full order form →".

### 4.10 Status, fallbacks and footer

- `TradeStatus`: "Loading rates…" / "No rates are open right now. Check back soon, or browse all markets." / "We couldn't reach the rates. Try again."
- `TradeFooter`: "Not available to U.S. persons or in restricted regions. Positions can be closed early if the rate moves hard against you." · "Done this before? Use the full order form →". Review: the side-specific line of §4.8 and "Use the full order form →". Success: "Want more control? Use the full order form →".

### 4.11 Old string → new string (every echo the audit found, plus hourglass v1's)

| /trade v2 string; (v1) glass v1; (glass v2) glass v2 | Dream line | New |
|---|---|---|
| What rate do you want to trade? | What do you want to trade? | Which rate are you *watching?* |
| Pick a rate. Rates update live. | Pick an asset. Prices update live. | These are Aave's live borrow rates: what borrowers pay right now… |
| (v1) Pick the one you want to trade | Pick an asset | removed |
| ● Live rates · scroll, drag or type a name | ● Live prices · scroll, drag or type a name | `● LIVE ON ETHEREUM MAINNET` + `AMBER ALWAYS MEANS AAVE'S RATE` |
| I think [USDC rate] will average [above] [6.10%] over [30 days] with [$100] | I think [HYPE] will be [above] … with [$100] | removed (rail + glass) |
| Aave's USDC borrow rate is 5.10% right now. | Hyperliquid is currently at $84.96 | `5.10% AAVE'S RATE NOW` on the glass |
| The rate will go up / will go down | Hyperliquid will go up / down | `UP` · Pay 5.56% fixed. / `DOWN` · Receive 5.56% fixed. |
| Pay fixed / Receive fixed (card subtitles) | Call Option / Put Option | folded into the serif mechanism line |
| Pick a side | Pick a side | Choose Up or Down |
| Which way will it go? / (glass v2) Up or down *from here?* | What's your prediction? / will go up | Pay or *receive fixed?* |
| (glass v2) THE GLASS YOU'LL FILL IN · ONE LINE PER ANSWER / Each answer adds one line to the glass. | the fill-in sentence | HOW TO READ THE GLASS / Each step marks the glass. |
| (glass v2) chips $50 · $100 · $250 · Max | ruler labels $50 · $100 · $250 | $100 · $250 · $500 · Max |
| (glass v2) DOWN · GET FIXED | — | DOWN · RECEIVE FIXED |
| (v1) Pick the side you think the average lands on | Pick a side | removed |
| Wednesday, Nov 11 | Friday, Dec 4 | `Thu 12 Nov` in the term table |
| in 30 days · about 5.57% fixed · break-even 5.57% | in 56 days · $8.561 per option · 29% chance | table row + glass labels |
| Drag or scroll the timeline. It stops on each term on offer. | Drag or scroll the timeline… | removed |
| 30-day term (marker) | US jobs report | removed |
| How long should it run? | How soon do you think this happens? | Choose how long *it runs.* |
| Where will it average? / (v1) How long, and where will it settle? / (glass v2) Set a target *average.* / (glass v2.1) Only the average *counts.* | Where will Hyperliquid be? / Pick the price level | It settles on the *average.* (qualified on the same screen: early close is different) |
| (v1) Pour in a term… / TERM · HOW MUCH SAND | — | Each term has its own fixed rate… / `TERM · YOU PAY · ENDS` |
| Pick the average you think the rate will beat. | Pick the price level… | "Your guess at Aave's rate, averaged over the 30 days…" |
| Your target ⓘ (italic serif) | Price Level ⓘ | `YOUR TARGET AVERAGE` (mono) |
| +1.00 pts from today / (glass v2) Your target is +0.53 pt past it. / (glass v2.1) Up comes out ahead if the average lands above the teal line, 5.57%. | +9% Increase / the c_016 footnote | removed; the target card's caption is the colour key ("Amber is Aave's rate now. Violet is an average: here, your guess at it. Teal is break-even.") |
| Fixed rate you pay / Break-even / From today's rate; (v1) Today / Break-even / From today | Option Price / Breakeven Price / From Current Price | removed; labels on the glass |
| The USDC rate must average above about 5.57% until Nov 11 to profit. | Hyperliquid must be above $99.56 by … to profit. | `UP AHEAD ABOVE 5.57%` + "You come out ahead if…" |
| How much do you want to put in? | (verbatim) | Choose your *amount.* |
| You can't lose more than you put in. / (v1) This is also the most you can lose. / (glass v2) You put in $100.01: that is the most you can lose. / (glass v2.1) It posts $100.01 (as collateral)… / I can lose all I put in, up to 100.51 USDC | You can never lose more than you put in. | Amount: "Your order takes $100.01, the closest amount the pool can price: collateral plus small fees…"; review: "Your order takes $100.01, collateral plus small fees, and you can lose all of it…"; acknowledgement: "I can lose up to 100.51 USDC, even before it ends."; the floor label "most you can lose" |
| opens a 42,984 USDC position · max loss $100.01 | buys 10.68 HYPE call options · max loss $100 | sub-line + wall labels |
| Payout simulator ⓘ | Payout simulator ⓘ | `IF AAVE'S RATE AVERAGES…` |
| USDC rate averages 6.10% to Nov 11 | HYPE at $109.76 on Dec 11 | the selected row |
| Profit / Loss / Today / Break-even (chart corners) | Profit / Loss / Now / Breakeven | row captions |
| Your return would be $119.43 [1.1×] / +$19.42 profit; (v1) At a 6.10% average you'd get back $119.43, +$19.42 | Your return would be $126 [1.3×] / +$26 profit | formula row `… ≈ +$18.72` |
| Continue ↵ / (glass v2) a bare Continue on the target step | Continue ↵ | "Continue with …" on every step 1–4 ("Continue with 6.10%" on target), "Continue to review" on amount (+ "Enter to continue") |
| Print my ticket ↵ / (v1) Review my call | Print my ticket ↵ | Continue to review |
| Printing your ticket… / Your ticket is ready / (v1) Quote checked · Ready to open | (verbatim) | header chip ladder; foot `QUOTE 14:01 UTC` |
| USDC 30D · Up · fixed 5.56% | HYPE $98.00 Call 12/11 | `USDC · AAVE V3 · 30 DAYS` + `UP · PAY FIXED` |
| You're calling that … until … / (v1) Your call, measured. | You're betting that … | removed / Check it, then *open it.* |
| You put in / Position / Break-even / Max gain / Fixed rate / Countdown ● 30 days; (v1) Left on the glass 29d 23h 58m | Cost / Size / … / Countdown ● 63 Days | review lead + glass labels; "Settles Thu 12 Nov" |
| Open it from your wallet / 1 Allow USDC (once) / 2 Open the position | Scan to place your trade / 1 … / 2 … | `TWO STEPS IN YOUR WALLET` (vertical track) |
| Quoted from today's rates · Gains are capped / Can be liquidated before it ends | Ref DRM-… / Indicative pricing · Confirm in Dream | sub-line + fine print + footer |
| Position 0x1234…abcd (Ref style) | Ref DRM-1226-40WJR | `POSITION #1,284 · OPEN` · Copy ID |
| View in Portfolio / Post / Share / Edit / New ticket; (v1) See it in Portfolio · Share · Make another call | Open in Dream / Post / Share / Edit / New ticket | See it in Portfolio · Open another position |
| Your position is open / (v1) You're in. Your call is on the clock. / (glass v2) Your rate is locked in. | Your ticket is ready | Your fixed rate is *locked in.* |
| I'm calling that Aave's … (pre-fill share text) | — | removed with Share |
| (v1) It runs for 30 days, then settles to your wallet. | — | "When it ends on Thu 12 Nov, claim it in Portfolio (a keeper may do it for you)." (also in the review lead and the fine print) |
| (glass v2.1) closing early costs a fee of 25% of the result, taken from a gain or added to a loss | — | "You can also close it yourself in Portfolio, for a fee of 25% of your gain or loss at that point." after the side's risk line |
| (glass v2.1) the target value rolling while scrubbing (motion) | the rolling price and date (c_016, `wheel_motion`) | Space Mono while moving, serif at rest; no roll |
| The ticket metaphor throughout | Dream's ticket builder | no ticket words in user copy |

---

## 5. Getting-started branding

### 5.1 Route: `/get-started` (moved outright; no redirect)

It matches the founder's wording, reads as an invitation in a shared link, stays true after the first trade, and keeps `/trade` free for a future pro page. PR #1442 is unmerged, so `/trade` has never shipped. A permanent redirect in `next.config.ts` is added only if the founder confirms a `/trade` link went outside the team (§8). The intro is not a separate route.

### 5.2 Title and metadata (`app/get-started/layout.tsx`)

`getMetadata({ title: "Get started: your first rate trade", description: "New to Kairos? Make your first trade on Aave's USDC or USDT borrow rate in six short steps. See your break-even and the most you can lose before you sign." })` renders as "Get started: your first rate trade | Kairos". **WP-0 writes this in the route-move commit** (the moved v2 description says "Pick a rate…", which fails the §7 gate), and `app/get-started/layout.tsx` stays WP-0's. The intro's h1 is "Make your first *rate trade.*"; each step's question is that screen's single h1; review's h1 is the visible `#trade-ticket-title`. Nav and link label everywhere: **Get started**.

### 5.3 Intro screen (`components/trade/GetStartedIntro.tsx`, rendered by `app/get-started/page.tsx`)

- **Where:** outside the chain-keyed `<TradeFlow key={flowChain}>`, so a network switch never re-shows it, but **inside `<Scene>`**: `app/get-started/page.tsx` renders `<Scene>` (WP-B's `ui/Scene.tsx`, with `.trade-scene`, its tokens, the forced dark scheme and the orbs) around the intro, the page-level `TradeLoading` and the flow, so the intro and the loading state get the tokens, and the orbs never remount on Start. TradeFlow stops rendering `NightScene` in WP-E (until then it keeps it, and the page renders no scene).
- **Hydration:** `hasSeenOnboarding` returns `true` on the server (`utils/onboarding/storage.ts:18`), so the page decides `introOpen` once, in a mount effect. Until it has decided, it renders `<TradeLoading />` and **never `TradeFlow`**, so TradeFlow cannot mount, fire `Get Started Step Viewed` or write a session draft before the intro has decided.
- **When:** only if there is no `step`, `rate` or `term` param; `readDraft(sessionDraftStorage())` is null (no draft, no submit lock); and `!hasSeenOnboarding({ id: "get-started-intro", version: 1 })` (key `kairos:onboarding:get-started-intro:v1`). It never shows over a draft, a lock, a pending buy or a success; TradeFlow's `holding` always wins.
- **Leaving:** **Start** calls `markOnboardingSeen`, fires `Get Started Started` {connected}, and mounts TradeFlow at `rate` with `focusOnMount`, so focus goes to the rate radiogroup's checked radio. (Without it, TradeFlow's "the first screen keeps the page's own focus" rule leaves focus on `body`, because the Start button has unmounted.) Step 1's `← Intro` reopens it (only when `!holding` and on `rate`) and moves focus to the intro's h1. "How it works" links open a `BottomSheet` with the four learn points and a `/learn` link; they never unmount the flow.
- **Data:** `useTradeCatalogue()`, `useCurrentReferenceRate` for the chip and the glass's today line; the side and term marks on the intro glass are illustrative (no live figures are labelled on it).
- **Connect now (optional)** uses `ConnectGate`'s connect, so the geofence, early access, Terms and signature happen up front; the intro stays up and the checklist ticks.
- `hasSeenOnboarding` treats a throwing read as "seen", so private windows skip the intro (accepted). Harness and deep links use `?step=rate`.
- **Overlays:** `QuestAnnouncement`'s first-visit modal waits while the intro is open, and only then. A path check would hold it on all of `/get-started`. Instead, a tiny store `components/overlayHold.ts` (`useOverlayHold(active: boolean)` and `useOverlayHeld(): boolean`, `useSyncExternalStore`, 0 on the server) is held by the page itself (`useOverlayHold(screen !== "flow")`, build r1) from its first render while the intro is pending or up, registered in a layout effect (final round) so it is in place before QuestAnnouncement's passive effects of the same commit read its dismissal (a hold the intro took on its own mount landed one commit after QuestAnnouncement had read its dismissal and opened the modal), and `QuestAnnouncement` opens only when `otherModalsOpen === 0 && !overlayHeld`; a hold that becomes active while it is open puts it away without dismissing it (`isOpen={modalOpen && !overlayHeld}`), so it returns when the hold ends. It is separate from `Modal`'s `openModalCount`, which also drives the body scroll lock (`components/Modal.tsx:115-123`). (WP-E)

### 5.4 Rename touch points

**MUST** (break if missed):
1. Move `app/trade/page.tsx` and `app/trade/layout.tsx` to `app/get-started/`. The layout keeps `import "~~/styles/trade.css"` and adds the four new stylesheets. **(WP-0, on day one, with the four new stylesheets as empty scoped stubs, so every package sees its own CSS at `/get-started` while it builds; WP-E fills the page with the intro.)**
2. `TradeFlow.tsx:97` `TRADE_PATH = /^\/trade\/?$/` → shared `export const GET_STARTED_PATH = "/get-started"` and `isGetStartedPath(pathname)` in `utils/trade/urlState.ts`. It guards `writeUrl` (`:111`) and the popstate handler (`:384`); if missed, step URLs and Back silently stop. **(WP-0, in the same commit as the route move: the constant, the helper and the two-line TradeFlow change, the only TradeFlow edit before WP-E)**
3. `TradeFlow.tsx:716` `shareUrl = ${origin}/trade${shareSearch}`: **deleted** with Share (A8), together with TicketStep's share and X intent (`TicketStep.tsx:344–366`). If Invite returns (§8), it is built from `GET_STARTED_PATH`. **(WP-E, WP-D)**
4. `utils/analytics/pageContext.ts`: `ProductLine` gains `"get_started"` (`:16`) **in WP-0**, beside `"trade"`, so WP-D's `analyticsProduct: "get_started"` compiles whenever it merges. WP-E then removes `"trade"` and changes `PREFIX_LINES` `["/trade","trade"]` (`:73`) → `["/get-started","get_started"]` and `JOURNEY_LINES` `"trade"` (`:191`) → `"get_started"`. **(WP-0 union; WP-E the rest)**
5. `utils/analytics/pageContext.test.ts`: `:49` (`pageTemplate("/get-started?rate=usdc&term=30&step=review")` → `/get-started`), `:61` (`productLineFor("/get-started")` → `get_started`), `:62` (whole-segment case becomes `productLineFor("/get-started-x")` → `other`), `:127–:134` (`at("/get-started","get_started")`, `src: "get_started"`, `handoff: "get_started"`, `current: "get_started"`). Runs in `pnpm test:analytics` → root `next:test` → CI `lint.yaml`. **(WP-E)**
6. `components/trade/TradeOrder.tsx:193` `analyticsProduct: "trade"` → `"get_started"`. It is typed as `ProductLine` (`hooks/useSwapOrder.ts:149`), so it flows into `useSwapOrder`'s events (`:1090`, `:1162`) **without editing useSwapOrder**; it compiles because WP-0 added the member first. **(WP-D)**
7. `app/sitemap.ts`: add `{ path: "/get-started", changeFrequency: "weekly", priority: 0.8 }` (it does not list `/trade` today). **(WP-E)**
8. Harness scripts (scratchpad, not the repo) that open `/trade`: `e2e/e2e.mjs:86,450`; `v2-final/e2e/e2e.mjs:99,470`; `fillcheck/e2e.mjs:99,546`; `demo/record.mjs:444`; `demo/work/walk.js:6`; `v2-final/tools/a11y.mjs:70`, `clip.mjs:5`, `drive.mjs:61,239` (`/trade?step=ticket`), `focus.mjs:7`, `measure.mjs:242`, `motion.mjs:36`; `demo/work/fps-probe.mjs:24`, `fps-probe2.mjs:24`, `fps-probe3.mjs:24` (the 55-60 fps drag gate in §7 runs these) → `/get-started?step=rate` (or `?step=ticket`; the fps probes `?step=level`). The other scratchpad scripts that open `/trade` (`labtools/`, `v2/`, `fixwt/`, `v2-review-*/`, `branch-review/react/`, `composite/tools/`, `ilab/`) are retired review probes, not part of acceptance; leave them. Also `fillcheck/e2e.mjs:311` and `:328`, `page.waitForURL(/\/trade/)` in the Portfolio round-trip lock tests that acceptance requires → `/\/get-started/` (they would time out otherwise). Step ids are unchanged, so every `?step=` value still works. Selector changes in §6.6. **(WP-F)**

**SHOULD** (user-visible or analytics; cheap now):

9. Analytics events, renamed together with the product line (never mixed). No amount, address or query string in any of them.

   | Old (file:line) | New |
   |---|---|
   | `Trade Step Viewed` (`TradeFlow.tsx:471`) | `Get Started Step Viewed` {step (internal id), rate, term, src} |
   | `Trade Direction Selected` (`TradeFlow.tsx:529`) | `Get Started Side Selected` {side, via: "row" \| "glass"} |
   | `Trade Fault Shown` (`TradeOrder.tsx:508`) | `Get Started Fault Shown` {kind} |
   | `Trade Ticket Printed` (`TicketStep.tsx:231`) | deleted (no printer; the review is a step view) |
   | `Trade Ticket Shared` (`TicketStep.tsx:352,361`) | deleted with Share |
   | `data-analytics="trade_full_form"` (`TradeFooter.tsx:16`) | `get_started_full_form` |
   | (new) | `Get Started Intro Viewed`; `Get Started Started` {connected}; `Get Started Learn Opened` {step, rule}; `Get Started Target Set` {via: "drag" \| "keys" \| "row" \| "panel"} (once per screen view); `Get Started Reminder Added`; `Get Started Completed` (once per tx hash, on the mined event) |

   **Owners:** `Step Viewed`, `Side Selected`, `Intro Viewed` and `Started` belong to WP-E (TradeFlow, GetStartedIntro). `Fault Shown` belongs to WP-D (TradeOrder) and `Learn Opened` to WP-B (`LearnLink`). `Target Set` belongs to WP-E, with one dedupe. GlassSlider and OutcomeRows (WP-A) and the −/+ panel (WP-C) never fire analytics: all three write through TradeFlow's `onTarget(wad, via)`. TradeFlow fires the event on the first call per `level` or `amount` screen view, using a ref that resets when the screen changes. `Reminder Added` belongs to WP-D (NextTimeline's "Add a reminder"). `Completed` belongs to **WP-E (TradeFlow)**: its `onGlass` handler fires it when it observes a lock go `sending → mined` for a hash not in its own **`completedLocks`** set, then adds the hash. It is a separate set from the glass's `playedLocks` (§6.2): the stamp card adds to `playedLocks` in its own effect, and child effects run before parent effects, so a shared set would always read "already played" and Completed would never fire on phones. A remount or reload restores success without a `sending → mined` transition, so it never fires twice.

10. Visible strings: the RateStep radiogroup keeps `aria-label="Rate to trade"` (the harness uses it); `TradeStatus` "No rates to trade right now" → §4.10; metadata (§5.2); TicketStep's share text is deleted.
11. Docs: `tasks/todo.md` (header and lines 3, 12, 13); `tasks/plan-guided-trade.md` §8 decision 6 and lines 231 and 249 (pointer to this plan); `tasks/plan-trade-dream.md` (mark superseded at the top); PR #1442 title and body ("feat(nextjs): /get-started, a guided first rate trade"). **(WP-E)**
12. Comments that name `/trade`, updated by the WP that owns each file (files no WP owns go to WP-E, comment-only): `components/guided/Tile.tsx:8`, `components/guided/serif.ts:3`, `hooks/useSideQuote.ts:12,40,68`, `hooks/useSwapOrder.ts:55` (comment only; WP-E, with no code change), `components/learn/LearnPredict.tsx:10`, `hooks/trade/useTradeCatalogue.ts:12,56`, `hooks/trade/useTradeBalances.ts:7,27`, `utils/trade/errors.ts:6,32,168`, `utils/trade/payoff.ts:2,360`, `utils/trade/rateGroups.ts:5`, `utils/trade/ticketAction.ts:2,36`, `utils/trade/urlState.ts:2,16,24,86,306` (WP-0), `utils/trade/urlState.test.ts:277,319` (WP-0), `utils/orderCalculations.ts:36` (WP-E, comment only), `app/trade/page.tsx` (doc comment), `styles/trade.css:2–5,1279` (WP-B), `TradeFlow.tsx:81,105,187,194,199,383,539`, `TradeOrder.tsx:557`, `types.ts:23`, `labels.ts:7`.

**LEAVE** (internal): module paths `components/trade/**`, `hooks/trade/**`, `utils/trade/**`, `styles/trade.css`; identifiers `TradeFlow`, `TradeOrder`, `TradeStep`, `TradeTerms`, `TRADE_STEPS`, `parseTradeSearch`, `patchTradeSearch`; CSS scope `.trade-scene` and `--ts-*`; DOM ids `trade-ticket-title` and `trade-closed-notice`; scripts `test:trade` and `next:test`; the draft key `kairos:trade:draft:v1`.

**NOT this flow** (do not touch): the Portfolio "trade" tab (`app/portfolio/page.tsx`); external `/trade` URLs in `utils/carryTrades.ts`.

### 5.5 Entry points (recommended; **none is built in this PR**)

Homepage hero text link "New to rates? Make your first trade →" (`components/landing/LandingHero.tsx`); a header "Get started" pill while disconnected and not yet completed (`components/headers/KairosV1Header.tsx`; not in `appMenuLinks`); Mobile More sheet (`components/MobileTabBar.tsx`); Swaps 101 primary button (`components/learn/LearnHeader.tsx`, a `getStarted` CtaTarget in `components/landing/useCases.ts`); Portfolio empty states (`components/PositionsTableWidget.tsx`, `app/portfolio/page.tsx`); `/predict` "First time? Try the guided version →" (needs sign-off: the link was removed on 2026-10-12); market-tour welcome (`utils/onboarding/marketFirstSwap.ts`); referral links to `/get-started?rid=…`; footer resources (`components/Footer.tsx`). Built in this PR: the sitemap entry only.

---

## 6. What must not change, the architecture and the work split

### 6.1 Must not change

- **Order pipeline.** **No edits to `hooks/useSwapOrder.ts`** (one comment line excepted, §5.4.12). `TradeOrder` keeps its amount rule (only an in-bounds amount is applied; nothing is clamped silently), `STARTING_AMOUNT` seeding, stall and Retry, `classifyBuyError` and every fault message, `submit()` with the `SubmitTracker` (locked before the wallet opens; `filled` / `lock` / `clear`), the executed-fill snapshot (`swapFillFromLog` / `filledQuote`), the buy button inside `ConnectGate`, `onBusyChange`, `onQuotedTotal` and the frozen-order rule.
- **Payoff maths.** No edits to `utils/trade/payoff.ts`, `components/trade/levelMath.ts`, `utils/trade/ticketAction.ts`, `utils/trade/errors.ts`, `utils/trade/rateGroups.ts`. Every figure comes from them.
- **Steps, drafts and locks.** `TRADE_STEPS`, `LEGACY_STEPS`, `firstIncompleteStep`, `FlowState`, `keepLock`, the edit rules (any edit clears the tick; a real change clears the lock; the target never clears either), `holding`, `lastOrder`, `closeTerm`, `DRAFT_KEY`, `DraftLock`, `restorableFromDraft`, `settleDraftSubmit`. `urlState.ts` only gains `GET_STARTED_PATH` and `isGetStartedPath`.
- **URL rules.** Rate, term, step and src only; never side or amount. `writeUrl` only from the user's own taps; push on a step change, replace otherwise; Back pinned while busy; `clampStep` on load.
- **Transaction safety.** The network switch never remounts the flow while `holding`; the acknowledgement is per market; "Open another position" is disabled while a lock is set; faults are worded in place; the success screen shows the executed fill and the Position ID from the event; the page never redirects by itself.
- **Accessibility.** One h1 per screen. Rate, side and term are radiogroups with roving tabindex and arrow keys; outcome rows are a listbox; the target is a slider (plus the −/+ panel); the glass zones are pointer twins of the side rows (not in the tab order). **Focus** moves to the step's control on a screen change. Each step marks its control with `data-step-focus`: the checked radio on rate, side and term, the slider on target, and the amount input on amount. TradeFlow's focus effect looks for `[data-step-focus]` in the current stage first, then in the aside card (`[data-glass-card]`), then falls back to `FOCUS_TARGETS`. The second lookup is needed because at ≥1024 px the target's slider lives in the aside card, outside `[data-stage="current"]`, and the current lookup (`TradeFlow.tsx:435-440`) never searches there; after 1.2 s it would settle for the h1. Slot and aside cards are mounted by a JS media query, never hidden with CSS (§6.2), so a hidden twin control can never match first; and the effect now checks that focus landed (`document.activeElement === el`) and keeps trying if it did not (today `TradeFlow.tsx:453-456` never checks). Focus also moves to `#trade-closed-notice` when shown, to `#trade-ticket-title` on review, and to `#trade-success-title` on the lock. Start and ← Intro are covered in §5.3. The outgoing screen is `aria-hidden`. `FaultRegion` live regions stay; the header chip is announced politely unless a fault line is showing. Reduced motion is honoured.
- **Enter never presses the buy or approve button.** TradeFlow's Enter handler only presses `.trade-scene .ts-flow-bar .ts-cta` (`currentCta`, `TradeFlow.tsx:169-172`, handler `:401-416`). So **review and success never register a CTA with `FlowBar`**. `ReviewStep` renders its own container, `.ts-review-bar` (`position: sticky; bottom: calc(64px + env(safe-area-inset-bottom))` below 1024 px, inline above), inside its `section[aria-labelledby='trade-ticket-title']`. The buy button stays inside `ConnectGate` (`TicketStep.tsx:461` today) and keeps the `.ts-cta` class the harness selects. `SuccessStep` does the same for "See it in Portfolio". The class name must never be `.ts-flow-bar`. An e2e assertion covers it (§6.6).
- **Kept chrome:** the site header and tab bar, `TradeFooter` (compliance line and the full-order-form exit), `FlowBar`'s sticky host (steps 1–5).
- **Tests that pass unchanged:** `payoff.test.ts`, `rateGroups.test.ts`, `errors.test.ts`, `ticketAction.test.ts`, `levelMath.test.ts`, `urlState.test.ts` (plus cases for the path helper). `labels.test.ts` may gain cases. `pageContext.test.ts` changes only for the route and product line.
- **Harness contract**, kept verbatim: `.trade-scene`, `#trade-ticket-title`, `#trade-closed-notice`, `.ts-flow-bar .ts-cta`, `h1.ts-question`, `[aria-label='Rate to trade']`. **Changed in v2.2, together with the harness (WP-F, §6.6):** the amount field is one always-on input, `input[aria-label^='Amount in']` (the v2 `button[title='Tap to type an amount']` toggle is gone); the acknowledgement is `label:has-text('I can lose up to')`; and success adds `#trade-success-title`. These carried Dream's "put in" and could not stay.

### 6.2 Layout and data flow

**Layout** (`TradeFlow.tsx`): a CSS grid with named areas. At ≥1024 px: `"rail rail" "head card" "body card"`, columns `minmax(0,1fr) 604px`, gap 64, max width 1168. `StepRail` sits in `rail`, `QuestionHeader` in `head`, and the step body (`AnimatePresence` + `StagePresence`) in `body`. **One `GlassCard` sits in `card`, not keyed by step, so at ≥1024 px it never re-mounts**, and each step only draws in its new marks.

**Below 1024 px there is no `card` area and no portal.** Each step shows **its own `GlassCard` in its own slot** inside its body, in the order of §3.10. A portal into a per-step `<div data-glass-slot>` would re-mount its children on every step change anyway, and CSS `order` cannot place the card between pieces of body content as amount and review need. A slot card mounts with its step and draws the earlier steps' marks settled; only the marks this step adds draw in. Slot cards use the phone presets up to 760 px and the `desktop` geometry at the container width from 761 to 1023 px.

**How a slot card reaches its step (the `glass` slot prop).** TradeFlow owns the model and every input the card needs, so **TradeFlow builds the card element** and hands it down; steps never import `GlassCard` and never see the model:

```tsx
const wide = useMediaQuery("(min-width: 1024px)");          // undefined until mounted
const card = (slot: "aside" | "inline") =>
  model && <GlassCard model={model} size={slot === "aside" ? "desktop" : presetFor(step, phase, width)}
              slot={slot} playedLocks={playedLocks} targetLive={targetLive}
              onTarget={commitTarget} onPickSide={s => sidePick.current?.(s, "glass")} />;
const glass = wide === false ? card("inline") : undefined;   // the slot card, phones and tablets
// …the grid's card area renders card("aside") only when wide === true
<RateStep … glass={glass} />  <DirectionStep … glass={glass} />  <PeriodStep … glass={glass} />  <LevelStep … glass={glass} />
<TradeOrder … glass={glass} />   // forwards it to AmountStep, ReviewStep or SuccessStep, whichever it renders
```

- Every step, `TradeOrder`, `AmountStep`, `ReviewStep` and `SuccessStep` take `glass?: ReactNode` and render `{glass}` at their §3.10 position; when it is `undefined` (≥1024 px, or before the media query resolves) they render nothing there. `presetFor` maps `rate`/`direction`/`period` → `strip`, `level` → `target`, `amount` → `rows`, `ticket` → `sealed`, and `ticket` with `lock.phase === "mined"` → `stamp` (`desktop` from 761 to 1023 px).
- **Mounting is by JS media query, never by CSS hiding.** `useMediaQuery` returns `undefined` on the server and on the first client render; until it resolves, **neither** card renders (the grid keeps the 604 px aside column at ≥1024 px via CSS, so nothing shifts when it fills). So no hidden twin slider, listbox or `[data-step-focus]` ever sits in the DOM for the focus lookup to find first.
- On the ticket step the element sits in a different place under ReviewStep and SuccessStep, so React mounts a fresh card when the phase flips to done: that is the phone lock (below).

**The lock across remounts.** TradeFlow owns `playedLocks = useRef(new Set<string>())` and passes it to every `GlassCard`. A card plays "the neck opens" (§1.2) only when `model.lock?.phase === "mined"` and `lock.txHash` is not in the set, and it adds the hash as it starts.
- **Desktop:** the aside card plays it when its model's lock flips to `mined`.
- **Phones:** the mined event flips the ticket step to its done phase. ReviewStep unmounts with its `sealed` card, SuccessStep mounts, and **its `stamp` card plays the 0 / 450 / 1400 ms sequence on mount**. `png/lock-{0,1,2}-390.png` are that card, with the success h1 and lead already on screen.
- A remount, a return from Portfolio, or a reload finds the hash already played, or never sees a `sending → mined` transition, and shows the settled state.

**`Get Started Completed` has its own set.** TradeFlow keeps a second ref, `completedLocks = useRef(new Set<string>())`, and fires the event from its `onGlass` handler when it sees the order's lock go from `sending` to `mined` for a hash not in that set (§5.4.9). It never reads `playedLocks`: the stamp card is a child and its effect runs first, so a shared set would always say "already played" on phones.

**Data flow** (callbacks, no context; the same pattern as `onQuotedTotal`):

```
TradeFlow state (rate, side, termSec, targetWad) ─────────────────────────────┐
useCurrentReferenceRate (todayWad) ───────────────────────────────────────────┤
<PreviewSource side="up"|"down" …> ── onPreview(side, {quote, summary, status}) ┤──► glassMath.buildGlassModel(input) ──► card("aside") or glass={card("inline")}
TradeOrder onGlass({quote, decimals, status, lock, quoteAgeText}) ─────────────┘        GlassCard → Hourglass (SVG art, role=img) + sibling overlays: GlassSlider, OutcomeRows, zones
targetLive: LiveValue<bigint|null> (drag, keys, rows, −/+; no flow re-render) ── commit: onTarget(wad, via) ──► setTarget (flow state) + Target Set (once per screen view)
```

- **`onGlass` never loops.** TradeOrder calls it from an effect keyed on primitives only (`quoteKey`, `decimals`, `status.text`, `status.spinner`, `lock?.phase`, `lock?.txHash`, `lock?.blockNumber`, `lock?.blockTimeSec`, `quoteAgeText`), as `onQuotedTotal` keys on `[quotedText, amount]`. TradeFlow stores it with a functional setter that returns the previous object when `sameOrderGlass(prev, next)` (compares those primitives), so passing a new `glass` element back down never re-triggers it.
- **Success figures come from the fill.** On done, TradeOrder reports `quote: filledQuote(done.snapshot.view.quote, swapFillFromLog(done.result.swapCreatedArgs)) ?? done.snapshot.view.quote`, exactly as `TicketStep.tsx:243-248` does today. After the fill TradeFlow clears the amount and `useSwapOrder` zeroes the notional, so the live quote goes null; without this the `FIXED x% LOCKED` chip, the fixed line and the target would lose their data or show pre-fill figures.
- When the order unmounts (steps 1–4), TradeFlow clears the order part of the input, so a stale quote never draws walls or rows.

**Previews for both sides.** `useSidePreview(market, marketId, chainId, rateFloorWad)` needs a non-optional `MarketData`, so TradeFlow cannot call it conditionally or in a loop. Once a rate exists (priced on the default term until step 3 picks one, as v2's `previewTerm` does), it renders two `<PreviewSource side="up" | "down" market marketId chainId rateFloorWad onPreview />` children that render `null` and report `{ quote, summary, status }` through the callback into state (`status` from the hook's `oracleInvalid` / `unavailable` flags, `"loading"` until a quote or a flag exists). These feed the side step's zones, labels and today's clauses (G13), the target step's break-even and fallback (LevelStep receives `breakEvenWad`, `todayWad` and `previewStatus` from TradeFlow; its `market` and `marketId` props are gone) and the glass before the amount step.

### 6.3 Contracts (WP-0 writes `components/trade/glass/types.ts` first; everyone codes against it)

```ts
import type { PayoffQuote, PayoffSummary, Side } from "~~/utils/trade/payoff";

/** Which marks the glass shows (§3.6). Review, opening and locked are the ticket step's phases. */
export type GlassStep = "intro" | "rate" | "side" | "term" | "target" | "amount" | "review" | "opening" | "locked";
export type GlassSize = "desktop" | "strip" | "sealed" | "target" | "rows" | "stamp" | "intro";
export type GlassChip = { text: string; tone: "up" | "down" | "live" | "busy" | "locked" | "quiet"; spinner?: boolean };
/** From the receipt: never the client clock (§1.2). */
export type GlassLock = { phase: "sending" | "mined"; txHash: `0x${string}` | null; blockNumber: bigint | null; blockTimeSec: number | null; txUrl: string | null; positionId: string | null };
export type GlassLabel = { key: string; atWad: bigint | "neck" | "floor" | "sand"; value?: string; name: string; sub?: string; tone: "float" | "fixed" | "avg" | "down" | "ink" | "dim"; priority: number };
export type OutcomeRowKey = "gainsStop" | "bestCase" | "jump" | "target" | "breakEven" | "today" | "fall" | "allLost";
export type OutcomeRow = { key: OutcomeRowKey; avgWad: bigint; rateText: string; caption: string; pnl: bigint; pnlText: string; bar: number /* pnl / max(maxLoss, bestCaseGain), so always −1..1 */ };
/** §3.8. `mode: "today"` is the `!canProfit` form; `cappedText` is set when the target is beyond a wall. resultText is always payoffAtAverage's. */
export type WorkedExample = { mode: "target" | "today"; title: string; notionalText: string; rateText: string /* target or today */; breakEvenText: string; fixedText: string /* for the key line: "5.57% BREAK-EVEN (FIXED 5.56% + FEES)" */; days: number; side: Side; resultText: string; cappedText: string | null; staysLine: string };
/** What a PreviewSource reports (§6.2). `status` keeps LevelStep's v2 fallback rule (break-even when priced, today when unpriceable). */
export type PreviewStatus = "loading" | "ready" | "unavailable" | "oracleInvalid";
export type PreviewReport = { quote: PayoffQuote | null; summary: PayoffSummary | null; status: PreviewStatus };
export type GlassModel = {
  step: GlassStep;
  side: Side | undefined;
  /** Lower-bulb scale: floor (lo) → neck (hi), rate WAD, increasing upward. */
  domain: { loWad: bigint; hiWad: bigint; floorIsRateFloor: boolean };
  todayWad: bigint | undefined;
  fixedWad: bigint | undefined;
  breakEvens: { up?: bigint; down?: bigint };
  targetWad: bigint | null;  // display target: targetWad ?? defaultTarget(…), clamped to the domain (§3.8)
  term: { days: number; fraction: number; endsText: string; offeredDays: number[] } | undefined;
  zones: { up: number; down: number; feeGap: boolean; tappable: boolean } | null;
  labels: GlassLabel[];
  rows: OutcomeRow[] | null;
  worked: WorkedExample | null;
  seal: "none" | "sealed" | "open";
  lock: GlassLock | null;
  meta: string;            // "USDC · AAVE V3 · 30 DAYS · $100"
  chip: GlassChip;
  caption: string | null;  // the card's plain sentence for this step
};
export type GlassInput = {
  step: GlassStep; side?: Side; symbol?: string; chainName: string;
  todayWad?: bigint;
  preview: { up?: PreviewReport; down?: PreviewReport };                // PreviewSource reports (summary + status)
  previewQuote: PayoffQuote | null;                                      // chosen side, steps 2–4
  quote: PayoffQuote | null; decimals?: number;                          // TradeOrder, amount on
  termSec?: number; offeredTermSec: number[]; endsAtSec?: number;
  targetWad: bigint | null;
  status: GlassChip | null; lock: GlassLock | null; quoteAgeText?: string;
  rateFloorWad: bigint | null;   // for the display-target fallback (§3.8: break-even when priced, today when unavailable/oracleInvalid)
};
/** Tx hashes whose lock has already played (TradeFlow owns it; §6.2). */
export type PlayedLocks = { current: Set<string> };
export type OrderGlass = Pick<GlassInput, "quote" | "decimals" | "status" | "lock" | "quoteAgeText">;
/** Primitive comparison TradeFlow's setter uses so onGlass never loops (§6.2). Pure; WP-0 writes it here with a test. */
export const sameOrderGlass = (a: OrderGlass | null, b: OrderGlass): boolean => /* quote identity by its key fields, status.text/spinner, lock phase/txHash/blockNumber/blockTimeSec, quoteAgeText */ …;
```

`TicketDone` and `TicketNotice` move from `steps/TicketStep.tsx:47-50` to `components/trade/types.ts` (WP-0; `TicketStep` re-exports them until WP-E deletes it), because `useLockStamp` (WP-D) and `TradeOrder` import them and must outlive `TicketStep`.

**Component props** (the owner implements; consumers rely only on these):

| Component (WP) | Props / signature |
|---|---|
| `glass/glassMath.ts` (A) | `buildGlassModel(input: GlassInput): GlassModel`; `geometry(size, width)`; `rateToY`, `wallAt`, `sandSurface(days, maxDays)`; `placeLabels(items, opts)`; `splitLines(lines, minGap)`; `outcomeRows(summary, quote, todayWad, targetWad, side)`; `workedExample(...)` (normal, capped, `!canProfit`); `todayClause(quote, todayWad, summary)` (G13). Pure, tested (`glassMath.test.ts`). |
| `glass/GlassCard.tsx` (A) | `{ model: GlassModel; size: GlassSize; playedLocks: PlayedLocks; targetLive: LiveValue<bigint\|null>; onTarget?: (wad: bigint, via: "drag" \| "keys" \| "row") => void; onPickSide?: (s: Side) => void; slot: "aside" \| "inline"; children?: ReactNode /* the step's caption or note */ }`. Root carries `data-glass-card`. |
| `glass/Hourglass.tsx` (A) | `{ model; size; width: number; playedLocks; reduceMotion: boolean }`. **The art only**: the SVG (outline, fills, lines, ticks) plus its HTML labels form one `role="img"` element with an `aria-label` summarising the visible marks, and nothing focusable inside it. Draws the lock sequence from `model.lock` (once per `txHash`, §6.2). `GlassSlider`, the `OutcomeRows` listbox and the side zones are **sibling overlays** positioned over it by `GlassCard`, outside the `role="img"` subtree. Children of `role=img` are presentational, so a nested slider would fail axe's `nested-interactive` / presentational-children checks. The zones are `aria-hidden` pointer twins of the side rows. |
| `glass/GlassSlider.tsx` (A) | `{ y: number; x1: number; x2: number; valueWad: bigint; minWad: bigint; maxWad: bigint; stepWad = LEVEL_STEP_WAD; valueText: string; onLive; onCommit; onMoving: (moving: boolean) => void }`. Keys ←/→ ↑/↓ ±0.05, PgUp/PgDn ±0.25, Home/End to the walls; pointer with `TOUCH_SLOP_PX` and `touch-action: pan-y`; wheel only while focused (ported from PayoutSimulator). The grip is a plain dot at `x2` (§3.9) inside a 44 px transparent hit area. `onMoving` drives the panel's mono-while-moving value (true on pointerdown / first key repeat / wheel, false 120 ms after the last change). |
| `glass/OutcomeRows.tsx` (A) | `{ rows: OutcomeRow[]; selected: OutcomeRowKey; onPick: (avgWad: bigint) => void; layout: { x: number; ys: number[]; width: number }; compact: boolean }` (listbox). |
| `glass/WorkedExample.tsx` (A) | `{ worked: WorkedExample; title: string }` |
| `ui/StepRail.tsx` (B) | `{ columns: { label: string; value?: string; short?: string; tone?: "up" \| "down" }[]; active: number \| "done"; onJump?: (i: number) => void; mode: "intro" \| "steps" \| "done"; back?: { label: string; onClick?: () => void; disabled?: boolean } }`. Done columns are `<button aria-label="Change side: Up">`; sr-only "Step 2 of 6: Side". |
| `ui/ChoiceRow.tsx` (B) | `ChoiceGroup { label; onMove?(dir: 1\|-1); typeAhead?: (ch: string) => void; children }` (radiogroup, roving tabindex); `ChoiceRow { selected; disabled?; onSelect; tabIndex; tone?: "up"\|"down"\|"neutral"; children }` (role=radio). |
| `ui/QuestionHeader.tsx` (B) | adds `eyebrow: { index?: number; total?: number; label: string; back?: {...}; aside?: ReactNode }` and `accent?: ReactNode`; keeps `stepKey`, `as`, `h1.ts-question`. |
| `ui/FlowButtons.tsx` / `FlowPrimary` (B) | `{ label; onClick?; disabled?; busy?; hint?: string; after?: ReactNode }`; `onBack` and `kbdHint` removed. |
| `ui/LearnLink.tsx` (B) | `{ rule: LearnRule["id"]; label: string; step: TradeStep }`; opens `BottomSheet`, fires `Get Started Learn Opened`. |
| `ui/RateCard.tsx` (C) | `{ group; selected; onSelect; history: RateHistory; liveWad?: bigint }` (presentational) |
| `ui/RateCardSource.tsx` (C) | `{ group; selected; onSelect; chainId; tabIndex }`: one per card; calls `useCurrentReferenceRate` and `useRateHistory(chainId, anyMarketIdOf(group), defaultTermSec)` for its own group (hooks cannot run in a loop) and renders `RateCard` |
| `ui/TermTable.tsx` (C) | `{ group; side; termSec?; onTerm; chainId; rateFloorWad; notice: string \| null; earlyExit: (termSec: number) => boolean }`; the header reads `YOU PAY` / `YOU RECEIVE` by side, and it renders one `TermRow` per offered term |
| `ui/TermRow.tsx` (C) | `{ market; marketId; chainId; rateFloorWad; side; termSec; selected; onSelect; earlyExit: boolean; tabIndex }`. Calls `useSidePreview(market, marketId, chainId, rateFloorWad)` for its own term and shows that side's `quote.fixedLegWad` with the side's rounding (`labels.ts`, never in the user's favour). States: a per-row skeleton while loading, "Pricing paused" when the side is paused, "Unavailable" otherwise. This is how 60D/90D get real figures (mustFix C6). |
| `PreviewSource.tsx` (E) | `{ side; market; marketId; chainId; rateFloorWad; onPreview: (side: Side, p: PreviewReport) => void }`; renders `null`. `status`: `oracleInvalid` → `"oracleInvalid"`, `unavailable` → `"unavailable"`, a summary → `"ready"`, else `"loading"`. Reports from an effect keyed on `[side, status, quote identity]`. |
| `steps/RateStep.tsx` (C) | `{ groups: TradeRateGroup[]; rateKey?: string; onRate: (key: string) => void; primary: FlowPrimary; chainId: number /* for RateCardSource → useRateHistory */; onIntro?: () => void /* "← Intro", only when !holding */; glass?: ReactNode }`. Renders `ChoiceGroup` (`aria-label="Rate to trade"`, type-ahead) of `RateCardSource`s, the key line and the quiet line; `data-step-focus` on the checked card. |
| `steps/DirectionStep.tsx` (C) | `{ side?: Side; onSide: (s: Side, via: "row" \| "glass" \| "keys") => void; onContinue: () => void; previews: { up?: PreviewReport; down?: PreviewReport }; todayWad?: bigint; termLabel: string /* "30-day" */; pickRef: MutableRefObject<((s: Side, via: "row" \| "glass") => void) \| null>; glass?: ReactNode }`. It no longer calls `useSidePreview` (TradeFlow's `PreviewSource`s report both sides). Today's clause per row from `glassMath.todayClause(preview.quote, todayWad, preview.summary)`, hidden while either is loading. `pick()` (choose, wash, scroll the row into view on phones; build r2: it never moves on, the CTA or Enter does) is published through `pickRef` in a layout effect, so TradeFlow's `onPickSide` for a zone tap runs exactly the row's code. Keys U/D and the arrows call `pick`. |
| `steps/PeriodStep.tsx` (C) | `{ group: TradeRateGroup; side: Side; termSec?: number; onTerm: (termSec: number) => void; onContinue: () => void; chainId: number; rateFloorWad: bigint \| null; notice: string \| null; earlyExit: (termSec: number) => boolean; glass?: ReactNode }`. Renders `TermTable` (one `TermRow` per offered term) and the end preview; `data-step-focus` on the checked row; `#trade-closed-notice` unchanged. |
| `steps/LevelStep.tsx` (C) | `{ side: Side; targetWad: bigint \| null; targetLive: LiveValue<bigint \| null>; onTarget: (wad: bigint, via: "keys" \| "panel") => void; breakEvenWad?: bigint; todayWad?: bigint; previewStatus: PreviewStatus /* from TradeFlow's PreviewSource */; floorWad: bigint \| null; onContinue: () => void; glass?: ReactNode }`. Writes the default once, **keeping v2's fallback** (`LevelStep.tsx:51-58`): `defaultTarget(side, breakEvenWad, floorWad)` when priced, `defaultTarget(side, todayWad, floorWad)` when `previewStatus` is `unavailable` or `oracleInvalid`, and nothing while `loading` (the CTA reads "Loading rates…" only then). The −/+ panel (mono while moving, §3.9) and the CTA "Continue with {value}". |
| `steps/AmountStep.tsx` (C) | `{ amount; placeholder?; onAmount; decimals?; symbol; bounds: AmountBounds \| null; checking; notional: bigint \| null; maxSpendBase: bigint \| null; balanceText: string \| null; totalInText: string \| null /* "$100.01", for "Your order takes …" */; side: Side; fault: ReactNode; primary: FlowPrimary; glass?: ReactNode }` (ruler and simulator props removed). The field is an always-on `<input inputMode="decimal" aria-label="Amount in {symbol}" data-step-focus>`; the v2 tap-to-type button goes. |
| `hooks/trade/useRateHistory.ts` (C) | `(chainId: number, marketId?: string, termSec?: number, days = 30) => RateHistory` (required parameter first; TS1016 otherwise) with `RateHistory = { status: "loading" \| "loaded" \| "unavailable"; points: { t: number; pct: number }[] }`; react-query `["rateHistory", network, marketId, termSec, days]`, staleTime 5 min. It requests `/historical_swap_rates?network=…&market_id=…&beginstamp=<now − days>&timeframe=1h&tenor=<termSec>`: the endpoint defaults to `5m` with `LIMIT 10000` across every tenor (`api/src/routes/swapRates.ts:36,91`), which would truncate 30 days; `1h` × 30 days × one tenor is 720 rows. A **404 (no rows) is `unavailable`**, not an error. `utils/trade/rateHistory.ts` parses the rows: `reference_rate` is a **decimal fraction** (×100 for percent), `timestamp`; nulls skipped; dedupe by timestamp (a safety net now that one tenor is requested). The network comes from `apiNetworkFor(chainId)` in the same file (1 → `mainnet`, 11155111 → `sepolia`, 8453/84532 → `base`, 42161 → `arbitrum`, 10 → `optimism`; the API accepts exactly these plus `polygon`, `swapRates.ts:52`); RateChartWidget's `getNetworkForApi` is module-private, and it maps local chains to `base`, which this flow must not do. Unknown or local chain → `unavailable`. |
| `steps/ReviewStep.tsx` / `steps/SuccessStep.tsx` (D) | split from TicketStep's props, minus printer, toolbar and share, plus `glass?: ReactNode` (rendered after the lead on review, after the lead as the stamp card on success; §3.10) and `worked: WorkedExample \| null` (review's left-column example, rendered with `glass/WorkedExample`). `ReviewStep` keeps the props `view`, `maxTotalIn`, `amountBase`, `rateSlippageBps`, `totalInSlippageBps` (the harness reads them). Each renders its own eyebrow and h1 (`#trade-ticket-title`, `#trade-success-title`; §1.3) and its own opaque `.ts-review-bar` (§6.1). ReviewStep's CTA label is `ticketAction(...).label`, verbatim. SuccessStep fires no analytics for the lock (Completed is TradeFlow's, §5.4.9). |
| `TradeOrder.tsx` (D) | adds `onGlass: (g: OrderGlass) => void` (primitive-keyed effect; on done the filled quote, §6.2), `targetLive`, `side` and `glass?: ReactNode` (forwarded to `AmountStep`, `ReviewStep` or `SuccessStep`, whichever it renders); client-stamps `quoteAgeText` when its quote key changes; **removes `simAvg` and PayoutSimulator** (the target is the flow's `targetWad`; the null fallback moves to `buildGlassModel`, §3.8); `onBack` becomes optional and ignored until WP-E (§6.4); the amount CTA's enabled label becomes "Continue to review". |
| `hooks/trade/useLockStamp.ts` (D) | `(done: TicketDone \| null, chainId: number) => GlassLock \| null`. `SwapOrderSubmitResult` carries no block number, so this is a second receipt read, with no edit to useSwapOrder: `blockNumber` from `useTransactionReceipt({ hash: done.result.hash, chainId })`; `blockTimeSec` = `successDetails.entryTimestamp` (the block's timestamp: `SwapCore.sol:976` sets `entryTimestamp = block.timestamp`), else `getBlock({ blockNumber }).timestamp`, else null (the stamp then shows the block only). **Under a Safe** the result hash can be the proposal's, not the executed transaction's. No receipt is found, so expect the block-only stamp (when the event carried it) or no stamp (`— OPENED`), never a guessed time. |
| `utils/trade/calendar.ts` (D) | `buildClaimIcs({ endsAtSec, url }) => string`: an all-day "Claim your Kairos position" event; no address or amount. |
| `GetStartedIntro.tsx` (E) | `{ onStart: () => void }`; the page holds first-visit overlays while it is pending or up (§5.3) |
| `components/overlayHold.ts` (E) | `useOverlayHold(active: boolean): void`, `useOverlayHeld(): boolean` (`useSyncExternalStore`, false on the server) |

**Live chip name (WP-0):** `labels.ts` gains `chainDisplayName(chainId)`: 1 → "Ethereum Mainnet" (viem's `mainnet.name` is "Ethereum", which would read `LIVE ON ETHEREUM`), 11155111 → "Sepolia test network", anything else → `targetNetwork.name`.

**Shared helpers (WP-0):** `ui/hooks.ts` takes `useIsoLayoutEffect`, `useMediaQuery`, `useLatest`, `isEditable` from WheelPicker (which re-exports them until deleted; `TradeOrder` imports `useIsoLayoutEffect` from it today). `labels.ts` gains `weekdayDay(sec)` → "Thu 12 Nov", `utcClock(sec)` → "14:02:09 UTC", `stampDate(sec)` → "TUE 13 OCT 2026", `blockText(n)` → "21,034,118", with tests.

### 6.4 Work packages (parallel, disjoint files)

| WP | Scope | Files (new / edit / delete) | Depends on |
|---|---|---|---|
| **WP-0 Contracts, stubs and route** (1 day, first) | Types, helpers, path, **the route move**, and **every cross-package surface as a typed stub**, so A–D compile in any order | **new** `glass/types.ts` (+ `sameOrderGlass` and its test), `ui/hooks.ts`, the **stub modules** in the table below, stub stylesheets `styles/trade-glass.css`, `trade-steps.css`, `trade-review.css`, `trade-intro.css` (empty, scoped). **move** `app/trade/page.tsx`, `app/trade/layout.tsx` → `app/get-started/` (layout imports `trade.css` + the four stubs and gets the §5.2 **title and description**; page unchanged). **edit** `labels.ts` (+ `chainDisplayName`, date and block helpers), `labels.test.ts`, `utils/trade/urlState.ts` (`GET_STARTED_PATH`, `isGetStartedPath`, comment lines 2, 16, 24, 86, 306), `utils/trade/urlState.test.ts` (path cases; comments 277, 319), `TradeFlow.tsx:97,111,384` (`TRADE_PATH` → `isGetStartedPath`, same commit as the move, so `writeUrl` and popstate keep working), `ui/WheelPicker.tsx` (re-export only), `utils/analytics/pageContext.ts:16` (**add** `"get_started"` to `ProductLine`; `"trade"` stays until WP-E), `components/trade/types.ts` (+ `TicketDone`, `TicketNotice`, moved from `TicketStep.tsx:47-50`, which re-exports them), **types only** in `ui/FlowButtons.tsx` (`FlowPrimary` + `hint?`, `after?`), `ui/QuestionHeader.tsx` (+ `eyebrow?`, `accent?`) and `steps/AmountStep.tsx` (props + `glass?`, `notional?`, `maxSpendBase?`, `balanceText?`, `totalInText?`, `side?`, which the v2 body ignores; and the v2-only props `view`, `showSimulator`, `avgWad`, `onAvg`, `todayWad`, `terms`, `onBack`, `backDisabled` become optional, with the v2 body guarding `showSimulator && view`, so WP-D's TradeOrder can stop passing them before WP-C lands), `packages/nextjs/package.json` (`test:trade` becomes a runner over every `*.test.ts` under `utils/trade`, `components/trade` and `hooks/trade`, so each package's tests run in CI on its own merge) | – |
| **WP-A The glass** | The instrument and its card | **replace the stubs** `glass/glassMath.ts`, `glass/GlassCard.tsx`, `glass/WorkedExample.tsx`; **new** `glass/glassMath.test.ts` (geometry from the logo ratio, `rateToY` monotonic and never flipped, sand volume, `placeLabels` at 360/390/1440, `outcomeRows` for Up/Down/`!maxGainReachable`/`!canProfit` (jump and fall drop, today and target never; `bar` within −1..1 when `bestCaseGain > maxLoss`), `splitLines`, the worked example's exact-WAD identity within $0.02 plus its capped and `!canProfit` forms and its key line, `todayClause`, `buildGlassModel` per step including the display-target fallback (break-even, today when unpriceable, none while loading) and clamp, `playedLocks` play-once), `glass/Hourglass.tsx`, `glass/GlassSlider.tsx` (dot grip, `onMoving`), `glass/OutcomeRows.tsx`, `styles/trade-glass.css` | WP-0 |
| **WP-B Design system and shell** | Tokens, scene, shared primitives | **edit** `styles/trade.css` (incl. the opaque sticky bars), `ui/QuestionHeader.tsx`, `ui/FlowButtons.tsx`, `FlowBar.tsx`, `StagePresence.tsx`, `steps/StepBody.tsx` (drop `onBack`; `StepHint` → plain hint), `ui/StatList.tsx` (keep `StatTip`, delete `StatList`), `FaultLine.tsx` (classes only), `TradeFooter.tsx` (copy, optional `side` for the review risk line, `data-analytics`), `TradeStatus.tsx` (copy), `TokenMark.tsx` (comments). **replace the stubs** `ui/Scene.tsx`, `ui/StepRail.tsx`, `ui/ChoiceRow.tsx`, `ui/LearnLink.tsx`. (`ui/RollingNumber.tsx` is not edited: it is deleted in WP-E.) | WP-0 |
| **WP-C Steps 1–5** | Rate, side, term, target, amount | **edit** `steps/RateStep.tsx`, `steps/DirectionStep.tsx` (rows with today's clause, fee note, counterparty, keys U/D, `pickRef`, scroll-into-view), `steps/PeriodStep.tsx` (term table, end preview), `steps/LevelStep.tsx` (target panel with mono-while-moving, teach line per side, the v2 fallback via `previewStatus`, CTA with the value), `steps/AmountStep.tsx` (always-on input + chips only), each with `glass?` rendered at its slot, `data-step-focus` on its control, and **no `RollingNumber` import**. **new** `ui/RateCard.tsx`, `ui/RateCardSource.tsx`, `ui/TermTable.tsx`, `ui/TermRow.tsx`, `ui/AmountChips.tsx`, `hooks/trade/useRateHistory.ts`, `utils/trade/rateHistory.ts`, `utils/trade/rateHistory.test.ts`, `styles/trade-steps.css`. Comments in `hooks/trade/useTradeCatalogue.ts`, `useTradeBalances.ts`, `hooks/useSideQuote.ts` | WP-0 (stubs of A and B) |
| **WP-D Order, review, success** | Wallet steps, lock data, aftercare | **edit** `TradeOrder.tsx` (`onGlass` with the primitive-keyed effect and the filled quote on done, `targetLive`, `side`, `glass` forwarding, client-stamped `quoteAgeText`, remove `simAvg`/PayoutSimulator/`onBack`, `analyticsProduct: "get_started"`, `Get Started Fault Shown`), `steps/TicketFinePrint.tsx` (style **and the §4.8 string rewrites + claim line**), `utils/trade/errors.ts` / `ticketAction.ts` / `payoff.ts` / `rateGroups.ts` (**comments only**). **new** `steps/ReviewStep.tsx`, `steps/SuccessStep.tsx` (all of TicketStep's status logic, PositionId, early-exit copy, executed-fill figures; no share; no `RollingNumber`), `ui/WalletTrack.tsx`, `ui/NextTimeline.tsx`, `hooks/trade/useLockStamp.ts` (imports `TicketDone` from `types.ts`), `utils/trade/calendar.ts`, `utils/trade/calendar.test.ts`, `styles/trade-review.css` | WP-0 (stubs of A and B, AmountStep's optional props) |
| **WP-E Flow, intro, integration** | The hub | **edit** `TradeFlow.tsx` (grid, `StepRail`, the aside `GlassCard` and the `glass` slot element by media query, `playedLocks` and `completedLocks` (`Get Started Completed`), `PreviewSource` × 2, `buildGlassModel` input, `targetLive` and `onTarget(wad, via)` with the `Target Set` dedupe, `sidePick` ref for zone taps, focus lookup with `data-step-focus`, the landed-focus check and `#trade-success-title`, `focusOnMount`, the `QuestionHeader` h1 hidden on `ticket`, eyebrow back, copy, `STEP_LABELS`, analytics names, share removal, no scene), `utils/analytics/pageContext.ts` (remove `"trade"`; `PREFIX_LINES`, `JOURNEY_LINES`), `utils/analytics/pageContext.test.ts`, `app/sitemap.ts`, `components/QuestAnnouncement.tsx` (`!overlayHeld`), `app/get-started/page.tsx` (`<Scene>` around everything, intro decision, `TradeLoading` until decided), `styles/trade-intro.css` (fills the stub). **replace the stub** `components/trade/PreviewSource.tsx`. **new** `components/trade/GetStartedIntro.tsx`, `components/overlayHold.ts`. **delete** every file in the §2 deleted list (incl. `ui/RollingNumber.tsx`), `steps/TicketStep.tsx`, and every interim prop and re-export in the table below. Comment-only edits in `components/guided/*`, `components/learn/LearnPredict.tsx`, `hooks/useSwapOrder.ts:55`, `types.ts`, `tasks/*.md`. Final `rg -i dream` scrub. | all |
| **WP-F QA and harness** (scratchpad) | Proof | **Before WP-0 merges:** capture the v2 `/trade` intro LCP baseline (§7). Then update the e2e, drive, tool and fps scripts (§5.4.8, §6.6, including `fillcheck/e2e.mjs:311,328` and `demo/work/fps-probe*.mjs`), add the Enter-on-review assertion, the amount-input and acknowledgement selectors, and `verify/banned-copy.mjs` + `verify/banned-copy.allow` (§7); add a `/historical_swap_rates` fixture (30 days hourly, one tenor, USDC and USDT) and a 404 variant to the mock-chain harness; screenshots, distinctness board, axe, perf, the newcomer test (§7). | WP-E |

**Shared files and their single owner** (everyone else asks the owner or codes against §6.3):

| File | Owner |
|---|---|
| `TradeFlow.tsx` (WP-0's two-line path change excepted), `app/get-started/page.tsx` | WP-E |
| `packages/nextjs/package.json` | WP-0 makes `test:trade` a runner on day one; nobody edits it after that (new tests are picked up by name) |
| `app/get-started/layout.tsx` (incl. the §5.2 metadata) and the four stub stylesheets' existence | WP-0 (each stub's content belongs to its WP) |
| `utils/analytics/pageContext.ts` | WP-0 adds `"get_started"` to the union; WP-E does the rest (§5.4.4) |
| `styles/trade.css` | WP-B (others use their own stylesheet) |
| `glass/types.ts`, `components/trade/types.ts`, `labels.ts`, `utils/trade/urlState.ts`, `ui/hooks.ts` | WP-0; additions after day one go through the WP-0 owner |
| The stub modules below | WP-0 creates them; from then on each belongs to its final owner, who replaces the body and may only **add** exports |
| `TradeOrder.tsx` | WP-D (renders WP-C's `AmountStep` through its props) |
| `glass/*` | WP-A |

**Stub modules (WP-0).** Every module that one package imports from another is created by WP-0 with its **final exported signature** (§6.3) and a minimal body, so no package waits for another to compile:

| Stub | Final owner | Exports, as in §6.3 | Stub body | Imported before its owner lands by |
|---|---|---|---|---|
| `glass/glassMath.ts` | A | `todayClause(quote: PayoffQuote \| null, todayWad: bigint \| undefined, summary: PayoffSummary \| null): { text: string; tone: "loss" \| "gain" \| "even" } \| null` (A adds the rest) | returns `null` (the row shows no clause) | `DirectionStep` (C) |
| `glass/WorkedExample.tsx` | A | `WorkedExample({ worked, title })` | renders `null` | `ReviewStep` (D) |
| `ui/ChoiceRow.tsx` | B | `ChoiceGroup`, `ChoiceRow` | a working, unstyled radiogroup: roles, `aria-checked`, roving `tabIndex`, arrow keys call `onMove`; `typeAhead` ignored | `RateStep`, `DirectionStep`, `TermTable` (C) |
| `ui/LearnLink.tsx` | B | `LearnLink({ rule, label, step })` | a plain link to `/learn` | the steps' "How it works" (C) |

Modules used only by WP-E (`GlassCard`, `StepRail`, `Scene`, `PreviewSource`) need no stub: WP-E merges last. Steps never import `GlassCard`; they receive the card as `glass?: ReactNode` (§6.2).

**Merge plan: every package is additive, and WP-E removes.** WP-0 merges first; from then on `/get-started` serves with every stylesheet in place, `ProductLine` has `"get_started"`, every cross-package import resolves to a stub, and every cross-package new prop exists (optional) in its type. WP-A, B, C and D then merge to the integration branch **in any order** (recommended: A and B, then C, then D, so the screens fill in from the bottom up), and `pnpm next:check-types` and `pnpm next:test` must pass after each merge. No package removes or renames a prop, an export or a file that another package still uses. It keeps the old surface optional and ignored (marked `@deprecated`) and adds the new one beside it. Any **new** prop that a component in another package must pass stays optional until WP-E, and the component renders a plain empty state without it (a v2 path that needs a hook runs in a small inner component rendered only when the old prop is given, never as a conditional hook). WP-E's integration commit removes all of it once nothing passes it and makes the new props required. The interim surface, found in the code on `feat/simple-trade`:

| Kept until WP-E (optional, ignored) | Owner | Still passed or imported by |
|---|---|---|
| `FlowPrimary` / `FlowButtons` props `kbdHint?`, `onBack?` | WP-B | `TradeFlow.tsx:795`, `TradeOrder.tsx:619`, `DirectionStep:119`, `LevelStep:99`, `PeriodStep:157` |
| `steps/StepBody.tsx` prop `onBack?`; the `StepHint` export | WP-B | `onBack`: DirectionStep, PeriodStep, LevelStep, AmountStep; `StepHint`: `RateStep:78`, `PeriodStep:164` |
| `ui/StatList.tsx` export `StatList` (`StatTip` stays for good) | WP-B | `LevelStep:10` |
| `ui/RollingNumber.tsx`, unchanged (deleted, never extended) | WP-E deletes | `TradeFlow:28` (E), `RateStep:6`, `PeriodStep:9`, `LevelStep:9`, `AmountStep:12` (C drops them), `PayoutSimulator:7` (deleted with it once D drops PayoutSimulator) |
| `ui/WheelPicker.tsx` re-exports `useIsoLayoutEffect`, `useMediaQuery`, `useLatest`, `isEditable` from `ui/hooks.ts` | WP-0 | `TradeOrder` and the v2 steps |
| `steps/TicketStep.tsx` re-exports `TicketDone`, `TicketNotice` from `types.ts` | WP-0 | until nothing imports them from there |
| `AmountStep` props `view?`, `showSimulator?`, `avgWad?`, `onAvg?`, `todayWad?`, `amountLive?`, `terms?`, `onBack?`, `backDisabled?` (made optional by WP-0) | WP-C | `TradeOrder` (until WP-D lands) |
| `LevelStep` props `market?`, `marketId?`, `terms?`, `chainId?`, `onBack?` (it renders from `breakEvenWad`/`previewStatus` when given, else its v2 path in an inner component) | WP-C | `TradeFlow` |
| `RateStep` new `chainId?`, `onIntro?`, `glass?`; `DirectionStep` v2 `pair?`, `terms?`, `chainId?`, `onBack?` and new `previews?`, `todayWad?`, `pickRef?`, `glass?`; `PeriodStep` v2 `onBack?` and new `rateFloorWad?`, `earlyExit?`, `glass?` | WP-C | `TradeFlow` |
| `TradeOrder` prop `onBack?`; new `onGlass?`, `targetLive?`, `side?`, `glass?`; without `targetLive` it keeps the v2 `simAvg` path | WP-D | `TradeFlow` |
| `steps/TicketStep.tsx` stays and compiles; `ReviewStep` and `SuccessStep` are new files that TradeOrder switches to | WP-D | `TradeOrder` until it switches |
| `ProductLine` member `"trade"` | WP-E removes | `PREFIX_LINES`/`JOURNEY_LINES` and `pageContext.test.ts` until WP-E |

Between merges the screens may look half-old; only WP-E's final commit is judged against the PNGs, and the §7 gates run on that commit. If a package cannot stay additive, that package and WP-E land together as one unit and say so in the PR.

### 6.5 Removed behaviour (deliberate)

`TradeOrder`'s internal `simAvg` (the simulator's own average) is gone: the target is one value, `targetWad`, written by the slider, the −/+ panel and the outcome rows. Its null fallback moves to `buildGlassModel` (display-only, §3.8). It never clears the acknowledgement or the lock (existing rule). Share, Post and Edit on success are gone (A8). The amount's tap-to-type button is gone (the field is always an input). `RollingNumber` and every digit roll are gone (§3.9).

### 6.6 Harness selector changes (WP-F)

| Old | New |
|---|---|
| `page.goto(BASE + "/trade")` | `page.goto(BASE + "/get-started?step=rate")` |
| `/trade?step=ticket` | `/get-started?step=ticket` |
| `[role=listbox][aria-label='Rate to trade']` | `[role=radiogroup][aria-label='Rate to trade']` |
| `waitQuestion("Which way will it go?")`, "How long should it run?", "Where will it average?", "How much do you want to put in?", "Which rate do you want to trade?" | "Pay or receive", "Choose how long", "It settles on", "Choose your", "Which rate are you" |
| `.ts-dir-tray [role=radio]:has-text('go up')` | `[role=radiogroup][aria-label='Your side'] [role=radio]:has-text('Pay')` (Up) / `:has-text('Receive')` (Down) |
| `.ts-sentence …'30 days'` | `[role=radiogroup][aria-label='Term'] [role=radio][aria-checked=true]:has-text('30 days')` |
| `flowCtaReady(page, "Continue")` on rate / side / term / target | `"Continue with USDC"` / `"Continue with Up"` (or Down) / `"Continue with 30 days"` / `/^Continue with \d/` (the target's value) |
| `flowCtaReady("Print my ticket")` | `flowCtaReady("Continue to review")` |
| `getByText("Your ticket is ready")` | `#trade-ticket-title` visible |
| `article[aria-label='Your ticket'] .ts-cta` and `… [aria-live=polite][aria-atomic=true]` | `section[aria-labelledby='trade-ticket-title'] .ts-cta` and `section[aria-labelledby='trade-ticket-title'] [aria-live=polite][aria-atomic=true]` |
| `article[aria-label='Your ticket'] details` (fine print) | `section[aria-labelledby='trade-ticket-title'] details` |
| `readReview`: fiber walk from `dt` "What you put in" | fiber walk from `#trade-ticket-title` up to `ReviewStep`'s props (`view`, `maxTotalIn`, `amountBase`, `rateSlippageBps`, `totalInSlippageBps`, unchanged names) |
| `factValue(page, "…")` (`dt`/`dd`) | removed; read the same numbers from `readReview` |
| `getByText("Your position is open")` | `#trade-success-title` visible (text `Your fixed rate is`) |
| `typeAmount`: `button[title='Tap to type an amount']` click, then `input[aria-label^='Amount to put in']` | `input[aria-label^='Amount in']` fill directly (no button): `v2-final/e2e/e2e.mjs:119-120`, `fillcheck/e2e.mjs:119-120`, `v2-final/tools/drive.mjs:167,168,190,197,205`, `measure.mjs:272-273`, `focus.mjs:14` (focus the input); `demo/record.mjs:534` and `demo/work/walk.js:96` (`[role=slider][aria-label^='Amount to put in']`, the old ruler) → the input |
| `label:has-text('I can lose all I put in')`: `v2-final/e2e/e2e.mjs:56,184`, `fillcheck/e2e.mjs:56,184`, `demo/record.mjs:654`, `demo/work/walk.js:216` | `label:has-text('I can lose up to')` |
| review CTA labels | unchanged: `ticketAction`'s ("Allow USDC", "Open Up position · …", "Opening your position…") |
| `fillcheck/e2e.mjs:311,328` `page.waitForURL(/\/trade/)` | `page.waitForURL(/\/get-started/)` |
| (new) | **Enter on review:** in the Allow state and in the Open state, press Enter with focus on `body` and again on the acknowledgement checkbox. Assert the mock chain records no approve and no buy, and the CTA label is unchanged. |
| `drive.mjs:242` "reload on ?step=ticket restores the ticket" check text | `#trade-ticket-title` visible |
| First load | `?step=rate` skips the intro (or set `kairos:onboarding:get-started-intro:v1` in storage) |

---

## 7. Acceptance criteria

**Distinctness (hard gate)**
- [ ] A side-by-side board in `scratchpad/getstarted/verify/dream-vs-glass/` pairs each Dream frame with the built screen at 1440 and 390: c_004 → rate; c_010 → side; c_016 and c_042 → term and target; c_051 and c_070 → amount; print_082 and c_100 → review, opening and success.
- [ ] A fresh reviewer agent, given only the §2 fingerprint list and the board, scores **≥ 8/10** and confirms none of these is visible: a sky, stars, horizon or landscape; dots or a white step pill; a mad-lib sentence or pill states; a drum, wheel, tick ruler or needle; a hockey-stick card or round-arrow footer; an italic-serif target card or a three-row stats list; a big weekday date; a cream button or round back button; a printer, paper, perforation or scallop; a 3×2 grid, "Countdown", or a black instruction box; a pill toolbar, a multiplier chip or a "your return" pill; keycaps; a blur cross-fade; **any digit that rolls or blurs while it changes** (the reviewer drags the target and watches the value); a capsule thumb on the target line; more than one hourglass instrument on a screen.
- [ ] **The banned-copy scan returns zero hits.** It reads only what a user can see or hear, so comments and identifiers (`catalogue.status === "ready"` at `TradeFlow.tsx:220`, "call" in comments) never hit. `scratchpad/getstarted/verify/banned-copy.mjs` (WP-F) parses every `.ts`/`.tsx` file under `packages/nextjs/components/trade`, `app/get-started`, plus `utils/trade/errors.ts` and `utils/trade/ticketAction.ts` (their strings reach the screen), with the `typescript` compiler API, and collects JSX text, string literals, template-literal text and the values of the `aria-label`, `aria-valuetext`, `title`, `alt` and `placeholder` attributes. It skips import paths, `className`, `id`, `key`, `data-*` and `href` values, object keys, and the arguments of `track(...)`. From `styles/trade*.css` it reads only `content:` strings. It tests each against:

  ```
  dream|print my|printing your|ticket is ready|new ticket|pick a |where will|your return would|you'd get back|max loss|countdown|left on the glass|on the clock|\bpour|\bsand\b|how much do you want|put in|from here|get fixed|one line per answer|fill in|live rates ·|scroll, drag|from today|settles to your wallet|your call|my call|another call|calling|\bcall\b|\bbets?\b|\bodds\b|wager|\bready\b|indicative|only the average counts|only thing that counts|\bposts?\b|\bposted\b|\bticket\b|never (lose|owe) more than
  ```

  (case-insensitive). Any hit fails unless it is listed, with file, line, the exact string and a reason, in `scratchpad/getstarted/verify/banned-copy.allow`; the PR quotes the allowlist. Expected allowlist: empty. "put in" has **no** allowed hit: v2.2 rewords the acknowledgement ("I can lose up to…"), the fine print ("What your order takes", "…everything your order took…") and the input label ("Amount in USDC"). The hourglass-v2 prototype passes the same pattern over its rendered text and labels at both widths (all 20 screens).
- [ ] **No digit animates.** A motion probe (WP-F, `verify/digits.mjs`) drags the target for 2 s, holds +, types an amount, picks a chip and plays the lock, sampling every 50 ms every element whose text contains a digit. Outside a step change (whose 16 px rise moves whole screens, and whose outgoing screen is `aria-hidden`), none has a running animation or transition on `transform`, `filter` or `clip-path`, and no element ever holds two copies of a digit string at once (an odometer column). `rg -n "RollingNumber" packages/nextjs` returns nothing.
- [ ] `rg -i dream` over those paths plus `hooks/trade`, `utils/trade` and `utils/analytics` returns nothing.

**Screens** (saved to `scratchpad/getstarted/verify/shots/`, 390×844 @2x and 1440×900 @1x, mock-chain harness with the history fixture; each compared with the matching `hourglass-v2/png/` reference):
- [ ] Intro (disconnected; connected with the checklist ticked); full-page phone shot shows Connect now, Swaps 101, the Terms note, the two-transaction note and the U.S. restriction.
- [ ] Rate; rate with history unavailable (no sparkline, "30-day range unavailable").
- [ ] Side Up and side Down (zone tap and row both selecting, neither moving on by itself: "Continue with Up/Down" or Enter moves on, build r2; at 390 both rows' titles above the sticky bar and, after choosing Down, its whole row visible above the bar; today's clause matches the sign of `payoffAtAverage(today)`).
- [ ] Term (Up and Down header), plus the closed-term notice.
- [ ] Target (Up and Down; the Down default sits within 0.1 pt of today and the line split shows both lines; Down shows the bold spike sentence); target while dragging (the value in Space Mono, the `DRAGGING …` line, the dot grip with its ring), matching `target-drag-*`; target with the preview unavailable (the default comes from today's rate; the CTA is not stuck on "Loading rates…").
- [ ] Amount Up and Amount Down; an amount fault (noEth); a Down `!maxGainReachable` market if the fixture allows (`BEST CASE` floor).
- [ ] Review not connected; review Allow step; review Open step (Up and Down: swapped neck and floor labels); opening (sending: spinner, **glass static**); Safe queued; sent-unconfirmed. The CTA labels are `ticketAction`'s, verbatim.
- [ ] Success Up, success Down, success with an unreadable log (`— OPENED`, no stamp time if neither event nor block time is readable).
- [ ] Lock frames at ~150 / ~700 / ~1400 ms at both widths: the success h1 and lead on screen from the first frame, the chip already `FIXED 5.56% LOCKED`, the stamp rising, the stream static once drawn. On phones these are the success slot's own card. Plus a reduced-motion run where the lock is a crossfade.
- [ ] 360×780 and 375×812 passes on amount, target and review: no horizontal scroll; **no text under 10 px** (the `shoot.js` check, run against the app); no overlapping glass labels (`placeLabels` debug outlines on).

**Behaviour and safety** (mock-chain e2e, updated per §6.6)
- [ ] **Enter on review never approves or buys** (§6.6): Allow and Open states, focus on `body` and on the acknowledgement.
- [ ] **The approve → buy suite passes for Up and for Down, at 1440 and at 390.** Success shows the executed fill (the chip and fixed line from `filledQuote`, not the pre-fill quote), the Position ID from the event, and the stamp from the receipt's block and its timestamp (assert the stamp equals the mock chain's block time, not `Date.now()`). `Get Started Completed` fires **exactly once at each width** (on phones the stamp card mounts before TradeFlow's handler runs, which is why it has its own `completedLocks` set), with no amount or address.
- [ ] Every glass figure equals `summarize`/`payoffAtAverage` on the order's quote (the harness reads `readReview().quote` and recomputes walls, rows and the formula).
- [ ] The amount rule holds: an out-of-bounds typed amount is never applied; chips only offer in-bounds values; Max = min(wallet, term max).
- [ ] Submit lock: reload, the Portfolio round-trip and the Safe-queued paths from the v2 e2e still lock the order; "Open another position" is disabled under a lock.
- [ ] Draft restore: a reload on every step restores rate, term, side, target and amount; the intro never shows over a draft, a lock or a deep link, and TradeFlow never mounts (no `Step Viewed`, no draft write) before the intro has decided. A deep link to `?step=amount` with no target shows the default target's row and formula without writing `targetWad`.
- [ ] The lock plays once: a reload or a Portfolio round-trip on success shows the settled glass; `Get Started Completed` fired once.
- [ ] URLs: every `?step=` value (`rate`, `side`, `term`, `target`, `amount`, `review`, and the internal ids `direction`, `period`, `level`, `ticket`) lands on its screen, and the flow writes the screen spellings; Back and Forward move one step; Back is pinned while busy; no side or amount ever reaches the URL.
- [ ] A network switch while holding does not remount; it does after leaving success.
- [ ] Target: drag, keys, −/+ and an outcome-row pick all write the same `targetWad`; none clears the acknowledgement or the lock.
- [ ] The glass never animates while a transaction is pending (a 2 s screen recording of `opening` shows no SVG change).

**Accessibility**
- [ ] Axe: zero serious or critical issues on every screen.
- [ ] A keyboard-only run from intro to buy at 1440 and at 390, with focus landing (asserted with `document.activeElement`) on the rate radio after Start, each step's `data-step-focus` control (at 1440 the target's slider in the aside card; at 390 the amount input), `#trade-closed-notice`, `#trade-ticket-title` and `#trade-success-title`. At 1440 no slot card exists in the DOM, and at 390 no aside card does.
- [ ] Screen-reader names: rail buttons ("Change side: Up"), the glass summary (`role=img` on the art only, with the slider and listbox as siblings), the slider's value text ("6.10%, above break-even 5.57%"), the outcome listbox options.

**Quality gates** (from the repo root)
- [ ] `pnpm next:check-types`, `pnpm next:lint` and prettier pass.
- [ ] `pnpm next:test` passes, including `test:trade` (WP-0's runner over every `*.test.ts` under `utils/trade`, `components/trade` and `hooks/trade`, so `glassMath`, `rateHistory`, `calendar` and `types` (`sameOrderGlass`) run from the merge that adds each, and `rulerMath` stops when WP-E deletes it), and `test:analytics` with the renamed product line. It also passes after **each** package merge, not only at the end.
- [ ] `pnpm next:build` succeeds; the route list shows `/get-started` and no `/trade`.
- [ ] Performance: a target drag holds 55–60 fps at 390 with 4× CPU throttle (`demo/work/fps-probe*.mjs` on `?step=level`; only the target line, its label, the selected row, the formula and the panel value re-render); no second fixed full-viewport layer (the iOS rule); no SVG filters below 761 px; intro LCP no worse than v2's `/trade`, against a baseline **WP-F captures on `feat/simple-trade` before WP-0 moves the route** (same harness, same throttle, median of 5, saved to `verify/lcp-baseline.json`).

**Newcomer test (launch gate)**
- [ ] Five people who have never traded a rate swap walk the built flow at 390 (Up for three, Down for two) with think-aloud, no help. Pass: at least four of five can say, unprompted, (1) what they are trading, (2) when their side comes out ahead, measured against the fixed rate, (3) the most they can lose and that a sharp move (Down: a short spike) can close it early, and (4) what to do when it ends. No one reads the lower bulb as sand. Notes go in `verify/newcomer/`; a failed item blocks launch and goes back to the copy (§8 risk A).

---

## 8. Open questions and risks

**For the founder**
1. **Share.** v1 success has no Share (A8: one primary, one quiet link). Should "Invite a friend" (`/get-started?rid=…&chain&rate&term`) come back as a header or Portfolio entry point instead?
2. **Quiet link.** The quiet link is "Open another position". The alternative is "Add a reminder", which is already inside the timeline's claim beat. Keep as specified?
3. Has a `/trade` link gone outside the team (e.g. the demo video)? If so, add a permanent redirect.
4. Which §5.4/§5.5 entry points go live, given the menu is unchanged?
5. A server-rendered OG image of the stamped glass (no amount, payout or address) for shared links: later?
6. **Amount chips.** `$100 · $250 · $500 · Max` (no $50, to stay off the reference app's ruler labels). Keep?
7. **Phone amount order.** The adversary offered a further step away from Dream's amount screen: the glass card right under the sub-line, with the field and chips docked above the sticky CTA. Not taken (§1.7, D4: two sticky layers over the iOS keyboard, and the field would fall below the fold). Revisit only if the founder wants more distance there.

**Risks** (owner in brackets)
- **(A, C) The metaphor still asks for a translation.** Mitigated by literal labels on every part and no sand in the lower bulb, but run a five-person newcomer test on side, target, amount and success (Up and Down) before launch. If people read the lower bulb as "sand", drop the term sand to a flat teal fill and keep the rest.
- **(C/D) Down newcomers.** The neck and floor swap meanings for Down. Rendered and labelled, but it is the likeliest confusion; it is part of the newcomer test.
- **(A) Label crowding** on wide-range markets (90 days, high leverage). `placeLabels` priorities plus the rows carry the numbers; covered by tests at 360 px.
- **(A) Hourglass reads as "loading".** The glass never moves while anything is pending; spinners are DaisyUI's. Keep it that way in review.
- **(A, C) The moving target value.** Resolved by design rather than as a fallback: Space Mono with tabular figures while it moves (no jitter, no roll), Instrument Serif at rest (§3.9). If the 120 ms crossfade back to the serif reads as a flicker on slow phones, keep the mono value until the step changes.
- **(C) Risk copy against fit.** The settlement lesson now carries its early-close qualifier on the same screen, and the Down target sub-line runs to about seven lines at 390 (`target-down-390.png`): the glass still starts above the fold, but the value row is near it. If the newcomer test shows people skipping it, move the bold Down sentence into the teaching sketch's key, which is also visible, and keep the sub-line to two sentences.
- **(C) History endpoint.** It can be empty or slow; the rate cards degrade to the live value with "30-day range unavailable"; the harness serves both fixtures. The API returns rows per tenor, so the parser dedupes by timestamp.
- **(D) Block time source.** `entryTimestamp` is the block's timestamp; if the event cannot be decoded, the stamp falls back to `getBlock(blockNumber)`; if that fails too, it shows the block only. It never uses the device clock.
- **(E) Per-slot cards on phones** (§6.2): each step's card mounts with its step and draws only its new marks. If the draw-in on mount feels busy on a phone, show slot cards settled and keep the draw-in for the desktop aside. The lock is safe either way: `playedLocks` lives in TradeFlow.
- **(D) Safe-executed opens:** the result hash can be the proposal's, so the stamp may show the block only or nothing (`— OPENED`). That is correct, never a guessed time.
- **(all) The script still has six beats in Dream's count and order** (adversary, rounds 3 and 4). Fixed decision 1 keeps the six ids and separate screens. The surface and the copy are distinct, and the target beat is softened (lesson-led, prefilled, the CTA names the value, a dot grip, no roll, no footnote). Keep the intro and the named rail; never cut the flow back to bare dots or six unnamed beats. If the founder wants more distance later, the target can fold into the amount screen behind the same `level` id without changing URLs.
- **(all) The prototype's figures are a fixture.** The 60D/90D rates, edges and row values are illustrative; tests assert the build derives them from the quote.

---

## 9. Entry points and 1-day terms (2026-10-14)

**Status:** build spec for five changes Vince asked for on PR #1442 (recorded in `tasks/todo.md`, commit `4c47469`): A show the 1-day terms, B a link from `/get-started` to `/markets`, C a homepage "Swap Now" main CTA, D "Get Started" first in the menu, E a prompt after a wallet connects. It is written so that an engineer who has not read the scouts can build it. The scouts are in the scratchpad (`…/scratchpad/entry/scout-oneday.md`, `scout-connect.md`, `scout-navhome.md`, plus `navprobe/` for the header and hero measurements).

Paths are under `packages/nextjs/` unless they start with `tasks/` or `$H/`. `$H` is the harness, `…/scratchpad/getstarted/verify/harness/`. **Where §1–§8 disagree with this section, this section wins.** The integrator brings §1–§8 into line in the docs commit (§9.7). Every rule in §4.1 still holds: plain words, no "guaranteed", "risk-free", "bet", "odds" or "prediction market", no hype, the §7 banned-copy gate, and no hex colours in components.

### 9.1 Decisions

| # | Decision | Why |
|---|---|---|
| A | Every live term is offered, including the 1-day term, shortest first (USDC: 1, 30, 60, 90 days). **The default stays 30 days.** Without a 30-day term the default is the shortest term of 7 days or more, and only then the shortest term. `?term=1` and drafts with `term: 1` now resolve. | Vince: "dont hide the 1day terms". On mainnet the 1-day markets run at 8x leverage, with early exit off and the "1d signal" premium oracle (`tasks/plan-1d-signal-premium.md`). |
| A1 | **One wording for "no early exit"**, used everywhere a term cannot be closed early: "You can't close it early yourself: it runs to the end unless it hits its loss or gain limit first." The acknowledgement says it in the first person: "I can't close it early myself." The term row keeps its `NO EARLY EXIT` tag. | Today the screen says "a sharp fall … can still close it early" and then "This term can't be closed early." Liquidation and voluntary exit share the words "close early", so the two lines read as a contradiction. Both limits end a no-exit term early: `SwapCore.liquidateSwap` has no `earlyExitAllowed` check and closes on either side (`Utils.isSwapLiquidatable`: the buyer's collateral, or the pool's backing once gains reach the cap); only `exitSwapEarly` is gated (`E550`). So the line names both, matching the fine print's "Once gains reach that, anyone can close the position early", and it no longer introduces "collateral" on the term step. |
| A2 | **Risk words follow leverage.** A market at 4x or more is "tight" (on mainnet only the 1-day markets, at 8x). There "a sharp fall in Aave's rate" becomes "even a modest fall in Aave's rate", and "a short spike in Aave's rate" becomes "even a brief spike in Aave's rate". The copy still names no trigger level and never says "leverage". | At 8x the all-lost wall is about 0.65 pt from the fixed rate (30 days at 2x: about 2.7 pt). "Sharp" undersells that. |
| A3 | **A term under 7 days names its end time as well as its day, in UTC** ("Thu 15 Oct at 14:05 UTC"). Every end day the flow shows is a UTC day, the fine print included. | For a 24-hour term the time is the information. The fine print printed device-local time, so it could name a different day from the lead above it. |
| A4 | "Add a reminder" saves a **timed** event at the exact end, for every term. | All-day events float, so in the Americas they land a local day late. A day late is the whole length of a 1-day position. |
| A5 | The top bulb's sand is never drawn shallower than 24% of the bulb's depth. | 1/90 of the bulb is a 2-3 px sliver on phones. |
| A6 | The default target sits past break-even by **the smaller of 0.5 pt and a quarter of the distance from break-even to the gain cap**, on the 0.05 grid and never less than 0.05. The 30-day default is unchanged; the 1-day default is about 0.15 pt. | +0.5 pt on a 1-day term at 8x is about 80% of the way to the cap, and it opens on "+$77 on $100 in a day". Vince can veto this (§9.9). |
| A7 | `Get Started Completed` gains `{ term, rate }`. | So the 1-day completion rate can be read without a join. |
| A8 | **Pre-merge runtime check:** both live 1-day pools (USDC and USDT) must take a $100-$500 order on each side (§9.8). If not, Vince decides whether to list them anyway. | The USDC 1-day pair was created unseeded. An empty pool would make the table's first row read "Unavailable". |
| B | `TradeFooter`'s exit link goes to **`/markets`** and reads "Browse all markets". The footer sits under the intro, every step, review and success. **There is no second placement.** | The header capsule shows Markets right after Get Started, and Markets is the first phone tab, so it is one tap away on every `/get-started` screen. A third link in the intro's link row would wrap the Start row at desktop and compete with Start. |
| C | Homepage: under the subhead, a **"Swap Now →"** DaisyUI `btn btn-primary btn-lg` to `/get-started` as the main CTA. Then an 80×2 px brand-gradient divider, then the use-case tiles, unchanged. The rest of the hero stays as it is. | This is Vince's label, quoted as written. It matches the Title Case of "Get Started" and "Connect Wallet". |
| D | **"Get Started" (`/get-started`) is first in `appMenuLinks`.** It leads the desktop capsule, the phone More sheet (with `MapIcon`) and the footer's Product column. A 1024-1279 px padding rule keeps the capsule from clipping its last link. | This was Vince's request. The label is Title Case like the other nav labels. It supersedes §5.2's "Nav and link label everywhere: Get started"; the page title stays as it is. |
| E | **A post-connect prompt.** It uses the house `BottomSheet` (a sheet below lg, a centred dialog from lg). It is offered at the first "Wallet Ready" of a fresh, user-initiated connection, at most once per browser per wallet and once per tab session. It is never shown on `/get-started` or `/leaderboard`, never over or straight after another overlay, never in a Safe, and never to a wallet that has opened a swap before or holds an open up/down position. | This was Vince's request. The connect is not the right moment: Early Access, the Terms modal and the signature all come after it, and a sheet over the Terms modal would cancel it and disconnect the wallet (§9.6.5). |
| E1 | Prompt copy: **"New to rate trading?"** / "Our guided first trade takes about 3 minutes and shows the most you can lose before you confirm anything in your wallet." / **[Show me how]** **[Not now]** / "**Get Started** is always in the menu." (below lg: "**Get Started** is always under **More**.") | It lets an experienced visitor opt out without being talked down to. It states the time and what is at stake. It says "confirm anything in your wallet", not "sign", because the person has just signed the Terms message. The footnote avoids "open" (in this flow it means opening a position) and names where the link really is on each layout. |
| W | **Four engineers, five work packages.** WP-0 holds the shared contracts and lands first. The integrator owns WP-0, WP-3, the docs and the harness (§9.7). | It keeps file ownership disjoint. |

### 9.2 1-day terms

#### 9.2.1 Listing (WP-0)

- **`utils/trade/rateGroups.ts`**
  - Delete `MIN_LISTED_TERM_SECONDS`, `RateTerm.hidden` and the `hidden` computation (`:10-11, :19-20, :125-130`). Delete `visibleTerms` (`:137-138`).
  - Add `const MIN_DEFAULT_TERM_SECONDS = 7 * SECONDS_PER_DAY`, exported for the test.
  - `findTerm` searches `group.terms`.
  - `defaultTerm` keeps its three-step chain over `group.terms`: 30 days, then the first term of `MIN_DEFAULT_TERM_SECONDS` or more, then `terms[0]`.
  - Docs:
    - Line 10 goes.
    - `groupPairsByRate`'s last doc line becomes "Terms sort ascending; every live pair is a term, the 1-day term included (founder, 2026-10-14)."
    - `findTerm`'s doc becomes "The term of exactly `days` days, if the rate offers one."
    - `defaultTerm`'s doc becomes "30 days, else the shortest term of 7 days or more, else the shortest term."
- **Call sites** become `group.terms`:
  - `TradeFlow.tsx:295, 520, 539, 742, 885-886`
  - `steps/PeriodStep.tsx:58` (drop the import at `:13`)
  - `ui/TermTable.tsx:45` (drop the import at `:9`)
- **`ui/RateCardSource.tsx:10-11`** `anyMarketIdOf` becomes `group ? (defaultTerm(group) ?? group.terms[0])?.pair.longRateMarketId : undefined`. Without this, "Aave's rate now" (rate step, intro) silently reads from the 1-day market. It is the same oracle, but the `viewCurrentReferenceRate` fallback and the cache keys would change.
- **`utils/trade/rateGroups.test.ts`**
  - `termsOf` maps to days only.
  - USDC is `[1, 30, 60, 90]` and USDT `[30, 60]`.
  - Replace "hidden term is still listed in terms" with "the 1-day pair is first": `terms[0].pair.longRateMarketId === usdc1.up`. Note that "pair keeps Up/Down" already reads `terms[1]`, the 30-day term.
  - Delete "visibleTerms drops the 1 day".
  - "findTerm never returns a hidden term" becomes `findTerm(groups[0], 1)?.termSec === DAY`.
  - Unchanged: "defaultTerm is 30 days", "defaultTerm 60 when there is no 30" (a 1+60+90 rate) and the short-only fallback (1 day).
  - "unpaired markets are dropped" expects `[[30]]`.
  - "exactly 7 days is listed" becomes `[1, 7]` plus `defaultTerm(...)?.termSec === 7 * DAY`.

#### 9.2.2 Shared wording and helpers (WP-0, `components/trade/labels.ts` + `labels.test.ts`)

```ts
/** Terms shorter than this name their end time as well as the day (A3). */
export const SHORT_TERM_SECONDS = 7 * SECONDS_PER_DAY;
export const isShortTerm = (termSec: number) => termSec < SHORT_TERM_SECONDS;

/** "Thu 15 Oct · 14:05 UTC": a day and its UTC time (fine print, glass key, timeline). "" when not a time. */
export const dayAndTime = (unixSec: number) => …weekdayDay + " · " + utcClock(unixSec, { seconds: false })…;

/** An end in prose: "Thu 12 Nov" (7 days or more), "Thu 15 Oct at 14:05 UTC" / "…at about 14:05 UTC" (shorter). */
export const endsProse = (unixSec: number, termSec: number, { about = false } = {}) => …;

/** An end in mono meta: "Thu 12 Nov" (7 days or more), "Thu 15 Oct · 14:05 UTC" (shorter). */
export const endsMeta = (unixSec: number, termSec: number) => …;

/** "1, 30, 60 or 90 days" · "30 or 60 days" · "30 days" · "1 day" · "" for none. */
export const termListText = (days: number[]) => …;
/** "1 to 90 days" for several terms · termLabel for one · "" for none. */
export const termRangeText = (days: number[]) => …;

/** A1. Both limits end a no-exit term early (SwapCore.liquidateSwap has no earlyExitAllowed check). */
export const NO_EARLY_EXIT_LINE =
  "You can't close it early yourself: it runs to the end unless it hits its loss or gain limit first.";
export const NO_EARLY_EXIT_ACK = " I can't close it early myself.";

/** A2: a market at this leverage or more is "tight" (on mainnet only the 1-day markets, at 8x). */
export const TIGHT_LEVERAGE_WAD = 4n * 10n ** 18n;
export const isTightLeverage = (leverageWad: bigint | undefined) =>
  leverageWad !== undefined && leverageWad >= TIGHT_LEVERAGE_WAD;
```

Tests (`labels.test.ts`):
- `endsProse` and `endsMeta` at 30 days (no time).
- At 1 day, with `about` and without.
- A UTC rollover: an open at `2026-10-14T23:30:00Z` plus 1 day gives "Thu 15 Oct at 23:30 UTC".
- An invalid time gives "".
- `termListText` for 4, 2, 1 and 0 terms, and for `[1]` ("1 day").
- `termRangeText([1, 30, 60, 90])` is "1 to 90 days".
- `isTightLeverage` for 3.99x (false), 4x (true) and undefined (false).

**`steps/DirectionStep.tsx`** (WP-0, signatures only; WP-1 owns the file afterwards): `earlyCloseRisk(side, tight = false)`, `earlyCloseLine(side, tight = false)` and `sideRiskLine(side, tight = false)`. The default `false` keeps every current call byte-identical. Tight subjects:

| | Not tight (today) | Tight |
|---|---|---|
| Up | "A sharp fall in Aave's rate" / "a sharp fall in Aave's rate" | "Even a modest fall in Aave's rate" / "even a modest fall in Aave's rate" |
| Down | "A short spike in Aave's rate" / "a short spike in Aave's rate" | "Even a brief spike in Aave's rate" / "even a brief spike in Aave's rate" |

**`components/trade/types.ts`** (WP-0): `TradeTerms` gains `/** A2: the term's markets are tight (≥ 4x). Undefined in old snapshots reads as false. */ tight?: boolean`.

**`components/trade/TradeFooter.tsx`** (WP-0, type only; WP-3 implements it): `TradeFooterProps` gains `tight?: boolean`.

**`utils/trade/urlState.ts` + `components/trade/GetStartedIntro.tsx`** (WP-0, for §9.6): move `GET_STARTED_INTRO = { id: "get-started-intro", version: 1 } as const` into `urlState.ts`, beside `GET_STARTED_PATH`. The intro re-exports it (`export { GET_STARTED_INTRO } from "~~/utils/trade/urlState"`), so `app/get-started/page.tsx` is unchanged. The global prompt then never imports the intro or the glass.

#### 9.2.3 Every 1-day copy change (old → new)

"(<7 d)" means `isShortTerm(termSec)`. "(tight)" means `terms.tight`, or the chosen term's `pair.longRateMarket.leverageMultiplier` through `isTightLeverage`. Rows without a condition apply to every term.

| Where | Today | New | WP |
|---|---|---|---|
| `GetStartedIntro.tsx:35` rail, Term | `30/60/90 days` | `termRangeText(days)`: `1 to 90 days`. While the catalogue loads: `how long it runs` | 1 |
| `GetStartedIntro.tsx:77` learn item 5 | "The top holds the term: 30, 60 or 90 days." | "The top holds the term: 1, 30, 60 or 90 days." (`termListText`). Loading: "The top holds the term: how long it runs." | 1 |
| `glassMath.ts:953` intro callout 5 | "The term: 30, 60 or 90 days, in the top" | "The term: 1, 30, 60 or 90 days, in the top". With no offered terms: "The term: how long it runs, in the top" (also the glass's aria summary, `Hourglass.tsx:137`) | 1 |
| `PeriodStep.tsx:64` risk (tight) | "A sharp fall in Aave's rate can still close it early and lose your whole amount." | "Even a modest fall in Aave's rate can still close it early and lose your whole amount." (Down: "Even a brief spike…"). Both `{risk}` spans (`:87` desktop, `:101` phone) become `<span aria-live="polite">`, so picking the 1-day row announces the stronger line | 1 |
| `PeriodStep.tsx:72` no exit | "This term can't be closed early." | `NO_EARLY_EXIT_LINE`: "You can't close it early yourself: it runs to the end unless it hits its loss or gain limit first." | 1 |
| `TermRow.tsx` end cell (<7 d) | `Thu 15 Oct` | `Thu 15 Oct` with a second mono line `≈14:05 UTC` | 1 |
| `TermRow.tsx` aria-label (<7 d) | "1 day, you pay about 5.43%, ends Thu 15 Oct, no early exit" | "1 day, you pay about 5.43%, ends Thu 15 Oct at about 14:05 UTC, no early exit" | 1 |
| `DirectionStep` rows' risk clause (tight, for the term being previewed) | `sideRiskLine(side)` | `sideRiskLine(side, tight)` | 1 |
| `LevelStep.tsx:296` sub (<7 d) | "A spike late in the term barely moves Aave's 1-day average. Make a guess…" | "In Aave's 1-day average, a spike late in the term counts only for the hours it lasts. Make a guess at that average: it only drives the examples on the next step and doesn't change the trade." | 1 |
| `LevelStep.tsx:346` key (<7 d) | "Amber: Aave's rate, day by day." | "Amber: Aave's rate, hour by hour." | 1 |
| `LevelStep.tsx:350` Up teach line | "The late spike hardly moves it, but a sharp fall in Aave's rate can still close an Up position early, and you would lose your whole amount." | Built from parts: `{spike}, but {risk} can still close an Up position early, and you would lose your whole amount.` `spike` is (<7 d) "A late spike counts only for the hours it lasts", else as today. `risk` is `earlyCloseRisk(0, tight)` in lower case | 1 |
| `LevelStep.tsx:351` Down teach line | "The late spike hardly moves it, but a big enough spike can still close a Down position early." | `{spike}, but {tight ? "even a brief spike" : "a big enough spike"} can still close a Down position early.` | 1 |
| `LevelStep` `DOWN_SPIKE` (tight) | "A short spike in Aave's rate can still close a Down position early, and you would lose your whole amount." | "Even a brief spike in Aave's rate can still close a Down position early, and you would lose your whole amount." | 1 |
| `AmountStep.tsx:108` (tight) | "…if losses use up the collateral first: a sharp fall in Aave's rate can do that." | "…: even a modest fall in Aave's rate can do that." (Down: "even a brief spike…") | 2 |
| `ReviewStep.tsx:231` lead end (<7 d) | "It ends **Thu 15 Oct**; you claim it in Portfolio then." | "It ends **Thu 15 Oct at about 14:05 UTC**; you claim it in Portfolio then." (`endsProse(…, { about: true })`) | 2 |
| `ReviewStep` lead risk (tight) | `earlyCloseLine(side)` | `earlyCloseLine(side, terms.tight)` | 2 |
| `ReviewStep.tsx:358` acknowledgement | "…even before it ends. It can't be closed early." | "…even before it ends. I can't close it early myself." (`NO_EARLY_EXIT_ACK`) | 2 |
| `ReviewStep.tsx:338` → `WalletTrack` | "…starts your 1 day at that block." | "…starts your 1-day term at that block." ReviewStep passes `termText` as `termAdjective(terms.termSec) + " term"`; `WalletTrack.tsx` is unchanged | 2 |
| `TicketFinePrint.tsx:59` | "It settles on the rate's average over the whole 1 day, not where it ends. Early close is different:" | "…over the whole 1-day term, not…" (`termAdjective`: "the whole 30-day term") | 2 |
| `TicketFinePrint.tsx:61` (tight) | "A sharp fall in Aave's rate can do this." | "Even a modest fall in Aave's rate can do this." (Down: "Even a brief spike in Aave's rate can do this.") | 2 |
| `TicketFinePrint.tsx:28` | "This term can't be closed early." | `NO_EARLY_EXIT_LINE`. It follows the gain-cap line ("Once gains reach that, anyone can close the position early…", `:68`), and the two now agree | 2 |
| `TicketFinePrint.tsx:205-208` Ends row | "about Oct 15, 8:00 PM" (device-local) | "about Thu 15 Oct · 14:05 UTC" (`dayAndTime`, UTC, every term). The sub stays "The exact time is set when it opens." | 2 |
| `TradeOrder.tsx:389` fault | "The smallest amount for 1 day is $X." | "The smallest amount for the 1-day term is $X." | 2 |
| `TradeOrder.tsx:397` fault | "Right now 1 day can take up to $X." | "Right now the 1-day term can take up to $X." | 2 |
| `SuccessStep.tsx:273, 278` lead (<7 d) | "…until **Thu 15 Oct**." | "…until **Thu 15 Oct at 14:02 UTC**." (`endsProse(endsAtSec, termSec)`; `about` only when it falls back to the client estimate) | 2 |
| `SuccessStep.tsx:203, 225` timeline `when` (<7 d) | `Until Thu 15 Oct` · `Thu 15 Oct` | `Until Thu 15 Oct · 14:02 UTC` · `Thu 15 Oct · 14:02 UTC` (`endsMeta`) | 2 |
| `SuccessStep.tsx:208` Up (tight) | "If Aave's rate falls hard, it can be closed early and you lose the $X." | "Even a modest fall in Aave's rate can close it early, and you lose the $X." | 2 |
| `SuccessStep.tsx:209` Down (tight) | "A short spike in Aave's rate can close it early, and you lose the $X." | "Even a brief spike in Aave's rate can close it early, and you lose the $X." | 2 |
| `SuccessStep.tsx:69` | "This term can't be closed early." | `NO_EARLY_EXIT_LINE` | 2 |
| `SuccessStep.tsx:229` claim (<7 d) | "When it ends on Thu 15 Oct, claim it in Portfolio…" | "When it ends on Thu 15 Oct at 14:02 UTC, claim it in Portfolio…" | 2 |
| `glassMath.ts:1025` term label sub (<7 d) | `ends thu 15 oct 2026` | `ends thu 15 oct 2026 · 14:05 utc`. The phone shortener (`:1284`) becomes `/^ends \w+ (\d+ \w+) \d+( · .+)?$/i` → `ends $1$2`, giving `ends 15 oct · 14:05 utc` | 1 |
| `glassMath.ts:830` `endsText` → `GlassCard` success key (<7 d) | `Settles Thu 15 Oct` | `Settles Thu 15 Oct · 14:02 UTC` (`endsMeta`) | 1 |
| `glassMath.ts:1141` average-so-far sub (<7 d) | `day 0 of 1` | `hour 0 of 24` | 1 |
| `TradeFooter.tsx` review risk line (tight) | "Gains are capped. A sharp fall in Aave's rate can close it early." | "Gains are capped. Even a modest fall in Aave's rate can close it early." (Down: "…Even a brief spike in Aave's rate can close it early.") | 3 |

Every new string has been checked against the §7 pattern and `banned-copy.mjs`. None contains "from today", "countdown", "on the clock", "sand", "max loss", "ready", "call", "put in" or "from here".

#### 9.2.4 Term step layout: four rows on a phone (WP-1)

Today three rows of 50 px end at 693 px against a 712 px fold (390), 635/680 (375) and 635/648 (360). A fourth row must not push the 90-day row under the sticky bar.
- **`ui/TermRow.tsx`**
  - The `NO EARLY EXIT` tag moves **inside the term's cell**, under "1 day": `<span className="ts-term-row__d">{length}{!earlyExit && <span className="ts-term-row__tag">No early exit</span>}</span>`. This way it adds no row height.
  - The end cell renders `weekdayDay(end)` and, under 7 days, `<span className="ts-term-row__time"><span className="ts-term-row__about">≈</span>{utcClock(end, { seconds: false })}</span>`.
  - The aria-label uses `endsProse(end, termSec, { about: true })`.
- **`styles/trade-steps.css`**
  - `.ts-term-row__d`: `display: flex; flex-direction: column; gap: 3px`.
  - `.ts-term-row__tag`: drop `grid-column`, the negative margin and the padding; add `white-space: nowrap`. It stays 10 px, Space Mono caps, `--ts-ink-4`.
  - `.ts-term-row__e`: `display: flex; flex-direction: column; gap: 3px`.
  - New `.ts-term-row__time`: 11 px (10 px on phones), `--ts-ink-3`.
  - **First lines align.** The row height moves from the track to the element: `.ts-choice.ts-term-row { grid-template-rows: auto; min-height: 56px; align-content: center; align-items: first baseline; }`, and `.ts-term-row__radio` keeps `align-self: center`. One-line rows look as today. In the 1-day row, "1 day", "≈5.43%" and the end date share a baseline and the tag and time hang below, instead of the two-line cells sitting about 7 px above the rate.
  - `@media (max-width: 760px)`:
    - `min-height: 44px` (from a 50 px track).
    - Columns `1.05fr 1fr 1fr 20px` (from `0.95fr 1.1fr 1fr 20px`), so the tag fits at 360.
    - The tag at `letter-spacing: 0.04em`.
    - `.ts-term-row__state { white-space: normal; line-height: 1.2; }`: at 360 the rate column is about 85 px and "PRICING PAUSED" about 91 px, so it wraps to two lines instead of running into the end date (the 1-day markets' new oracle makes that state likelier).
    - Remove the old phone tag margin rule.
- **`glass/glassMath.ts` `glassSizeFor("term", true)`** returns `"side"` instead of `"strip"`. That is 156 px tall, or 128 px under 380 px via `SHORT_PRESETS.side`.
- **Expected fit**, four rows: row 4's bottom at about 695 against 712 (390), about 641 against 680 (375) and about 641 against 648 (360). Desktop: the CTA bottom is about 802 against 860 at 1440. The layout probe proves it (§9.8).

#### 9.2.5 The glass (WP-1)

- **`glass/glassMath.ts`**:
  - `export const MIN_TERM_DEPTH = 0.24;` and `export const termDepth = (fraction: number) => fraction > 0 ? Math.max(MIN_TERM_DEPTH, sandSurface(fraction, 1)) : 0;`. Use it in the label anchor (`:1327`, replacing `sandSurface(model.term?.fraction ?? 1/3, 1)`).
  - The intro branch (`:834`) keeps `days: 30, fraction: 1/3` (illustrative) but takes `offeredDays` from the input. The callout name comes from `termListText(offeredDays)`.
  - The term label sub, `endsText` and the average-so-far sub follow §9.2.3.
- **`glass/Hourglass.tsx:201, 207`**: the sand fill uses `termDepth(t.fraction * settledLower)`. The ticks use `termDepth(d / maxDays)`. The fill, the ticks and the label then agree. With the floor, the `1D` tick sits about 13 px (`side`, 390), 11 px (`side`, under 380) or 41 px (desktop) above the neck, clear of the lower bulb's first scale label (at least 8 px below the neck).
- **Tick labels keep a 10 px pitch.** On `side` the 60D-90D tick gap is about 10.1 px at 390 and 8.4 px under 380, and the labels are 10 px Space Mono (`trade-glass.css:745`). Labels are placed from the chosen term outwards; a label closer than 10 px to one already placed is not drawn, and its tick stays. So the chosen term's label always shows, and at 360/375 the unchosen one of 60D/90D drops its label.
- **`GetStartedIntro.tsx:196`** passes `offeredTermSec: group ? group.terms.map(t => t.termSec) : []` and adds it to the `useMemo` deps.
- **Tests (`glass/glassMath.test.ts`)**:
  - `termDepth(1/90) === 0.24`, `termDepth(1/3) === Math.sqrt(1/3)`, `termDepth(0) === 0`.
  - The area identity (`:256-269`) is asserted only above the floor.
  - Ticks for `[1, 30, 60, 90]` strictly rise.
  - The 1-day term label sub, and its phone short form.
  - `hour 0 of 24`.
  - The intro5 name with `[1, 30, 60, 90]`, and with `[]`.
  - A 1-day 8x `outcomeRows` case: at least 5 rows, today and target never dropped.
  - A 1-day `workedExample`: the formula contains `× 1/365`.
  - `placeLabels` for the term step on the `side` preset at 360 and 390.
  - Tick labels for `[1, 30, 60, 90]` on `side` at 360 and 390: every drawn pair is at least 10 px apart, and the chosen term's label is drawn for each of the four choices.

#### 9.2.6 Steps 1-4 and the hub (WP-1)

- **`TradeFlow.tsx`**:
  - `termsFor(group, termSec)` sets `tight: isTightLeverage(group.terms.find(t => t.termSec === termSec)?.pair.longRateMarket.leverageMultiplier)`.
  - It passes `tight` to `DirectionStep` (from `previewTerm`), to `LevelStep` with `shortTerm={isShortTerm(term.termSec)}` and `gainEdgeWad={sidePreview?.summary?.gainEdgeWad}`, and to `TradeFooter` (`tight={terms.tight}` wherever `side` is passed).
  - At `:722` it sends `track("Get Started Completed", { term: termValue(termSec), rate: tokenValue(symbol) })` for the order's term and token.
- **`steps/DirectionStep.tsx`**: new optional `tight?: boolean`, passed to `sideRiskLine`.
- **`steps/PeriodStep.tsx`**: `tight` is read from the chosen term's pair; the risk line and the no-exit line follow §9.2.3.
- **`steps/LevelStep.tsx`**: new optional `shortTerm?`, `tight?` and `gainEdgeWad?`; the copy follows §9.2.3. `startingTarget` passes `gainEdgeWad` to `defaultTarget`.
- **`components/trade/levelMath.ts` `defaultTarget(side, breakEvenWad, floorWad, gainEdgeWad?)`**:
  - `offset = gainEdgeWad === undefined ? POINT_WAD / 2n : max(LEVEL_STEP_WAD, min(POINT_WAD / 2n, floorTo(|gainEdgeWad − breakEvenWad| / 4n, LEVEL_STEP_WAD)))`.
  - Then today's rounding: Up `ceilTo(be + offset)`, Down `floorTo(be − offset)`, then the floor clamp.
  - The glass's display fallback (`glassMath.ts:815`) passes the side's preview `gainEdgeWad` too.
  - Tests (`levelMath.test.ts`): the 30-day cases are unchanged (0.5 pt). New: 1-day 8x Up (break-even 5.42%, cap 6.05%, gives 5.60%) and the Down mirror; the offset is never under 0.05; no gain edge gives 0.5 pt.

#### 9.2.7 Amount, review, success, reminder (WP-2)

- **`TradeOrder.tsx`**: the two fault strings (§9.2.3). It passes `tight={terms.tight}` to `AmountStep`.
- **`steps/AmountStep.tsx`**: new optional `tight?: boolean`, passed to `earlyCloseLine`.
- **`steps/ReviewStep.tsx`**: `endsProse(…, { about: true })` replaces `weekdayDay` in the lead. It uses `earlyCloseLine(side, terms.tight)`, `NO_EARLY_EXIT_ACK` and `termText`.
- **`steps/TicketFinePrint.tsx`**: the settle line, the tight risk line, `NO_EARLY_EXIT_LINE` and the Ends row (`dayAndTime(Math.floor(terms.endsAboutMs / 1000))`). The local-time `endsAboutDateTime` import goes from this file.
- **`steps/SuccessStep.tsx`**: the lead, the timeline and the claim through `endsProse` and `endsMeta`; the tight follow line; `NO_EARLY_EXIT_LINE` in `earlyExitLine`.
- **`utils/trade/calendar.ts` `buildClaimIcs`**:
  - `DTSTART:${icsDateTime(endsAtSec)}` and `DTEND:${icsDateTime(endsAtSec + 900)}` replace the two `VALUE=DATE` lines.
  - `icsDate` stays for `claimIcsFileName`.
  - The doc comments (`:2`, `:70`) and `ui/NextTimeline.tsx`'s `ReminderLink` comment ("an all-day calendar event") now say "a calendar event at the moment it ends".
  - `calendar.test.ts:62-63` asserts `DTSTART:20261112T140209Z`, `DTEND:20261112T141709Z` and no `VALUE=DATE`.

### 9.3 The `/markets` link (WP-3, `components/trade/TradeFooter.tsx`)

| Variant (where) | Today | New |
|---|---|---|
| `flow` (intro, steps 1-5) | "Done this before? Use the full order form →" | **"Done this before? Browse all markets →"** |
| `review` | "Use the full order form →" | **"Browse all markets →"** |
| `success` | "Want more control? Use the full order form →" | **"Want more control? Browse all markets →"** |

- `<Link href="/markets" className="ts-footer__exit" data-analytics="get_started_markets" data-cta="markets">`. The delegated listener sends `CTA Clicked { cta: "get_started_markets", target: "markets" }`. Nothing else references the old id `get_started_full_form` (no harness selector, test or dashboard), and the PR is unmerged.
- `riskLine(side, tight)`: tight per §9.2.3; `TradeFlow` passes `tight` (§9.2.6).
- Update the doc comments: the props comment lists the three strings above, and the component comment ends "…and the way out to the full market list on /markets (every market and term, each with the full order form)."
- No CSS change: `.ts-footer__exit` (`styles/trade.css:1365`) already has the 44 px tap target, wraps on phones and has a reduced-motion guard.
- There is no other placement (decision B). §4.2, §4.8, §4.9 and §4.10 and the §5.4 rename table (`get_started_full_form` → `get_started_markets`) are updated by the integrator.

### 9.4 Homepage "Swap Now" CTA and divider (WP-3)

**`components/landing/useCases.ts`**: `export type CtaTarget = UseCaseId | "markets" | "earn" | "getStarted";`. Make this the first line of `getUseCaseCta`: `if (target === "getStarted") return { label: "Swap Now", href: "/get-started" };`. The hero's rule "every CTA resolves through getUseCaseCta" then holds, and `LearnCta` can use the same target later.

**`components/landing/LandingHero.tsx`**:
- Add `const getStarted = getUseCaseCta("getStarted");` beside `markets` and `earn`.
- Directly after the subhead `<p>` and before `<ul className="landing-doors">`. The entrance animation sits on a **wrapper**, as the tiles animate their `<li>` (`:97`), never on the button or the divider: `.kairos-hero .kh-anim-up` runs `kh-fadeInUp … both` (`globals.aurora.css:162`), and its filled last keyframe (`opacity: 1; transform: translateY(0)`) would override the divider's 0.6 opacity and the button's `.btn-primary:hover` lift and touch `.btn:active` press.

```tsx
<div className="landing-hero__cta-row kh-anim-up" style={delay(0.16)}>
  <Link
    href={getStarted.href}
    prefetch={false}
    className="btn btn-primary btn-lg gap-2 landing-hero__cta"
    data-analytics="hero_cta_click"
    data-cta="get_started"
  >
    {getStarted.label}
    <ArrowRightIcon className="size-5" aria-hidden="true" />
  </Link>
  <div className="landing-hero__divider" aria-hidden="true" />
</div>
```

- `ArrowRightIcon` (20/solid) is already imported. The tiles keep their delays (0.2 / 0.26 / 0.32); the pill, the badge, the h1, the text links and the trust block are unchanged.
- The doc comment becomes "…a benefit headline, the main CTA (Swap Now → /get-started), a short divider, one compact tile per use case, two secondary links, then the Backed by / Audited by block."

**`styles/globals.landing.css`**, in "HERO DOORS" after `.landing-hero--doors .landing-hero__subhead`. `.btn.btn-lg`'s padding is `!important` (`globals.css:388`), so it survives the hero's unlayered `* { margin: 0; padding: 0 }` reset; only the margins are set here.

```css
/* Main CTA (Swap Now → /get-started) and the short divider before the tiles. The row carries the entrance
   animation, so the button keeps its hover/press transforms and the divider its opacity. */
.landing-hero--doors .landing-hero__cta-row {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 32px;
  margin-top: 32px;
}
.landing-hero--doors .landing-hero__divider {
  width: 80px;
  height: 2px;
  border-radius: 2px;
  background: linear-gradient(90deg, var(--l-grad-from), var(--l-grad-to));
  opacity: 0.6;
}
```

Inside the existing `@media (max-width: 639px)` block:

```css
  .landing-hero--doors .landing-hero__cta-row { width: 100%; max-width: 360px; gap: 24px; margin-top: 24px; }
  .landing-hero--doors .landing-hero__cta { width: 100%; }
```

- **Tokens only.** `--l-grad-from` / `--l-grad-to` are the Aurora teal→blue in both schemes. `.btn-primary` is Aurora's mint gradient. The tiles keep `margin-top` 36 px (28 px on phones).
- **Motion.** The row fades up with the hero (delay 0.16 s, before the tiles' 0.2 s). The button and divider render the same with motion on and off, apart from the entrance; `kh-anim-up` and `.btn` hover transforms are already off under reduced motion (`globals.aurora.css:2828-2843`).
- **Phones.** The CTA is full width (350 px at 390, 335 at 375, 320 at 360). The third tile now ends just under the tab bar at first paint (about +98 px). That is the accepted cost of a full-width main CTA. There must be no horizontal scroll at 360-430.
- **Desktop.** At 1440×900, 1280×800 and 1024×768 the tiles stay in the first screen. The content re-centres, and the pill moves up about 35 px.
- **Analytics.** `CTA Clicked { cta: "hero_cta_click", target: "get_started" }` comes from the existing delegated, consent-gated listener; there is no `track()` call. Landing on `/get-started` starts the `get_started` journey on its own (`JOURNEY_LINES`).
- **Not changed.** The dead `.landing-footer-cta__divider` CSS is left alone (§9.9). Light-mode `btn-primary` contrast is a pre-existing issue, the same as `LandingFooterCTA`.

### 9.5 Menu: "Get Started" first (WP-3)

**`components/Header.tsx`**:

```ts
/** The guided first trade (/get-started). First in every menu: the desktop header, the mobile More sheet, the footer. */
export const GET_STARTED_LINK: HeaderMenuLink = { label: "Get Started", href: "/get-started" };

export const appMenuLinks: HeaderMenuLink[] = [
  GET_STARTED_LINK,
  { label: "Markets", href: "/markets" },
  // …unchanged
];
```

- **Desktop** (`headers/KairosV1Header.tsx`):
  - Get Started leads `.kv1h__capsule` and is the active pill on every `/get-started?step=…`, since `usePathname()` has no query.
  - `NAV_LABEL_MAP` passes the label through unchanged.
  - From any other page, `ul[data-nav-menu="header"]` sends `Nav Clicked { menu: "header", item: "/get-started" }` and resets the flow.
- **On `/get-started` the Get Started link does nothing** (pill and More-sheet row). A soft navigation to a bare `/get-started` would drop `rate`, `term` and `step` from the URL while `TradeFlow` (which listens only to `popstate`) kept its place, and the delegated listener's `resetFlow()` would cut the journey mid-flow, even with a transaction pending. Restarting stays the flow's own job. So, when `isGetStartedPath(pathname)`:
  - `KairosV1Header.tsx` and `MobileTabBar.tsx` render that link with `aria-current="page"` and `data-nav-inert`, and its `onClick` calls `preventDefault()` (the More row still closes the sheet).
  - `analytics/Analytics.tsx`'s nav branch (`:233`) returns early for `link.hasAttribute("data-nav-inert")`: no `resetFlow()`, no `Nav Clicked`. Other menu links are unchanged.
- **Footer** (`Footer.tsx`): the Product column becomes Get Started, Markets, Predict, Earn, Carry, Portfolio, Leaderboard. This is intended: §5.5 listed the footer as an entry point. The footer renders under every `/get-started` screen, so on `isGetStartedPath(pathname)` its Get Started link is inert the same way (`aria-current="page"`, `data-nav-inert`, `preventDefault()`).
- **Dormant headers** (`DefaultHeader`, `BlueprintHeader`) and `app/sitemap.ts` (which already lists `/get-started`) need no change.

**`components/MobileTabBar.tsx`**:
- Import `MapIcon` (heroicons outline; it reads as "a guided route", and stays clear of Swaps 101's `AcademicCapIcon`) and `GET_STARTED_LINK`.
- Add `[GET_STARTED_LINK.href]: MapIcon` first in `MORE_ICONS`.
- The sheet list becomes `const moreLinks = [GET_STARTED_LINK, FIXED_RATES_LINK, ...menuLinks.filter(l => l.href !== GET_STARTED_LINK.href)].filter(l => !tabHrefs.has(l.href));`.
- The sheet order is then: Get Started, Fixed Rates, Predict, Carry, Leaderboard, Swaps 101, Blog, Docs, Contact (then Admin Tools in dev).
- The TABS comment becomes "…Anything else in the menu, plus Fixed Rates, goes to the More sheet, with Get Started first."
- "More" lights on `/get-started`, as for every other sheet page. The tab bar's four tabs are unchanged; on a phone, "first link in the menu" means the More sheet.

**`styles/globals.aurora.css`**, after `.kv1h__nav-link--active:hover` (`:2234`). This is required: it was measured in `navprobe/`. From 1024 to 1279 px the header content row is 992 px wide. Seven links beside a connected wallet with open-position chips clip the capsule's last link (Leaderboard) at today's 18 px padding.

```css
/* 1024-1279px: the header container is 992px wide across this band; seven links beside a connected wallet with
   Portfolio's count chips overflow at 18px padding and the capsule clips its last link. 10px keeps every state clear
   (worst case about 16px either side, 9px with a classic scrollbar). */
@media (min-width: 1024px) and (max-width: 1279.98px) {
  .kv1h__nav-link {
    padding: 9px 10px;
  }
}
```

From 1280 px up nothing changes: the gaps are 195, 129 and 88 px. One residual risk is pre-existing: a long ENS name with both chips can still clip in this band.

### 9.6 Post-connect prompt (WP-4)

#### 9.6.1 Files

| File | Change |
|---|---|
| **new** `components/trade/GetStartedPrompt.tsx` | The component and its copy. It lives under `components/trade/`, so the banned-copy gate scans it. It may import only modules already in the global bundle: wagmi, RainbowKit's modal hooks, `@tanstack/react-query`'s `useIsMutating` and `useQueryClient`, `next/link`, `next/image`, `next/navigation`, `ui/BottomSheet`, `Modal`'s `useOpenModalCount`, `overlayHold`, `utils/trade/urlState`, `utils/onboarding/storage`, `utils/safeWallet`, `utils/analytics`, `hooks/useConnectGate`, `hooks/useIndexer`, `hooks/useOpenBetCount` (the header already runs it), `services/store/termsGateStore`, `services/store/earlyAccessGateStore`, and the util below. **Never** the intro, the glass or `TradeFlow`. |
| **new** `utils/trade/getStartedPrompt.ts` | Constants, storage helpers and the pure `promptVerdict()`. |
| **new** `utils/trade/getStartedPrompt.test.ts` | The verdict table. `test:trade` finds it by name. |
| `components/ui/BottomSheet.tsx` | It exports `useOpenSheetCount()`: a listener set, notified where `openSheets` is pushed (`:112`) and spliced (`:146`), read through `useSyncExternalStore(subscribe, () => openSheets.length, () => 0)`. It gains an optional `ariaDescribedBy?: string` on the dialog element. **Trap fix (every sheet):** today the keydown handler (`:128-142`) wraps only when focus is exactly on the first or last item, but after open focus sits on the sheet itself (`tabIndex -1`, `:118-121`), so the first Shift+Tab escapes to the page behind. When `activeElement` is not one of `items` (the sheet itself, or outside it), Tab focuses `first` and Shift+Tab focuses `last`, both with `preventDefault()`. No other behaviour changes. |
| `hooks/useIndexer.ts` | `useSwapHistoryCount(buyer, enabled)` sits beside `useOpenSwapCount`. The query is `{ swapss(where: { originalBuyer: "<addr lower, sanitizeGqlString>" }, limit: 1) { totalCount } }`, with key `["swapHistoryCount", buyer.toLowerCase()]`, `staleTime: Infinity`, `retry: 1`, and `enabled: enabled && !!buyer`. `originalBuyer` is lowercased by the indexer and is the purchaser even for wrapped positions. The Activity feed already filters on it. |
| `components/ScaffoldEthAppWithProviders.tsx` | Mount `<GetStartedPrompt />` right after `<EarlyAccessGate />` (`:87`). That is inside every provider it needs; it mounts once and persists across routes. |

#### 9.6.2 Trigger: a fresh connection's first Wallet Ready

```ts
// GetStartedPrompt.tsx (sketch)
const queryClient = useQueryClient();
const [latch, setLatch] = useState<{ address: string } | null>(null); // one fresh, user-initiated connection
const onConnect = useCallback(({ isReconnected, connector, address }) => {
  // User-started only: wagmi's connect action sets "connected" while its ["connect"] mutation is still pending
  // (every connect in the app goes through RainbowKit's modal, which calls useConnect); reconnect() runs no mutation.
  const userStarted = !isReconnected && queryClient.isMutating({ mutationKey: ["connect"] }) > 0;
  if (!userStarted || isSafeConnector(connector) || isGetStartedPath(window.location.pathname)) return;
  setLatch({ address });
}, [queryClient]);
const onDisconnect = useCallback(() => { setLatch(null); closeQuietly(); }, []);
useAccountEffect({ onConnect, onDisconnect }); // stable callbacks: subscribes once, before wagmi's reconnect runs
```

- **`isReconnected` alone is not enough.** wagmi's `reconnect()` (`@wagmi/core` 2.16.4 `actions/reconnect.js:10`) sets `status: x.current ? "reconnecting" : "connecting"`, and `useAccountEffect` reports `isReconnected` only after `"reconnecting"`. With no persisted `current` but an authorized connector (cleared site data or an incognito window while MetaMask still authorizes the origin, a first visit in a wallet's in-app browser, an injected wallet winning the first load in the Safe iframe), the load-time auto-connect fires `onConnect` with `isReconnected: false`. It never has a pending `["connect"]` mutation, so the `userStarted` test rejects it.
- **Safe at show time too.** `useSafeAutoConnect` can switch from an injected wallet to the Safe after `onConnect` without a new one, so the verdict also gets `safe = isSafeConnector(connector) || useConnections().some(c => isSafeConnector(c.connector))`, as `useWalletFunnel` does (`:52`).
- An account switch inside the wallet fires no `onConnect`, so it never re-prompts. If `address` changes while latched (before the prompt opens), the latch takes the new address and `readyAt` resets, so `seen`, history and the 3 s limits apply to the wallet actually connected.
- "Ready" means `useConnectGate().screeningStatus === "clear"`. At that point screening has passed and the Terms attestation is signed, the same moment `useWalletFunnel` sends `Wallet Ready`. `readyAt` is recorded the first time it is clear while latched.
- From then, one effect evaluates `promptVerdict(…)` (below) whenever its inputs change, plus a 1 s re-check tick while latched, ready and not open:
  - On `"show"` it starts a **700 ms settle timer**. That covers BottomSheet's 420 ms exit, RainbowKit's close animation and a closing wallet popup.
  - When the timer fires it re-checks the verdict, with `domBusy()` (§9.6.5) folded into `busy`. If it is not `"show"` it keeps waiting on the 1 s tick, which also reads `domBusy()`.
  - On `"show"` it opens and then calls `markPrompted(address)` and `track("Get Started Prompt Shown", …)`, and drops the latch.
- Any `"skip:*"` drops the latch without writing the per-wallet key. The next fresh connect can offer the prompt again, unless the reason is `seen`.

#### 9.6.3 `utils/trade/getStartedPrompt.ts`

```ts
export const PROMPT_KEY_PREFIX = "kairos:getStartedPrompt:v1:"; // + address.toLowerCase(); value: ISO time shown
export const PROMPT_SESSION_KEY = "kairos:getStartedPrompt:session"; // sessionStorage "1"
export const SETTLE_MS = 700, RECHECK_MS = 1_000, HISTORY_WAIT_MS = 3_000, CROWDED_MS = 3_000;

/** Paths where it never shows: the flow itself, and the leaderboard (its own first-swap modal opens there unasked).
 *  A query or hash is ignored, so it takes a pathname or a full path. */
export const isPromptQuietPath = (path: string) => {
  const p = path.split(/[?#]/)[0];
  return isGetStartedPath(p) || /^\/leaderboard(\/|$)/.test(p);
};

export const promptedFor = (address: string): boolean;  // localStorage read; a throw counts as prompted (fail quiet)
export const shownThisSession = (): boolean;            // sessionStorage read; a throw counts as shown
export const markPrompted = (address: string): void;    // writes both; errors swallowed

export type PromptInput = {
  path: string;
  safe: boolean;                               // §9.6.2: the active connector or any connection is a Safe
  ready: boolean;                              // screeningStatus === "clear"
  seen: boolean;                               // promptedFor(addr) || shownThisSession() || hasSeenOnboarding(GET_STARTED_INTRO)
                                               //   || readDraft(sessionDraftStorage()) !== undefined
  openBets: number | undefined;                // useOpenBetCount().count: the header's query, no extra request
  history: "loading" | "error" | number;       // useSwapHistoryCount
  sinceReadyMs: number;                        // 0 until ready
  busy: boolean;                               // §9.6.5: the reactive flags, plus domBusy() on the timer and the tick
};
export type PromptVerdict =
  "wait" | "show" | "skip:path" | "skip:safe" | "skip:seen" | "skip:has_positions" | "skip:crowded";

/** In order: quiet path → skip:path; safe → skip:safe; not ready → wait (no limit before Ready); seen → skip:seen;
 *  openBets > 0 → skip:has_positions (undefined never waits); history loading and sinceReady < HISTORY_WAIT_MS → wait;
 *  history > 0 → skip:has_positions (an error or a slow answer reads as "newcomer");
 *  busy → sinceReady > CROWDED_MS ? skip:crowded : wait; else show. */
export const promptVerdict = (i: PromptInput): PromptVerdict => …;
```

- The dev reset (`localStorage.removeItem("kairos:getStartedPrompt:v1:0x…")` plus the session key) goes in the module's doc comment, as `utils/onboarding/storage.ts` does.
- Addresses appear only in storage keys, never in analytics.
- `useSwapHistoryCount` is enabled only once the latch is set, Ready is reached and `seen` is false. A wallet that skips never costs a query.

**Tests (`getStartedPrompt.test.ts`).** One row per branch:
- the quiet paths (`/get-started`, `/get-started?step=rate`, `/get-started#x`, `/leaderboard`, `/leaderboard/x`; and `/get-started-x` and `/markets` are not quiet);
- safe;
- not ready;
- seen;
- openBets 1 while history is loading (skips at once), and openBets undefined (no wait);
- history loading at 0 ms and at 3001 ms;
- history 0, history 1, history error;
- busy at 2.9 s and at 3.001 s;
- show.

`promptedFor` and `shownThisSession` return true when storage throws, using a stub storage.

#### 9.6.4 Suppression (complete)

| Rule | Where |
|---|---|
| A page-load or WalletConnect restore, or any connect wagmi made without a user `["connect"]` mutation (`isReconnected`, `userStarted`) | `onConnect` |
| A Safe connector (an organisation's wallet; the guided trade is for a person), at connect or once `useSafeAutoConnect` switches to it | `onConnect`, verdict `safe` |
| Connected on `/get-started`, or on `/get-started` or `/leaderboard` at any later check | `onConnect`, verdict |
| This wallet was already prompted in this browser, or storage throws | verdict `seen` |
| Already shown in this tab session (a second wallet in one visit) | verdict `seen` |
| This browser has seen the `/get-started` intro (`kairos:onboarding:get-started-intro:v1`) | verdict `seen` |
| A guided trade is in progress in this tab (a session draft, `kairos:trade:draft:v1`) | verdict `seen` |
| The wallet has ever opened a swap (indexer, any chain, any status), or holds an open up/down position (`useOpenBetCount`, already cached for the header) | verdict `has_positions` |
| Another overlay is up, or opens, and is still up 3 s after Ready (the quest modal after Terms, a chain switch, the OnboardingTour) | verdict `crowded` |

LP, vault and loan positions are not checked: they are not cheap to read, and the guided flow teaches swaps (§9.9).

#### 9.6.5 Overlay coordination

**The hazard.** `Modal.tsx`'s desktop click-outside handler (`:61-80`) closes on any mousedown outside its box. Terms and Early Access close by disconnecting the wallet. So a sheet stacked over them would turn every click on the sheet into a Terms cancel. **The prompt never opens while anything else is up, and it holds first-visit overlays back while it is open.**

```ts
const { connectModalOpen } = useConnectModal();
const { accountModalOpen } = useAccountModal();
const { chainModalOpen } = useChainModal();
const busy =
  useOpenModalCount() > 0 ||        // Terms, Early Access, QuestAnnouncement, Unknown Market, prediction window, leaderboard
  useOpenSheetCount() > 0 ||        // NEW: success/exit/klaim sheets, More sheet, learn sheets (and Modal below lg)
  useOverlayHeld() ||               // components/overlayHold.ts holds (the /get-started intro)
  connectModalOpen || accountModalOpen || chainModalOpen ||  // RainbowKit, incl. the WalletConnect QR
  useTermsGateStore(s => s.isOpen) ||
  useEarlyAccessGateStore(s => s.isOpen || s.checking) ||
  // a wallet signature, transaction or chain switch in flight. Not ["connect"]: an abandoned WalletConnect QR can
  // leave its connect pending until the pairing expires, and the fresh connect has settled by Ready.
  useIsMutating({ predicate: m => m.options.mutationKey?.[0] !== "connect" }) > 0;
const domBusy = () => !!document.querySelector('[aria-modal="true"], .modal.modal-open, .modal-toggle:checked');
```

- `busy` is read only while the prompt is **closed**; the prompt's own sheet raises `useOpenSheetCount`.
- `domBusy()` runs only on the settle timer and the 1 s tick. It catches the OnboardingTour and DaisyUI modals (`LockRateModal`, `AddressQRCodeModal`).
- The analytics consent banner is not modal and is ignored. Toasts are ignored.
- **No queue behind other overlays.** If anything is still in the way 3 s after Ready, the prompt gives up for this connection (`skip:crowded`, no key written). A first connect already runs Terms and a signature; a quest modal that opens as the Terms modal closes, then this prompt, would be four overlays in a row. A later fresh connect can still offer it.
- **While open:** `useOverlayHold(open)`. `QuestAnnouncement` already waits on `!overlayHeld`, and a quest modal already up is put away without being dismissed (`QuestAnnouncement.tsx:65-67`).
- **Close silently (no event; the key is already written):** if the address changes, the wallet disconnects, the route becomes `/get-started` (including after "Show me how"), or something opens over it on its own: `useOpenModalCount()` rises above 0 (an `UnknownMarketModal` once data loads, a `SwapSuccessModal` when a receipt confirms; `Modal` stacks at `z-[9999]` over the sheet's `z-[1000]`, and one Escape would close both) or a RainbowKit modal opens.

#### 9.6.6 UI, copy and accessibility

```tsx
<BottomSheet
  open={open}
  onClose={() => dismiss("close")}            // X, Escape, backdrop, drag
  title="New to rate trading?"
  ariaDescribedBy={bodyId}
  desktopMaxWidth="lg:max-w-md"
  footer={
    <div className="flex flex-col-reverse gap-2 lg:flex-row lg:justify-end">
      <button type="button" className="btn btn-ghost max-lg:h-[50px] max-lg:w-full max-lg:text-[17px]"
        onClick={() => dismiss("not_now")}>
        Not now
      </button>
      <Link href="/get-started?src=connect_prompt" prefetch={false}
        className="btn btn-primary max-lg:h-[50px] max-lg:w-full max-lg:text-[17px]" onClick={accept}>
        Show me how
      </Link>
    </div>
  }
>
  <div className="flex items-start gap-3">
    <Image src="/logo.svg" alt="" width={28} height={28} className="mt-0.5 shrink-0" />
    <div className="space-y-2">
      <p id={bodyId} className="text-base-content/80">
        Our guided first trade takes about 3 minutes and shows the most you can lose before you confirm anything in
        your wallet.
      </p>
      <p className="text-sm text-base-content/60">
        <span className="max-lg:hidden"><b>Get Started</b> is always in the menu.</span>
        <span className="lg:hidden"><b>Get Started</b> is always under <b>More</b>.</span>
      </p>
    </div>
  </div>
</BottomSheet>
```

**Copy, final:**

| Part | Text |
|---|---|
| Title | New to rate trading? |
| Body | Our guided first trade takes about 3 minutes and shows the most you can lose before you confirm anything in your wallet. |
| Footnote, lg and up | **Get Started** is always in the menu. |
| Footnote, below lg | **Get Started** is always under **More**. |
| Primary | Show me how |
| Secondary | Not now |

- "About 3 minutes" is the intro's own figure. The body says "confirm anything in your wallet", not the intro's "sign", because the prompt appears seconds after the Terms signature.
- The footnote depends on D. lg is where the header capsule (`hidden lg:flex`) gives way to the tab bar (`lg:hidden`), and below it Get Started is a More-sheet row. The hidden span is `display: none`, so a screen reader hears one line.
- The title does not restate the connect ("Your wallet is connected"), and the primary does not repeat the flow's name.

**Visual.** It is the house sheet (DM Sans semibold title through `.bottom-sheet__title`) on Aurora's base surfaces, with the hourglass mark, DaisyUI buttons, the footer pattern of `TermsAcceptanceModal`, and semantic classes only (no hex). From lg up it is a centred dialog at `max-w-md`.

**Accessibility.** `BottomSheet` provides:
- `role="dialog"` and `aria-modal`, labelled by the title, and now described by the body;
- focus moved into the dialog after open (the primary is not autofocused, so a stray Enter cannot navigate);
- a Tab/Shift+Tab trap, including the first Shift+Tab from the sheet itself (the §9.6.1 fix), and Escape that closes the topmost sheet only;
- backdrop, X and drag to dismiss;
- focus restore, scroll lock, and a fade under reduced motion.

`dismissible` stays true. Do **not** use `Modal.tsx`: its desktop branch has no role, no `aria-modal`, no label and no focus trap.

#### 9.6.7 Analytics (Get Started family, consent-gated by `track()`)

| Event | When | Props |
|---|---|---|
| `Get Started Prompt Shown` | it opens | `wallet: walletName(connector?.name)` (the brand only, as in the wallet funnel) |
| `Get Started Prompt Accepted` | "Show me how" | none |
| `Get Started Prompt Dismissed` | "Not now", or X / Escape / backdrop / drag | `via: "not_now" \| "close"` |
| `Get Started Prompt Skipped` | the latch is dropped for `has_positions` or `crowded` (other skips send nothing) | `reason` |

- `page` and `product_line` come from the host page's context: that is the useful dimension, where it appeared.
- The accept link's `?src=connect_prompt` flows into the existing `Get Started Step Viewed { src }`. `parseSrc` accepts plain tags, and `nextFlow` ignores a non-journey `src`.
- Do **not** put `data-analytics` on the buttons, or `CTA Clicked` would double-count.
- Nothing is sent before consent; an EEA visitor who has not answered sends nothing. This is by design.

### 9.7 Work packages and file ownership

WP-0 lands first, on `feat/simple-trade`. Each other package works on `feat/simple-trade-<wp>` and merges back in any order. `pnpm next:check-types` and `pnpm next:test` must pass after each merge. The PR ships as one unit, so the interim state after WP-0 (1-day listed with the old copy) never ships. Every cross-package prop is optional and additive, and nothing is renamed or removed across packages after WP-0.

| WP | Owner | Scope | Files (only these) | Depends on |
|---|---|---|---|---|
| **WP-0 Contracts** (½ day) | Integrator (Eng C) | Listing, shared helpers, shared types, the intro constant | `utils/trade/rateGroups.ts`, `rateGroups.test.ts`, the eight `visibleTerms` call sites (`TradeFlow.tsx`, `steps/PeriodStep.tsx`, `ui/TermTable.tsx`: those lines and imports only), `ui/RateCardSource.tsx`, `components/trade/labels.ts`, `labels.test.ts`, `steps/DirectionStep.tsx` (helper signatures only), `components/trade/types.ts` (`tight?`), `TradeFooter.tsx` (the `tight?` prop type only), `utils/trade/urlState.ts`, `GetStartedIntro.tsx` (the re-export line only); the harness base in the same landing: `$H/lib.mjs` (the prompt-key seed and the `prompt`, `analytics` and `swapCount` options) and `$H/server.mjs` (`totalCount`, `MOCK_SWAP_COUNT`, the `x-mock-swap-count` header), so WP-4 can verify its own package and existing suites carry the seed before the prompt merges | – |
| **WP-1 1-day: steps, glass, intro** (2 days) | Eng A | §9.2.3 rows marked 1, §9.2.4-§9.2.6 | `TradeFlow.tsx`, `steps/PeriodStep.tsx`, `steps/DirectionStep.tsx`, `steps/LevelStep.tsx`, `levelMath.ts`, `levelMath.test.ts`, `ui/TermTable.tsx` (if needed), `ui/TermRow.tsx`, `GetStartedIntro.tsx`, `glass/glassMath.ts`, `glass/glassMath.test.ts`, `glass/Hourglass.tsx`, `glass/GlassCard.tsx` (if needed), `styles/trade-steps.css` | WP-0 |
| **WP-2 1-day: amount, review, success, reminder** (1 day) | Eng B | §9.2.3 rows marked 2, §9.2.7 | `TradeOrder.tsx`, `steps/AmountStep.tsx`, `steps/ReviewStep.tsx`, `steps/TicketFinePrint.tsx`, `steps/SuccessStep.tsx`, `ui/NextTimeline.tsx` (comment), `utils/trade/calendar.ts`, `calendar.test.ts`, `styles/trade-review.css` (if needed) | WP-0 |
| **WP-3 Entry points B, C, D** (1 day) | Integrator (Eng C) | §9.3-§9.5 | `TradeFooter.tsx`, `components/landing/LandingHero.tsx`, `components/landing/useCases.ts`, `styles/globals.landing.css`, `components/Header.tsx`, `components/MobileTabBar.tsx`, `components/headers/KairosV1Header.tsx` and `components/analytics/Analytics.tsx` (the inert link only, §9.5), `styles/globals.aurora.css` | WP-0 |
| **WP-4 Post-connect prompt** (1½ days) | Eng D | §9.6 | **new** `components/trade/GetStartedPrompt.tsx`, `utils/trade/getStartedPrompt.ts`, `utils/trade/getStartedPrompt.test.ts`; `components/ui/BottomSheet.tsx`, `hooks/useIndexer.ts`, `components/ScaffoldEthAppWithProviders.tsx`; **new** `$H/connect-prompt.mjs` | WP-0 |
| **Integration, docs, harness, QA** | Integrator (Eng C) | Merges, §9.8, the doc commit | `$H/e2e.mjs`, `$H/layout.mjs`, `$H/shots.mjs`, new `$H/run-r7.sh` and `$H/entry-probe.mjs`; `tasks/plan-get-started.md` (§1.1 table, §3.10, §4.2, §4.5, §4.6, §4.8-§4.10, §5.2 nav label, §5.4.9 rename table, §5.5 entry points now built, §8 Q4 answered), `tasks/plan-guided-trade.md` (the "1-day hidden (Q2)" lines `:24, 57-59, 340, 348`, reversed), `tasks/plan-homepage-use-cases.md` (§4.0/§5: the hero CTA, the divider, `hero_cta_click`), `tasks/todo.md`, PR #1442 body | all |

**Shared files and their single owner.**
- `labels.ts`, `types.ts` and `urlState.ts` belong to WP-0. A later addition goes through the integrator.
- `DirectionStep.tsx` and `GetStartedIntro.tsx` belong to WP-1 after WP-0's lines.
- `TradeFooter.tsx` belongs to WP-3 after WP-0's prop type.
- `packages/nextjs/package.json` is not edited (`test:trade` finds new tests by name).

**Cross-package props** (all optional):

| Prop | Owner | Set by |
|---|---|---|
| `TradeTerms.tight` | WP-0 | WP-1 (`termsFor`), read by WP-2 |
| `TradeFooter.tight` | WP-3 | WP-1 |
| `AmountStep.tight` | WP-2 | WP-2 |

### 9.8 Verification

**Commands** (repo root, after every merge and on the final commit):
- `pnpm next:check-types`. It must match the container's 17-error baseline; CI is green on `dev`.
- `pnpm next:lint`.
- `pnpm --filter @se-2/nextjs exec prettier --check` on every changed file.
- `pnpm next:test`. Its `test:trade` covers `rateGroups`, `labels`, `levelMath`, `glassMath`, `calendar` and `getStartedPrompt`.
- `pnpm next:build`. The route list is unchanged, and "First Load JS shared by all" grows by under 5 kB against `4c47469`. More would mean the prompt pulled the flow into the global bundle.
- `node $H/banned-copy.mjs` must return zero hits; it now scans `GetStartedPrompt.tsx` too.
- A one-off `rg -n "Swap Now|Get Started|Browse all markets" packages/nextjs/components/{landing,Header.tsx,MobileTabBar.tsx}` reviewed against §4.1.

**Pre-merge runtime check (A8).** On mainnet, for each 1-day market (USDC `0xa2642747…8743` / `0xf294505a…03f4`, USDT `0x39731cdc…da33` / `0x7c5623cd…7a8b`):
- read the pool's free collateral (total minus locked) and its hourly buy limit (`buyRateLimitWad`, 20% of the pool per hour). The `/markets` table shows the liquidity.
- confirm each side can take a $500 order now.

Post the numbers in the PR. If any side cannot, ask Vince before merging. Listing still works: the row reads "Unavailable", or the amount step reads "This term is full right now."

**Harness changes** (integrator, unless noted; `server.mjs` and `lib.mjs` land with WP-0, §9.7):
- **`$H/server.mjs`**
  - `graphqlResponse`: any list field whose selection contains `totalCount` or `items` returns `{ items: [], totalCount: N, pageInfo }`.
  - For `swapss`, `N` is the request's `x-mock-swap-count` header, else `MOCK_SWAP_COUNT` (default 0); 0 for other fields. Today a `{ totalCount }`-only query gets `null`.
- **`$H/lib.mjs` `openContext`**: by default seed `"kairos:getStartedPrompt:v1:0x70997970c51812dc3a010c7d01b50e0d17dc79c8"` (the test wallet, Hardhat #1), so existing specs never meet the prompt. `openContext({ …, prompt: true })` skips the seed. `openContext({ …, analytics: "granted" })` sets `kx_analytics` to granted, so localhost debug mode logs `[analytics] <event> <props>` to the console for capture. `openContext({ …, swapCount: N })` adds `x-mock-swap-count: N` where the `/graphql` route forwards to the mock (`:110`), so one mock server serves every swap count.
- **`$H/e2e.mjs`**
  - `--term 1|30` (default 30), with `TERM_LABEL` "1 day" / "30 days". `tradeToReview` clicks `[role=radiogroup][aria-label='Term'] [role=radio]:has-text('${TERM_LABEL}')` and waits for `aria-checked=true`, then `flowCtaReady(page, "Continue with " + TERM_LABEL)`.
  - `verifyBuy` reads a market map: `{ 1: { Up: "0xa2642747…8743", Down: "0xf294505a…03f4" }, 30: { Up: USDC_30D_FIXED, Down: USDC_30D_FLOAT } }`.
  - **1-day checks:**
    - four term rows, 1 day first, its tag inside `.ts-term-row__d`, and its aria-label ending "at about HH:MM UTC, no early exit";
    - "Continue with 30 days" is the default CTA on arrival;
    - no `.tr-early` on review, and the acknowledgement contains "I can't close it early myself.";
    - the review lead contains "at about" plus a UTC time;
    - the fine print's Ends row matches `/about \w{3} \d+ \w{3} · \d\d:\d\d UTC/`;
    - the target step shows "hour by hour";
    - the default target is at most 0.25 pt past break-even;
    - the worked formula contains "× 1/365";
    - the success lead contains `endsProse(blockTime + 86400, 86400)` for the mock chain's block time, and the success contains `NO_EARLY_EXIT_LINE`;
    - "Add a reminder" (`page.waitForEvent("download")`) gives an ICS whose `DTSTART` equals `icsDateTime(blockTime + 86400)` and which has no `VALUE=DATE`.
  - The 30-day suite also asserts the timed ICS and the "Browse all markets →" footer (`href="/markets"`) on the intro, a step, review and success.
- **`$H/layout.mjs`**:
  - `KEYS.term` adds `termRow(3)`.
  - A new assertion: every `.ts-term-row__tag`, `.ts-term-row__time` and `.ts-term-row__state` box lies inside its cell (no overflow into the next column); the state is forced with the paused fixture at 360.
  - On the term step at 360, 375 and 390, for each of the four choices: the drawn term tick labels do not overlap and their centres are at least 10 px apart, and the chosen term's label is drawn (§9.2.5).
  - In the 1-day row, the first lines of "1 day", the rate and the end date share a baseline within 1 px (§9.2.4).
  - Row 4's bottom must be above the sticky bar at 360, 375 and 390, on both the Up and the Down header.
- **`$H/shots.mjs`**: a `--term 1` pass (`base = { rate: "usdc", term: 1 }`) for term, target, amount, review and success, beside the default pass.
- **New `$H/entry-probe.mjs`** (the method of `scratchpad/entry/navprobe/measure3.mjs`, against the app). For the header at 1024, 1180, 1280 and 1440, in three states (disconnected; connected; connected with `swapCount: 3`, so the swap chip shows):
  - `.kv1h__nav.scrollWidth <= .kv1h__capsule.clientWidth + 1`;
  - the logo, capsule and right-cluster gaps are at least 8 px.
  - Re-run `navprobe/measure3.mjs` against the built CSS for the both-chips worst case (bets are not in the mock).
  - The More sheet at 390 has "Get Started" as its first row, with the map icon.
  - The footer's Product column starts with "Get Started".
  - The homepage at 1440×900, 1280×800, 1024×768, 390×844, 375×667 and 360×740, dark and light, has the CTA under the subhead and the divider between the CTA and `.landing-doors`, with no horizontal scroll and a visible focus ring on the CTA (Tab to it). Run it twice: `motion: "no-preference"` (measured after the 0.8 s entrance) and `motion: "reduce"`. In both, the divider's computed `opacity` is `0.6`; with motion on, hovering the CTA gives a computed transform of `translateY(-2px)` (matrix `…, -2`).
  - On `/get-started?rate=usdc&term=30&step=term`, clicking the Get Started pill (1440) or its More row (390) leaves the URL and the step unchanged, and logs no `Nav Clicked` (§9.5).
  - With analytics granted, clicking the CTA logs `CTA Clicked { cta: "hero_cta_click", target: "get_started" }`.
- **New `$H/connect-prompt.mjs`** (WP-4), at 1440 and 390, with `prompt: true` and `analytics: "granted"`:
  1. On `/`, connect through the header's Connect Wallet, the RainbowKit modal, the test wallet, Terms and the signature. While the Terms modal is open there is no `[role=dialog]:has-text('New to rate trading?')`. After the signature the sheet appears within 3 s.
  2. `document.activeElement` is inside the dialog. One Shift+Tab straight after open keeps it inside `[role=dialog]` (the §9.6.1 fix), then twelve Tabs and twelve Shift+Tabs stay inside it. Escape closes it, and `Get Started Prompt Shown` then `Dismissed { via: "close" }` are logged once each.
  3. The per-wallet key is written.
  4. A reload (a restored connection) shows no sheet. Then a load-time auto-connect that is not a restore: remove every `wagmi.*` key, the per-wallet key and the session flag while the test wallet stays authorized (its EIP-6963 connector is targeted, so `isAuthorized` needs only `eth_accounts`, which the wallet's Node-side `connected` flag keeps answering), and reload. wagmi connects with `isReconnected: false`; expect no sheet within 5 s and no per-wallet key written.
  5. Disconnect, then connect again: no sheet (the key and the session flag).
  6. A fresh context, connecting on `/get-started?step=rate`: no sheet; then `/markets`: still none (the latch was consumed).
  7. A fresh context with `swapCount: 1`: no sheet, and `Skipped { reason: "has_positions" }`.
  8. Crowded (1440): a fresh context; as soon as the Terms modal closes, open the RainbowKit account modal from the header and keep it open 4 s. No sheet appears, `Skipped { reason: "crowded" }` is logged, and no per-wallet key is written; closing the account modal brings no sheet. (The live quest is not used: its modal opens on load, and the pointer connect's outside mousedown dismisses it, so it is never pending at Ready. The rule covers it the same way.)
  9. "Show me how" lands on `/get-started?src=connect_prompt` with the intro up, the sheet closed, `Accepted` logged and no `Dismissed`.
  10. Connecting on `/leaderboard` shows no sheet.
  11. "Not now" logs `Dismissed { via: "not_now" }`.
  12. With nothing open, `domBusy()` is false on `/`, `/markets`, `/market/<30d id>`, `/portfolio`, `/earn` and `/borrow` (no always-mounted `aria-modal`).
- **New `$H/run-r7.sh`**, output in `…/verify/r7/`:
  - the r5 e2e suite unchanged (30-day; it must stay green);
  - `e2e up up-1d 8585 … --term 1`;
  - `e2e down down-1d-pf 8586 … --term 1` with `MOCK_PROTOCOL_FEE_WAD=5000000000000000 MOCK_PREMIUM_BPS=20` (near the fee-over-cap edge at 8x: it tests the "can only lose" copy);
  - `e2e up up-1d-kinked 8587 1440-dark --term 1` with `MOCK_UTIL_MODEL=kinked` (mainnet-like 1-day fees);
  - then `shots.mjs` (both passes, at 1440/390/375/360), `layout.mjs`, `entry-probe.mjs`, `connect-prompt.mjs`, `banned-copy.mjs`, `summarize.mjs`.

**Screenshots** (1440×900 @1x and 390×844 @2x, dark, in `…/verify/r7/shots/` and `…/verify/r7/entry/`; compare 30-day screens with r5):
1. The homepage hero: the CTA, the divider and the tiles (also 1440 light; 375 and 360), with motion on (after the entrance) and reduced; the two must match.
2. The header: disconnected, connected with the chip, and active on `/get-started` (also 1024 and 1180).
3. The More sheet (390) and the footer's Product column (1440).
4. The intro, full page: the rail "1 to 90 days", learn item 5, glass callout 5, and the footer "Done this before? Browse all markets →".
5. Term, Up and Down: four rows, the 1-day tag in-cell with its time line, its first line level with the rate, row 4 above the bar, and the tick labels apart (also 375 and 360).
6. Term with 1 day chosen: visible sand, the `1D` tick, "Even a modest fall…".
7. Target, 1-day Up and Down: "hour by hour", the default target near break-even.
8. Amount, 1-day Up.
9. Review, 1-day Up: the lead's end time, the acknowledgement, the fine print open on its Ends row.
10. Success, 1-day Up: "until … UTC", the timeline, the key "Settles … · … UTC", "hour 0 of 24", and the footer "Want more control? Browse all markets →".
11. The post-connect prompt: the centred dialog (1440) and the sheet (390), with focus in the dialog.

### 9.9 Out of scope

- A Get Started slot in the phone tab bar (it would displace one of the four tabs), and a disconnected-only header pill.
- The other §5.5 entry points: the Swaps 101 primary, Portfolio empty states, `/predict`'s "guided version" link, the market-tour welcome, referral links. Also retargeting `/leaderboard`'s "Get on the board" nudge from `/predict` to `/get-started`, which is a product call for Vince.
- A second `/markets` link on the intro (decision B). Revisit if the analytics show experienced visitors arriving through "Swap Now" and bouncing from the intro.
- The WalletConnect-reload heuristic: a tab the OS discarded during a mobile WalletConnect deep link reloads as a restore and misses the prompt. Accepted for v1; the miss is silent.
- An OnboardingTour overlay hold; LP, vault and loan position checks; more quiet paths for inline connects (`/market/*`, `/predict`, `/borrow`, `/fix-rate`, `/earn`: one regex in `isPromptQuietPath`, but it narrows Vince's "after wallet connect", so it is his call). Revisit if `Dismissed` by `page` is high there.
- A muted caption under "Swap Now" (e.g. "Guided first rate trade · about 3 minutes"), since "Swap Now" can read as a token swap. Vince specified the hero exactly and phones already lose about 98 px of tiles; offer it to him with the shots.
- Leverage-scaled slippage (for Vince): the default ±10 bp rate bound moves break-even about 15% of the wall distance at 8x, against about 4% at 2x. Also the protocol fee: at about 0.6%/yr or more, 1-day at 8x can only lose. The "can only lose" copy exists.
- **Vince may veto A6** (the scaled default target). Then `defaultTarget` drops the `gainEdgeWad` parameter, and 1-day opens at +0.5 pt.
- Others:
  - a 24-hour sparkline for the 1-day rate card;
  - a phone scale step of 0.5 when the domain is under 2 pt;
  - a tag reading "smaller moves close it";
  - deleting the unread `TradeTerms.endsAbout` and the dead `.landing-footer-cta__divider` CSS;
  - light-mode `btn-primary` contrast;
  - a `/trade` redirect;
  - copy A/B tests.

### 9.10 Review ledger r1

**Blocking** (all accepted; each claim checked against the code cited):

| Item | Resolution |
|---|---|
| `NO_EARLY_EXIT_LINE` wrong (newcomer and engineering lenses) | Correct. `SwapCore.liquidateSwap` (`:1227`) has no `earlyExitAllowed` check and `Utils.isSwapLiquidatable` sets `isPoolLiquidatable` once gains use up the pool's backing; only `exitSwapEarly` is gated (`:1127`, `E550`). New line: "You can't close it early yourself: it runs to the end unless it hits its loss or gain limit first." It agrees with `TicketFinePrint.tsx:68`'s gain-cap line and drops "collateral" from the term step. `NO_EARLY_EXIT_ACK` unchanged; the e2e asserts the constant. Updated A1, §9.2.2, §9.2.3 (`PeriodStep:72`, `TicketFinePrint:28`; `SuccessStep:69` uses the constant). Passes `banned-copy.mjs`'s patterns. |
| Trigger latches wagmi auto-connects (§9.6.2) | Correct: `reconnect.js:10` uses `"connecting"` with no persisted `current`, and `useAccountEffect.js:12-18` then reports `isReconnected: false`. `onConnect` now also requires a pending `["connect"]` mutation (`connect.js:24-32` sets "connected" before the mutation settles; RainbowKit's modal calls `useConnect`; the app has no other connect path). The verdict gains `safe` (active connector or any connection), as `useWalletFunnel.ts:52`. The bullet's claim is corrected. Harness step 4 adds the cleared-storage reload. |
| BottomSheet trap leaks on the first Shift+Tab (design and engineering lenses) | Correct (`BottomSheet.tsx:118-121`, `:136-142`). WP-4 fixes it for every sheet: Tab or Shift+Tab from a non-item goes to `first` or `last` with `preventDefault()` (§9.6.1). §9.6.6 wording updated; harness step 2 adds Shift+Tab straight after open and twelve Shift+Tabs. |
| `kh-anim-up` on the CTA and divider (§9.4) | Correct (`globals.aurora.css:162`, `both` fill). The animation moves to a `landing-hero__cta-row` wrapper (flex column, centred, 32/24 px gap and margin, `max-width: 360px` on phones with the CTA at full width). The entry probe and shot 1 run with motion on and reduced and assert opacity 0.6 and the hover lift. |

**Non-blocking**, numbered in the order raised:

| # | Item | Resolution |
|---|---|---|
| 1 | Risk at the point of choice | Applied: both `{risk}` spans on the term step are `aria-live="polite"`. No in-row cue; the tag already reads "No early exit". |
| 2 | LevelStep sub word order | Applied, as suggested. |
| 3 | "before you sign" in the prompt | Applied: "before you confirm anything in your wallet". |
| 4, 20 | Footnote "open", and no menu below lg | Applied: "**Get Started** is always in the menu." / below lg "…always under **More**." |
| 5 | Four overlays in a row; inline connects | Overlays applied: the 15 s queue becomes `skip:crowded` 3 s after Ready, no key written. More quiet paths for inline connects are left to Vince (§9.9): they narrow his "after wallet connect". |
| 6 | "Swap Now" reads as a token swap | Not applied: Vince specified the hero, and a caption costs phone height. Offered to him in §9.9. |
| 7, 21 | Quiet-path test with a query | Applied: `isPromptQuietPath` strips `?`/`#`; the row stays, plus a `#` row. |
| 8 | Abandoned WalletConnect `connect` keeps `busy` | Applied: `useIsMutating` with a predicate that excludes `["connect"]`. |
| 9 | `readyAt` survives an address change | Applied: the latch holds the address; a change resets `readyAt`. |
| 10 | Active Get Started pill mid-flow | Decided: a no-op on `/get-started` (`aria-current`, `data-nav-inert`, `preventDefault`; Analytics skips it). Probe added. |
| 11 | Open bets are cheap | Applied: `useOpenBetCount().count > 0` is `has_positions`; it never waits. |
| 12 | A Modal opening over the open prompt | Applied: the prompt closes silently when `useOpenModalCount()` rises or a RainbowKit modal opens. No harness step (the mock has no deterministic trigger); checked in review. |
| 13 | Step 8 unreachable | Agreed (a pointer connect dismisses the quest). Step 8 now tests `crowded` with the account modal. |
| 14 | `MOCK_SWAP_COUNT` per context | Applied: `openContext({ swapCount })` sends `x-mock-swap-count`. |
| 15 | Harness changes land too late | Applied: `lib.mjs` and `server.mjs` land with WP-0. |
| 16 | Hover lift lost | Covered by the wrapper (blocking item 4). |
| 17 | Tick-label spacing on `side` | Applied: 10 px label pitch, chosen term always labelled; glassMath test and layout assertion. The stale 14 px figure is now 13/11 px. |
| 18 | "Pricing paused" overflow at 360 | Applied: it wraps on phones; `.ts-term-row__state` is in the in-cell assertion. |
| 19 | 1-day row out of line | Applied: rows align on their first baseline (`align-content: center`, `align-items: first baseline`); layout assertion and shot 5. |

---

## 10. Five steps, a what-if calculator, and less text (2026-10-14)

**Status:** build spec for Vince's two asks after #1442 merged. Branch `feat/get-started-simplify`, from `dev` at `ba912a7`. Paths are under `packages/nextjs/` unless they start with `tasks/` or `$H/` (the harness, `…/scratchpad/getstarted/verify/harness/`). **Where §1–§9 disagree with this section, this section wins.** §4.1's banned list and the §7 gate still hold (no "guaranteed", "risk-free", "bet", "odds" or "prediction market"). Aurora only, DaisyUI, no hex colours in components, no `console.log`. The before state is in `…/scratchpad/simplify/before/`: every screen at 390×844 @2x and 1440×900, plus `words.json`, shot with `…/scratchpad/simplify/shoot.mjs`.

### 10.1 Decisions

| # | Decision | Why |
|---|---|---|
| T | **The target becomes a what-if calculator (Vince's option 2).** Step 4 (`level`, "Your target average") is deleted, so the flow has 5 steps: rate, side, term, amount and review, then success. The Amount step gets an optional calculator worded as a question, "What if Aave averages [−] 6.10% [+]?", next to the result it drives ("You'd make about +$19."). The violet line stays draggable on the Amount glass. It is never called a target, limit, stop or trigger. It is not shown on review or success. | Vince: "how am i able to select a traget? what is that doing actually?" "Target" next to a rate reads as a take-profit or limit order, and this value never goes on-chain (lessons.md, 2026-10-14). |
| L | **Less text.** Each screen gets one short line plus the decision. The facts a user must see appear as short labelled figures. Everything else goes behind one collapsed **Details** disclosure (the intro's is called "How it works"). | Vince: "It's a bit text heavy. Especially get started and review screens. Can we simplify for the average newb". |
| L1 | Two things are kept: the compliance notice, word for word (`TradeFooter`, "Not available to U.S. persons … liquidated before expiry."), and the acknowledgement checkbox. The checkbox still says you can lose the whole amount and, on no-exit terms, that you can't close it early. | Compliance. |
| L2 | Two phrases with two meanings: **"ends early"** means liquidation or the gain cap; **"close early"** means the user's own exit in Portfolio. | A1 (§9.1): on 1-day terms, using "close early" for both read as a contradiction. |
| L3 | Word budgets at 390 px, with Details closed: intro ≤ 60, rate, side and term ≤ 45 each, amount ≤ 60, review ≤ 70, success ≤ 60. Words are counted as §10.6 defines. | The task. Before: 180, 88, 148, 116, 88 (plus 107 on the old target step), 234 and 146. |

### 10.2 The flow change

- **Steps** (`utils/trade/urlState.ts`): `TRADE_STEPS = ["rate", "direction", "period", "amount", "ticket"]`, and `URL_STEP_NAMES` loses `level`. The rail labels are `["Rate", "Side", "Term", "Amount", "Review"]`.
- **Progress labels:**
  - The desktop rail has 5 columns.
  - The phone rail reads "1 of 5 · Rate" through "5 of 5 · Review", then "Done · 5 of 5". The sr-only text reads "Step 4 of 5: Amount".
  - The QuestionHeader eyebrows ("1 OF 5 · RATE") come from `TRADE_STEPS.length`. ReviewStep's eyebrow `index` and `total` read `TRADE_STEPS.length` too; today they are hard-coded to 6/6.
  - Intro rail (intro mode): Rate "Aave market" · Side "pay or receive fixed" · Term "1 to 90 days" · Amount "size in USDC" · Review "allow, then open".
- **Term → Amount:** PeriodStep's Continue goes to `amount`, and Back from amount goes to `period`. The PreviewSources now run only for steps up to and including `period`.
- **Old URLs and drafts:**
  - `parseStep` maps `level` and `target` (both spellings that were ever written) to `amount`. `clampStep` then lands on the first unanswered step, as it does today.
  - The address bar keeps the old word until the flow's next write, as it already does for a clamped step.
  - The draft key `target` stays, with the same name and validation, and now holds the what-if value. It is restored with its side, as today.
  - A link or draft from before this change lands on Amount, with the saved value on the glass and in the calculator.
- **Analytics:**
  - `Get Started Target Set` becomes **`Get Started What If Set`** `{ via: "drag" | "keys" | "row" | "panel" }`. It fires once per view of the Amount screen, on the user's first change, and never for the default.
  - `Get Started Step Viewed` keeps its props, and `step` is now one of `rate | direction | period | amount | ticket`. Dashboards that charted step 4 (`level`) drop it.
  - No other event changes. There is no typed list of analytics events: the names live in `TradeFlow.tsx`.
- **What to delete:**
  - `steps/LevelStep.tsx`. Its `TargetValue` and `StepButton` move into the new `ui/WhatIf.tsx`. `Sketch`, `downSpike`, the hints, `startingTarget` and `onDefaultTarget` are deleted.
  - In TradeFlow: the `level` branch, `QUESTIONS.level`, the `level` rail column and `setDefaultTarget`.
  - In glassMath: the `target` step (its labels, caption and phone renames, and `GlassStep`/`GlassSize` `"target"` if nothing else uses them), with its tests.
  - In GlassCard, the `step === "target"` paths. In Hourglass, the target line on review and opening, and the faint target line on locked.
  - `.ts-target*` and `.ts-teach*` in `styles/trade-steps.css`.
  - The review's worked example and its `worked` prop.
- **What stays:** `levelMath.ts`. `defaultTarget`, `LEVEL_STEP_WAD`, `floorTo` and `ceilTo` feed the glass default and the 0.05 steps. Exports nothing uses any more (`levelRows`, `nearestLevelIndex`, and `levelBounds` if unused) can go, with their tests.
- **Naming:** internal identifiers (`targetWad`, `commitTarget`, `targetLive`, the draft key) may keep the word "target". Nothing a user sees or hears may use it: text, `aria-*`, `title` and analytics event names.

### 10.3 The what-if calculator (Amount step, new `ui/WhatIf.tsx`)

- **Placement:** in AmountStep, under the two figures (§10.4) and above the fault line. Below 1024 px the glass card follows it. On desktop it sits in the left column, with the glass card beside it.
- **Copy:** the question `What if Aave averages`, then `[−]` `6.10%` `[+]` `?`. The result sits on the same row at 480 px and wider, and under it on narrower screens. The result reads:
  - a gain of 1 unit or more: "You'd make about **+$19**." (whole units, rounded down);
  - a loss of 1 unit or more: "You'd lose about **$16**." (rounded up);
  - a result under 1 unit either way: "You'd about break even.";
  - at or past the gain edge: "You'd make about **+$90**, the most it can make.";
  - at or past the all-lost edge: "You'd lose all **$100.01**.";
  - while the quote loads: the value shows and the result is a skeleton.
- **How the result is worked out:** `payoffAtAverage(quote, wad).pnl`, the same figure the glass rows use, through `pnlForDisplay`, then rounded against the user.
- **Look:** a gain is teal and a loss is ink (the worked example's `data-tone`). The value is violet: Space Mono while it moves and the serif at rest (LevelStep's `TargetValue`, moved).
- **Default (r7, §10.7):** the glass's own display default, `model.targetWad`, which is `levelMath.todayTarget`: today's rate on the 0.05 grid, rounded against the side (Up down, Down up), nothing while today's rate loads. The first answer is the nothing-changes case ("What if Aave averages 5.10%? You'd lose about $17."). The default is not written to the flow or the draft until the user moves it. A user's value (or one restored from an old link or draft) is kept inside `sliderRange(domain)`.
  - Why not break-even + 0.5 (the r6 rule): it always opened on a gain, so the only outcome a newcomer read in words was an upside one. Where the grip meets the amber line the line already splits (GlassCard's `splitLines`).
  - The "Most you can lose" figure sits right above it.
  - One quiet line under the stepper and the answer: "Just a calculator. It doesn't change your trade." (the group's `aria-describedby`).
- **Link to the glass:**
  - One `LiveValue` (TradeFlow's `targetLive`) feeds both. Dragging the violet line updates the calculator's value and result as it moves, and −/+ moves the line.
  - Every change commits through `commitTarget(wad, via)`:
    - a tap on − or + commits at once (`panel`);
    - a held press repeats every 70 ms after 420 ms and commits on release;
    - a drag commits on release (`drag`);
    - the slider's keys commit as they do today (`keys`);
    - tapping a glass row commits that row's value (`row`).
  - The step is 0.05. The range is the glass slider's own, `sliderRange(model.domain)`, so the line never leaves the glass.
  - The glass row caption `Your target` becomes **`What if`**; it is still the selected violet row.
  - The glass slider gets `aria-label="What if Aave averages"` and `aria-valuetext="6.10%, you'd make about +$19"`.
  - The desktop Amount caption (the glass foot, in place of the worked example) reads: "Move the {avg:violet line} to ask what if."
- **Accessibility:**
  - The calculator is a `role="group"` labelled by the question.
  - The buttons are labelled "Lower the what-if average by 0.05 points" and "Raise the what-if average by 0.05 points", and are 44×44 px.
  - The result is `aria-live="polite"`, updated on commit only.
  - The amount field keeps `data-step-focus`.
  - Enter on − or + presses that button: the flow's Enter shortcut skips buttons.
- **Phones (360–390 px):** one bordered row in the amount field's card style, on two lines: the question, then `[−] 6.10% [+] ?` with the result. Below 380 px the result wraps under the stepper. No horizontal scroll at 360. The CSS goes in `styles/trade-glass.css` (`.ts-whatif*`), never in `trade-steps.css`, which is WP-D's.
- **Never on review or success:**
  - Their glass shows no what-if label or line: review and opening drop the `target` label and line, and locked drops `lockedTarget` and the faint line.
  - GlassCard's locked key drops "Violet is your target", and the phone legend drops "┄ YOUR TARGET".
  - The review shows no worked example.

### 10.4 Copy, screen by screen (old → new)

**Shared by every screen**
- **Details:** a new `ui/Details.tsx` (WP-C lands it first; exact code in §10.5). It is a native `<details>` with the `.tr-fine` look, the summary "Details" and the chevron, closed by default, at the end of each step's body (before the CTA bar). Its contents never count toward a budget.
- **One copy for every width:** the steps' `ts-desk-only` / `ts-phone-only` copy variants go, unless noted.
- **Glass (WP-A):** phones show no sentence in or under the glass card, so `PHONE_CAPTION` ("↑ Aave's average over the term (lower glass)") and the rate step's note go. The desktop captions get shorter (below).
- **Unchanged:** the CTA labels ("Continue with USDC", "Continue with Up", "Continue with 30 days", "Continue to review", and `ticketAction`'s on review). The flow footer's exit also stays: "Done this before? Browse all markets →".
- **Exempt from the budgets:** edge states (a fault, a closed term, paused pricing, `!canProfit`, not connected). Each may add at most one line.

**Intro** (`GetStartedIntro.tsx`, `app/get-started/layout.tsx`)

| Old | New |
|---|---|
| Eyebrow, H1, chip, "Aave's USDC borrow rate 5.10%" | unchanged |
| "Six short steps. You'll see your break-even and the most you can lose before you sign anything." | "Five short steps. See the most you can lose before you sign." |
| What you'll learn (5 items) | in **Details** with the summary "How it works", at every width (the list as today, in its desktop wording) |
| What you need: 3 items, each with a sub-line | Titles only, with the ticks as today, at most three (r7): "A wallet on Ethereum" · "USDC/USDT and a little ETH" (ticked when both balances are above 0) · on prod only (`needsCode`) "An access code". |
| The item sub-lines; "When you connect, you'll accept the Terms and sign a free message. It costs no network fee."; "Read Swaps 101 first" | In Details, after the list: "You connect only at the last step. We start you at $100; you can change it. The first time takes two transactions: a one-time Allow, then Open." Then the note, word for word, then the link. |
| The phone glass card, with the learn list inside it | **No glass card below 1024 px** (its numbered markers only made sense with the list beside them). The desktop glass card beside the text keeps its callouts and caption. |
| Order on the page | eyebrow · H1 · live line · lead · What you need · Start · "Connect now (optional)" · Details · footer |
| Metadata: "…in six short steps…" | "…in five short steps…" |

Budget (390 px, §10.6 count): 4 + 5 + 8 + 12 + 3 + 12 + 1 + 3 + 3 + 6 (footer exit) = **57 ≤ 60** (before: 180).

**Rate · 1 of 5** (`steps/RateStep.tsx`, `ui/RateCard.tsx`; the glass is WP-A's)

| Old | New |
|---|---|
| Sub: "You trade one of Aave's live borrow rates: what borrowers pay right now. They move with demand, block by block." | "You trade one of Aave's live borrow rates." |
| Card `AAVE V3 · BORROW RATE` | `BORROW RATE` (the aria-label is unchanged) |
| Key: "Amber always means Aave's rate" | "Amber is Aave's rate" |
| Quiet line: "You aren't buying a token. You're taking a view on this rate. How it works" | only the link, "How it works" (its sheet is unchanged) |
| Phone glass: the caption, and "The amber line is Aave's rate now, not its average over the term." | removed |
| Desktop glass caption: "Each step marks the glass. This line is where Aave's rate is right now, not where it will average." | "This line is Aave's rate {float:right now}." |

Budget: 5 + 8 + 10 (cards) + 4 + 3 + 3 + 6 = **39 ≤ 45** (43 with no rate history; before: 88).

**Side · 2 of 5** (`steps/DirectionStep.tsx`)

| Old | New |
|---|---|
| Sub (desktop: "The 30-day fixed rate is about … Up pays it …"; phone: "Up pays a fixed rate and receives Aave's; …"), then "Only the difference is ever paid." | "You swap a fixed rate for Aave's rate." |
| Row line: "You come out ahead if Aave's rate averages above **5.57%**. If it stays at today's **5.09%**, you lose about 17% of your amount.", then the risk clause | "Ahead if Aave averages above **5.57%**." (Down: "…below **4.86%**.") The paused, can-only-lose and unavailable lines are unchanged. |
| Row titles: "Pay about 5.57% fixed." / "Receive about 4.86% fixed." | unchanged |
| The fee note and the LP line | moved to Details |
| — | **Details:** "Up pays the fixed rate and receives Aave's rate; Down receives the fixed rate and pays Aave's. Only the difference is ever paid." Then each side's today clause ("Up: If it stays at today's 5.09%, you lose about 17% of your amount."), the fee note as today, `sideRiskLine(0)` and `sideRiskLine(1)`, and "The other side is the Kairos pool: liquidity providers, not a trader." |
| Desktop glass caption: "The fixed line splits the lower glass: Up comes out ahead above it, Down below it, and the hatched gap is fees." | "{fixed:Up} is ahead above the {fixed:fixed line}, {cyan:Down} below it." |

Budget: 4 + 8 + 18 + 1 + 3 + 6 = **40 ≤ 45** (before: 148).

**Term · 3 of 5** (`steps/PeriodStep.tsx`)

| Old | New |
|---|---|
| Sub: "Each term has its own fixed rate. It settles on Aave's average across the whole term, not where the rate ends.", plus the desktop risk line | "It settles on Aave's average over the term." |
| The table, the `NO EARLY EXIT` tag, the end day and time | unchanged |
| Quiet line: the risk, "When it ends, you claim it in Portfolio.", the early-exit line | **Details:** "Each term has its own fixed rate." Then the risk ("A sharp fall in Aave's rate can still close it early and lose your whole amount.", in A2's wording), "When it ends, you claim it in Portfolio.", and the chosen term's early-exit line as today (the fee line, the cuts-loss line or `NO_EARLY_EXIT_LINE`). |
| Phone glass caption | removed |
| Desktop glass caption: "The top of the glass holds the term. It starts to run at the block you open in, and not before." | "The {fixed:term} starts at the block you open in." and no amber key under it (r7: the 1440 count was 66 against 60). |

Budget (four terms): 5 + 8 + 4 + 16 + 1 + 3 + 6 = **43 ≤ 45** (before: 116).

**Amount · 4 of 5** (`steps/AmountStep.tsx`, `ui/WhatIf.tsx`, the glass)

| Old | New |
|---|---|
| Sub: "Your order takes $100.01, the closest amount … It backs a 42,984 USDC position ⓘ. It closes early, losing all of it, if losses use up the collateral first: …" | "You can lose all of it, even before the end." |
| — | Two figures under the chips, each a mono caps label over its value: `MOST YOU CAN LOSE` **$100.51** (r7: the review's one ceiling, `maxTotalInArg` rounded up, the same as the glass's ALL LOST row, the what-if's "You'd lose all" and the acknowledgement) and `MOST YOU CAN MAKE` **+$90.88** (`bestCaseGain`, rounded down; `BEST CASE` when `!canProfit`). Skeletons until it is quoted. |
| — | The what-if row (§10.3). |
| Quiet line: "The glass shows what $100 can do: …" | removed |
| The glass's worked example ("YOUR TARGET, WORKED OUT", in the phone header and the desktop foot) | Moved to **Details**, titled "How it's worked out", with the key "6.10% what if · 5.56% break-even (the fixed rate)". |
| Glass row `YOUR TARGET`; the phone caption | `WHAT IF`; the caption is removed |
| — | **Details:** "Your order takes **$100.01**[, the closest amount the pool can price]: `OrderSplit` (`counted="all"`)." Then "It backs a **42,984 USDC** position. Rates are paid on that size; only the difference is settled, added to or taken from your $100.01 [your $83.76 collateral].", then `earlyCloseLine(side, tight)`, then the worked example with its stays line. |
| The field, the chips, the faults and the CTA ("Continue to review") | unchanged |

Budget: 3 + 10 + 2 + 8 + 7 + 1 + 3 + 6 = **40 ≤ 60** (before: 88, plus 107 on the old target step).

**Review · 5 of 5** (`steps/ReviewStep.tsx`, `TicketFinePrint.tsx`, `ui/WalletTrack.tsx`, `TradeFooter.tsx`)

The order on the page: the eyebrow and H1 ("Check it, then open it.", unchanged), the summary, the glass slot (phones), the wallet track, the acknowledgement, Details, then the bar.

The **summary** is a `dl.tr-sum`. Labels are DM Sans 14px in ink-3; values are Space Mono 15px with tabular figures, teal for `make`; a hairline separates the rows; there is no card. Each row has a `data-row`:

| `data-row` | Label | Value |
|---|---|---|
| `side` | "Up · you pay fixed" (Down: "Down · you receive fixed") | **5.56%** |
| `amount` | "Amount in" | **$100.01 (up to $100.51)** ("up to" only when `upTo` applies) |
| `lose` | "Most you can lose" | **$100.51** (the ceiling, as on the glass and in the acknowledgement) |
| `make` | "Most you can make" ("Best case" when `!canProfit`) | **+$90.88** |
| `ends` | "Ends" | **Fri 13 Nov** (under 7 days: **Thu 15 Oct ≈20:33 UTC**) |
| `endsEarly` | "Ends early" | **All lost, or gains capped** (the Amount glass's row words; "All lost" when the cap is out of reach; r7: never "limit") |
| `closeEarly` | "Close early" | **Yes, for a fee** (**Yes** when the fee is 0; **Only to cut a loss** when gain-capped; **No** with no early exit) |

| Old | New |
|---|---|
| The lead (what it takes, the "up to" figure, how it closes early, the most you can make, the end day, the claim) | the summary above |
| The worked example at the target; the split; the LP line; the early-close fee line | Removed from the body. The split, the LP line and the fee line move to Details; the worked example is gone. |
| Not connected: "Next: choose your wallet, accept the Terms and sign a free message. Then you come back here to open." | "You'll accept the Terms and sign a free message." |
| Track heading "Two steps in your wallet" | kept, as `sr-only` |
| Step 1: "Lets Kairos take USDC only when you open a position. It has no cap, so you do it once; remove it any time (e.g. at revoke.cash)." | the title alone (Done: "Done."); r7 moved "Allow lets Kairos take USDC only when you open." to the start of Details' wallet note |
| Step 2: "One transaction. It takes $100.01 and starts your 30-day term at that block. Your wallet adds a small ETH network fee." | no line (the busy and confirmed lines are unchanged) |
| Acknowledgement: "I can lose up to $100.51, even before it ends.", the small line "That is the $100.01 plus up to $0.50 more…", and the suffixes | "I can lose up to $100.51, even before it ends.", plus `NO_EARLY_EXIT_ACK` on no-exit terms. The `!canProfit` prefix stays. The small line and the gain-capped suffix go: Details and the `closeEarly` row cover them. |
| "Before you open: what to know ▾" | **Details ▾**. It opens with "Your order takes **$100.01** (up to **$100.51** if the rates move before your transaction lands).", then the six caveats as today, then "The other side is the Kairos pool: liquidity providers, not a trader." and "Allow has no cap, so you do it once; remove it any time (e.g. at revoke.cash). Opening adds a small ETH network fee." The rows follow as today (Collateral; Liquidation bounty, "Returned unless the position is liquidated."; Protocol fee, "Not returned."; …). |
| CTA caption: "Wallet step 1 of 2" | removed (the CTA labels are `ticketAction`'s, word for word, unchanged) |
| Footer: the risk line "Gains are capped. A sharp fall … can close it early.", then "Browse all markets →" | no risk line; "Browse all markets →" |
| Glass: the `6.10% TARGET` label and the violet line | removed |

Budget: 30 days, 5 + 32 (rows) + 13 (track) + 9 (acknowledgement) + 1 + 2 (CTA) + 3 = **65 ≤ 70**; 1 day, 5 + 30 + 13 + 15 + 1 + 2 + 3 = **69** (before: 234).

**Success** (`steps/SuccessStep.tsx`, `ui/NextTimeline.tsx`)

| Old | New |
|---|---|
| Eyebrow, H1, Copy ID, View transaction | unchanged |
| Lead: "You pay 5.56% fixed and receive Aave's USDC rate on 42,984 USDC until Fri 13 Nov. Only the difference is settled, against your $100.01." | "You pay **5.56%** fixed and receive Aave's rate." (Down: "You receive **5.56%** fixed and pay Aave's rate.") |
| "Opened" step: "Your order took $100.01 at block …", then the split | the title only (the glass stamp shows the block) |
| "Follow the average" step: the risk, the break-even, the early-exit fee line | "Ahead while it averages above **5.56%**. A sharp fall can end it early." Down says "below" and "A short spike…"; tight markets say "Even a modest fall…" / "Even a brief spike…". With `!canProfit`, only the risk sentence. |
| "Claim" step: "When it ends on …, claim it in Portfolio (a keeper …): what's left …", then Add a reminder | title "Claim in Portfolio"; the body is the "Add a reminder" link |
| — | **Details:** the old Opened line with the split; "It runs on 42,984 USDC until Fri 13 Nov. Only the difference is settled, against your $100.01 [collateral]."; the old risk line; break-even against the fixed rate, where fees part them; the early-exit line (fee, gain-capped or `NO_EARLY_EXIT_LINE`); the old claim line with the keeper. |
| The unreadable-log note; the actions | unchanged |
| Footer: "Want more control? Browse all markets →" | "Browse all markets →" |
| Glass: the violet "YOUR TARGET" line and label, the key "Violet is your target", and the phone legend "┄ YOUR TARGET 6.10%" | removed |

Budget: 3 + 6 + 7 + 4 + 18 + 8 + 1 + 7 + 3 = **57 ≤ 60**; 1 day (a tight market, with the UTC time) **60** (before: 146).

**Where each required disclosure lives now**

| Fact | Visible | In Details |
|---|---|---|
| Most you can lose | Amount figure; review `lose` row, acknowledgement and the glass's floor or neck label | — |
| Most you can make | Amount figure; review `make` row and the glass | the caveat "Gains stop at about …" |
| Fixed rate | side rows, term table, review `side` row, success lead | the fine-print row |
| End date and time | term table; review `ends` row; success timeline | the fine-print "Ends" row |
| Can't close early (no-exit terms) | the term row's tag; review `closeEarly` "No" and the acknowledgement | term, review and success (`NO_EARLY_EXIT_LINE`) |
| Can end early at a loss (liquidation) | Amount sub; review `endsEarly` row; acknowledgement; success "Follow the average" step; the compliance notice on every screen | side, term, Amount and review (how it happens, per side) |
| The fee split: collateral, a bounty returned unless liquidated, a protocol fee never returned | — | Amount, review rows, success |
| Early-exit fee | review `closeEarly` ("for a fee") | term, review and success (`earlyExitFeeLine`) |
| Counterparty | the desktop review glass foot | side and review |
| The Terms and the free signature | review, when not connected | intro |

§4.1 asks that any screen saying "it settles on the average" also say that it can close early. On the term step, the compliance notice and the term's Details now do that.

### 10.5 Work packages

Four engineers work in parallel on disjoint files. **WP-C lands `ui/Details.tsx` first** (about half an hour), and the others code against it:

```tsx
"use client";

import type { ReactNode } from "react";

/** The flow's one disclosure (§10.4): closed by default; the look is trade-review.css's `.tr-fine`. */
export const Details = ({
  summary = "Details",
  className = "",
  children,
}: {
  summary?: string;
  className?: string;
  children: ReactNode;
}) => (
  <details className={`tr-fine ${className}`}>
    <summary className="tr-fine__summary">
      {summary}
      <svg viewBox="0 0 12 12" width="12" height="12" fill="none" aria-hidden="true" className="tr-fine__chevron">
        <path d="M3 4.5 6 7.5 9 4.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      </svg>
    </summary>
    <div className="tr-fine__body">{children}</div>
  </details>
);
```

Lists inside it use `ul.tr-fine__list`.

| WP | Scope | Files (only these) |
|---|---|---|
| **WP-A Flow + what-if** | §10.2, §10.3, the glass parts of §10.4, the Amount screen | `TradeFlow.tsx`, `TradeOrder.tsx`, `steps/AmountStep.tsx`, `steps/LevelStep.tsx` (delete), **new** `ui/WhatIf.tsx`, `levelMath.ts`, `levelMath.test.ts`, `glass/*` (every file, tests included), `ui/StepRail.tsx` (comments only), `types.ts`, `utils/trade/urlState.ts`, `urlState.test.ts`, `styles/trade-glass.css` |
| **WP-B Intro** | §10.4 Intro | `GetStartedIntro.tsx`, `styles/trade-intro.css`, `app/get-started/layout.tsx` (the metadata) |
| **WP-C Review + success** | §10.4 Review and Success; Details | **new** `ui/Details.tsx`, `steps/ReviewStep.tsx`, `steps/TicketFinePrint.tsx`, `steps/SuccessStep.tsx`, `ui/WalletTrack.tsx`, `ui/NextTimeline.tsx`, `TradeFooter.tsx`, `labels.ts`, `labels.test.ts`, `styles/trade-review.css` |
| **WP-D Steps 1-3** | §10.4 Rate, Side and Term | `steps/RateStep.tsx`, `steps/DirectionStep.tsx`, `steps/PeriodStep.tsx`, `ui/RateCard.tsx`, `ui/TermTable.tsx`, `ui/TermRow.tsx` (if needed), `styles/trade-steps.css` (Details spacing; delete `.ts-target*` and `.ts-teach*`, keeping `.ts-amount` in the selectors they share) |

**Rules**
- `labels.ts` and `labels.test.ts` belong to **WP-C**. Nobody else edits them; no change is planned, so ask WP-C if one is needed.
- DirectionStep's exported helpers (`earlyCloseRisk`, `earlyCloseLine`, `sideRiskLine`) and RateStep's `ENTER_HINT` keep their signatures and strings.
- GlassCard's props stay backward compatible, because GetStartedIntro builds a card too.
- `trade.css` is not touched.

**Cross-package seams** (all optional or additive):

| Seam | Owner | Change |
|---|---|---|
| `ReviewStepProps.worked` | WP-C | becomes optional and unused; WP-A stops passing it; the integration step deletes it |
| `TradeFooterProps.side` and `tight` | WP-C | the risk line is no longer rendered; WP-A stops passing them; the integration step deletes them |
| `TRADE_STEPS` | WP-A | ReviewStep (WP-C) reads its `.length` for the eyebrow |
| `ui/Details` | WP-C | used by WP-A (Amount), WP-B (intro, `summary="How it works"`) and WP-D (side, term) |
| PeriodStep's `onContinue` | WP-A | TradeFlow passes `goTo("amount")`; the prop itself does not change |

### 10.6 Verification

**How words are counted.** The setup: 390×844 @2x, dark, a $100 30-day order, Details closed.
1. Take `main.innerText`.
2. Hide these first:
   - the compliance notice;
   - `.sr-only` text;
   - the step rail (`nav[aria-label=Steps]`);
   - the glass card's diagram and header (`[data-glass-card] .tg-stage` and `.tg-card__top`): its ticks, line labels, rows, meta and chip.
3. Split on whitespace and keep the tokens that contain a letter.

Figures ("5.57%", "$100", "1") and symbols are not words. The glass card's captions, notes and worked example still count.

`…/scratchpad/simplify/shoot.mjs` reports this count as `budgetWords`, next to the literal `words` (all of `main.innerText`, with only the notice hidden). The budgets don't use the literal count because 53 of the rate step's 130 tokens are the rail and the glass card, so a 45-word budget on that count could only be met by deleting the rate cards' figures.

| 390 px | intro | rate | side | term | target | amount | review | success |
|---|---|---|---|---|---|---|---|---|
| Before, `budgetWords` | 180 | 88 | 148 | 116 | 107 | 88 | 234 | 146 |
| Before, literal `words` | 209 | 130 | 189 | 173 | 148 | 189 | 326 | 216 |
| Budget | 60 | 45 | 45 | 45 | — | 60 | 70 | 60 |
| Planned (§10.4) | 57 | 39 | 40 | 43 | — | 40 | 65 | 57 |

At 1440, each screen's `budgetWords` must be at most its 390 budget plus 15 (for the desktop captions).

**Commands** (from the repo root, after each merge):
- `pnpm next:check-types`, against a baseline recorded on this branch before any WP starts (§9.8 recorded 17 errors; a bare `npx tsc --noEmit` ran out of memory in the container on 2026-10-14, so use the package script);
- `pnpm next:lint`;
- prettier `--check` on every changed file;
- `pnpm next:test` (urlState, glassMath, levelMath and labels);
- `pnpm next:build`;
- `node $H/banned-copy.mjs`, with zero hits. It gets two new rules: `\btarget\b` anywhere in /get-started's rendered copy and its `aria-*` and `title` values; and `limit|stop|trigger` inside `.ts-whatif`, the glass slider's labels and the `WHAT IF` row.

**Unit tests (WP-A):**
- `urlState`:
  - `parseTradeSearch("?step=level")` and `parseTradeSearch("?step=target")` both give `amount`;
  - `TRADE_STEPS` has 5 entries;
  - `patchTradeSearch` never writes `level` or `target`;
  - `clampStep("amount", {rate, side, term})` gives `amount`;
  - a draft with `target` parses and restores with its side.
- `glassMath`:
  - the what-if result text: a gain rounded down, a loss rounded up, break even, capped, all lost;
  - no `target` or `lockedTarget` labels on review, opening or locked;
  - the row caption is `What if`.

**Harness ($H, the integrator):**
- **`e2e.mjs`:**
  - `tradeToReview` goes rate → side → term → amount, with no "Continue with 6.10%".
  - The `ctaFold` names drop `s4-target`.
  - Review reads `.tr-sum [data-row]` instead of `.tr-lead`: `amount`, `lose` (= `maxTotalIn` rounded up), `make` and `ends`. Success keeps `.tr-lead`.
  - New checks:
    - the rail reads "4 of 5 · Amount";
    - on Amount, + then − move the glass slider's `aria-valuenow` by ±0.05 and change the result;
    - a glass drag updates the calculator;
    - `Get Started What If Set` is logged once (with analytics granted);
    - `/get-started?step=level` and `?step=target`, with a draft, land on Amount showing the draft's `target`;
    - review and success contain no "target" in their text or `aria-*`, and no `.tr-worked`;
    - the acknowledgement still starts "I can lose up to";
    - Details is closed on arrival.
  - Scenarios:
    - **up**, 30 days;
    - **down**, 30 days, with `MOCK_PROTOCOL_FEE_WAD=5000000000000000 MOCK_PREMIUM_BPS=20`;
    - **up, 1 day** (`--term 1`): `closeEarly` reads "No", the acknowledgement has `NO_EARLY_EXIT_ACK`, and `ends` has the UTC time.
- **`shots.mjs` and `layout.mjs`:**
  - drop the `target` and `target-drag` screens and `KEYS.target`;
  - add a "what-if row" key to `KEYS.amount` and a "summary" key to the review's keys;
  - the what-if row fits inside the viewport width at 360, 375 and 390, and its buttons are at least 44 px.
- **After shots:**
  - Run `node …/simplify/shoot.mjs --width 390|1440 --out …/simplify/after`, plus `--side down` and `--term 1` passes into `after-down/` and `after-1d/`.
  - The old `target` screen is shot as the legacy landing, and it must be Amount.
  - Every `budgetWords` is within its budget, with a before/after contact sheet per screen.

### 10.7 Review ledger r7 (2026-10-14)

| Finding | Resolution |
|---|---|
| **Blocking.** Amount's "Most you can lose" ($100.01) was lower than Review's ($100.51) one tap later | AmountStep gets `loseText` = `money(ceiling ?? totalIn, "ceil")`; TradeOrder reports `maxTotalIn` on the amount step too, so the glass's ALL LOST row and the what-if's "You'd lose all" use the same ceiling (`glassMath.lossShown`, shared with the review's wall label). Review's aside reads "(up to $100.51)". e2e: Amount figure = ceil(maxTotalIn), and the ALL LOST row = −that figure. |
| "Loss or gain limit" next to the what-if | `endsEarlyFigure`: "All lost, or gains capped" / "All lost" (the glass rows' own words; the reviewer's "At max loss…" trips §7's `max loss`). `NO_EARLY_EXIT_LINE`: "…unless it's all lost or hits its max gain first." Intro item 4 "What you could make or lose" (and the desktop callout). `banned-copy.mjs` flags `\blimits?\b` anywhere, exempting the pool's caps ("Hourly limit used up", its fault line, "Checking this term's limits…", "Checking limits…"). |
| Nothing said the what-if is not part of the order | "Just a calculator. It doesn't change your trade." under the stepper, `aria-describedby` on the group. |
| Review over 70 words when not connected / unticked | The track's "Lets Kairos take USDC only when you open." moved to Details' wallet note. |
| Intro on prod: 4 needs, 63 words | Funds merged ("USDC/USDT and a little ETH"); the code item is "An access code". Prod: 3 items. |
| The calculator always opened on a gain | Default is today's rate on the grid (§10.3). `defaultTarget` and its tests are replaced by `todayTarget`. |
| Amount/Success Details said "(returned)" on phones | OrderSplit has one wording at every width; `counted` is a boolean. |
| "The top holds the term" with no glass on phones | Learn item 5's body is the term list ("1, 30, 60 or 90 days."). |
| At 7.55% the calculator said "lose about $99" under "≥ 7.55% ALL LOST" | `glassMath.wallAtAverage`: at or past the printed (rounded against the buyer) all-lost edge the what-if and its row read all lost; at or past the printed gain edge, capped. |
| 1440 over budget (term 66/60, success 83/75) | Term: one-sentence caption, no amber key. Success: no stamp sentence (`captionFor("locked")` is null; the foot keeps its key). |
| Focus dropped to the page at the end of the range, then Enter left Amount | −/+ use `aria-disabled` (styled), never `disabled`; e2e presses Enter to the end and once more. |
| −/+ announced the answer without the average | The sr-only text is `whatIfValueText` ("6.15%, you'd make about +$20"). |
| A scroll starting on −/+ changed the value and fired analytics | `pointercancel` (and a touch that slides off) puts the live value back and commits nothing. |
| A restored value outside the slider's range | `buildGlassModel` clamps the what-if to `sliderRange(domain)`; tests for 20% and 0.5%. |
| Intro kept a TEMP copy of `Details`; `DirectionStep.termLabel` left over | Both removed. |

