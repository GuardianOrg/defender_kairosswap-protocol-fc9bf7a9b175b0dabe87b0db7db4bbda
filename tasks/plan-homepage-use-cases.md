# Plan: use-case-led homepage + Swaps 101 (`/learn`)

Status: **approved 2026-10-02, in implementation (v1).**

**Founder decisions (2026-10-02), these override anything below:**
1. `/borrow` is live in production. The fixed-rate tile and section link to `/borrow`, labelled **"Get a fixed-rate loan"**. The homepage does not link to `/fix-rate`.
2. Hero **Option A** (three tiles).
3. Tile 1's CTA is "Get a fixed-rate loan".
4. Fix the destination pages first. `/fix-rate` must not offer the 1-day term (hide it). Fixed Rates stays **off** the menu (`/borrow` is the new version), so no nav change for it.
5. Once everything else is done, draft an analytics proposal (it replaces the Phase 0 analytics build item).
Produced by a 15-agent research pass: 4 agents read the codebase, 4 researched competitors and landing-page patterns, 3 wrote independent proposals (outcome-first, live data, trust), 3 critiqued them (accuracy, conversion, feasibility) and 1 synthesised the result. Raw reports: session scratchpad `research/`.

**Spot-checked by hand (2026-10-02):**
- The stress test ignores the payout cap: `utils/fixRateScenarios.ts`, case study at `FixRateStressTest.tsx:128-139`.
- `/fix-rate` defaults to the shortest term (1d). Options are sorted ascending at `utils/fixRate.ts:277` and `page.tsx:138` picks `options[0]`.
- `/fix-rate` copy says "Aave, Morpho, or wherever it lives".
- The mainnet allowlist is Aave V3 USDC/USDT at 1/30/60/90d. Base is empty.
- The band math is at `utils/aave/math.ts:160-175`.
- Aurora `success` == `primary` (#00C9A7, light).
- The unlayered `.kairos-hero *` reset is at `globals.aurora.css:156`.
- The OrderWidget button reads "Buy Swap".
- The blog says `/borrow` is live. The flag comment says keep it off.

**Not verified:**
- Competitor hero copy came from search snippets; agents could not load the live pages. Check it in a browser before quoting.
- Prediction-market legal claims need counsel.

---

# KairosSwap homepage rework: final recommendation

## 1. TL;DR

- **Your direction is right.** Lead with what people get, move the swap explainer to a Swaps 101 page at `/learn`, and give each use case its own section and button. The competitors who led with the swap mechanism have shut down or changed course: Voltz closed, IPOR moved to vaults and Notional moved to "leveraged yield". The current leaders put an outcome and a number first (Aave, Sky, Morpho).
- **Put the three use cases in the hero itself, not just in sections below it.** The hero becomes a short headline plus three side-by-side tiles: Fixed rates → `/fix-rate` (or `/borrow`), Carry → `/carry`, Predict → `/predict`. Below the tiles go a "Browse all markets" link and one trust line. Nothing rotates. Version 1 uses fixed copy only; live numbers come in version 2 from a single cached server snapshot.
- **Name each section after where its button goes, and claim only what is live.** Everything live today is the Aave V3 USDC and USDT borrow rate on Ethereum, at 1, 30, 60 and 90 days. `/fix-rate` sells a rate lock that sits next to a loan, so it can't be called a "loan". A locked rate only holds inside a protected range: at 30 days that is roughly 0.5× to 1.5× the fixed rate. The page must not use "guaranteed", "bet", "the market's call", "5,000x" or "Morpho".
- **The new angle Kairos can own: "Keep your Aave loan. Fix its rate."** Coinbase with Morpho Midnight, Kamino, Term and Jupiter all make you open a new loan on their platform. DELV was the only product that fixed an existing loan in place, and it shut down in June 2025.
- **Before the homepage sends traffic to the use-case pages, fix them.**
  - `/fix-rate` opens on a 1-day term.
  - `/fix-rate` never shows the protected range.
  - Its stress test overstates protection: it says about $4.1k where the real figure is about $9.5k.
  - It claims Morpho support.
  - The `/predict` trade window switches back to "Buy Swap / Fixed / Floating" wording.
  - Fixed Rates is missing from the desktop header.

  Also add analytics now, so there is a baseline to compare the new page against.

---

## 2. Modifications to your proposal

| # | Change | Reason | Evidence |
|---|---|---|---|
| 1 | **Put the three use cases in the hero as tiles, then expand on each in its own section.** | If the hero stays generic and the use cases only appear below it, most visitors never see two of them. | NN/g eye tracking: 57% of viewing time is above the fold, 74% within two screens. Aave (App / Pro / Horizon cards) and Morpho (Earn / Borrow / Curate) both show product doors in the hero. |
| 2 | **Call the first use case "Fixed rates", and use the word "loan" only when the button opens `/borrow`.** | `/fix-rate` sells a swap next to an Aave loan that stays variable (`utils/fixRate.ts:1-16`). `/borrow` returns a 404 page unless `NEXT_PUBLIC_FIXED_RATE_LOANS_ENABLED` is on (`app/borrow/layout.tsx:12`). | The only prior product that fixed an existing loan, DELV Fixed Borrow, shut down in June 2025. Every live competitor requires a new loan (Coinbase × Morpho Midnight from Sept 22, 2026; Kamino; Term; Jupiter). "Keep your Aave loan" is the open position. |
| 3 | **Lead carry and predict with plain outcomes. Keep "Carry" and "Predict" as the nav labels and small section labels.** | Almost no consumer product puts "carry" in a headline. The usual words, "loop" and "multiply", now carry baggage. "Prediction market" is a legal hot spot. | Contango "Loop anything"; Morpho "1-click looping"; Gearbox's own post "The End of Looping on Gearbox". Blow-ups at Stream/Elixir (Nov 2025), Resolv (Mar 2026) and Summer.fi (Jul 2026). On prediction markets, the 6th and 9th Circuits have let states regulate them, and Minnesota made *advertising* one a felony (enjoined only for CFTC-registered exchanges). |
| 4 | **Turn the current homepage into Swaps 101 at `/learn`, but rewrite it before moving it.** | It contains claims that would fail due diligence: "Up to 5,000x", "Think Hyperliquid, but for interest rates", "Any rate, any duration", "Morpho V2", "regardless of market conditions". Moving them doesn't fix them. | Gains are capped at roughly the collateral posted (`OrderWidget.tsx:845-855`). Voltz traders ran 200–300x leverage and the protocol had two insolvencies; Pendle Boros launched at 1.2x. Only Aave V3 USDC/USDT are allowlisted (`market_whitelist.ts:14-58`). |
| 5 | **Make "shop all markets" a live "Today's rates" board (rate × term), not a lone button, and add a link for liquidity providers.** | The whole mainnet catalogue is 2 rates × 4 terms, so it fits on one board. Every swap needs a pool on the other side. | Coinbase's "Explore crypto" table and Better.com's "Mortgage rates today" pages both preview the catalogue. Voltz had only speculator flow, and its LPs earned about $403k on roughly $10B of notional. |
| 6 | **Add a short "Know the worst case before you sign" section.** | Being open about risk is honest and also sets Kairos apart. The protected range is narrow, so visitors should learn about it here rather than discover it later. | No competitor homepage states the worst case. Pendle ("no liquidation risk") and Nolus ("no margin calls") already show that framing risk well can sell. |
| 7 | **Order the sections fixed rates → carry → predict.** | Fixed rates have the biggest audience and the easiest benefit to grasp. Carry is "fixed cost + deploy", so it follows naturally. Predict is for traders. | Fixed-rate borrowing went mainstream on Sept 22, 2026 when Coinbase launched it. `/fix-rate` already links to carry with "Borrowing to earn?" (`app/fix-rate/page.tsx:680-687`). |
| 8 | **Fix the use-case pages first.** | The homepage will send more people into problems that already exist. | The stress test ignores the payout cap (`utils/fixRateScenarios.ts:17-33`, `components/FixRateStressTest.tsx:128-139`). `/fix-rate` opens on the 1-day term (`page.tsx:134-139`). It says "Aave, Morpho, or wherever it lives" (`:652`). The predict trade window says "Buy Swap" (`OrderWidget.tsx:2048`). |
| 9 | **Add analytics, and handle flags and the pre-launch gate with one helper.** | There is currently no click tracking at all (`AnalyticsProvider` is an empty pass-through and commented out). Before launch, every app route redirects to `/` (`middleware.ts:20-23`). | Without a baseline, nobody can say which use case attracts people. The 2026-10-01 blog post says "/borrow is live", but `featureFlag.ts:3` says to keep the flag off. That has to be confirmed in Amplify. |

---

## 3. Competitive landscape

*Competitor copy was gathered from search-index titles and snippets; the live pages could not be loaded from this sandbox. Check it in a browser before quoting it externally.*

| Competitor | What they lead with | Lesson for Kairos |
|---|---|---|
| **Morpho Midnight + Coinbase** (Sept 2026) | "Lend and borrow on your terms"; Coinbase: "Borrow against your bitcoin at a fixed rate" | "Fixed-rate loan" is now a consumer term. Both need a **new** loan on their platform. |
| **Kamino Fixed Rates / Fixed Rate Multiply** (Solana, Sept 2026) | "The rate you see is the rate you pay"; a locked 5.3% borrow rate used to loop | The closest match to Kairos carry. Kairos **cannot** reuse that line because of the protected range. |
| **Nolus** (Solana, Aug 2026) | "The rate you open is the rate you keep" | Selling the fixed cost works. Kairos has to stay honest about where it stops. |
| **Term Finance / TermMax** | "Fixed-rate borrowing & lending" through weekly auctions; "one-click" | Kairos can say "get a quote in seconds", since there is no auction to wait for. |
| **Pendle / Spectra** | "Liberating Yield"; "Fixed yield"; PT jargon | Showing the number first is right. Bond-math language is not. |
| **Pendle Boros** | "Funding Futures"; launched at 1.2x leverage | The biggest rates venue leads with the mechanism and low leverage, and is now planning "one-click" retail products. Kairos can get there first in plain words. |
| **DELV Fixed Borrow** (shut down June 2025) | "Taking the Chaos Out of DeFi Borrowing": fixed an existing Morpho loan | Proves the in-place angle sells. That slot is now empty. |
| **IPOR → Fusion** | "Vault infrastructure for institutional-grade yield"; swaps listed as discontinued | Pure swap products didn't find retail demand. Wrap the swap in a benefit. |
| **Voltz** (shut down) | "The Interest Rate Swap AMM"; traders at up to 300x | Leading with the mechanism and leverage failed. |
| **Notional → Exponent** | Was "Fixed Rates, Now in Crypto"; now "leveraged yield" | The best-known fixed-rate brand left the category. Trust and scope matter. |
| **Rho** | "On-chain trading infrastructure for institutions"; "$60B+ volume, 3 audits" | Proof stats beat "$500T market" stats. |
| **Contango, Morpho Multiply, Fluid, Euler, Gearbox** | "Loop anything"; "1-click looping"; Gearbox: "The End of Looping" | Avoid "loop", "multiply" and "leverage". Sell the **fixed cost**. |
| **Polymarket, Kalshi, Hyperliquid HIP-4** | A question plus "% chance"; Fed and CPI outcome markets | Don't become "the Fed market". Trade the rates DeFi users actually pay. Never call Kairos a "prediction market". |
| **Aave App, Sky** | "The World's Savings App"; the savings rate next to the headline | An outcome plus a number, with no mechanism. |

**The positioning gap Kairos can own:**
- **Fix the loan you already have, in place.** Every live fixed-rate product needs a new loan on its own venue. Kairos leaves the Aave loan where it is.
- **Fixed cost as the edge in carry, not more leverage.** Kamino and Nolus sell this message on Solana. Nobody sells it on Ethereum and Aave.
- **Trade the rates DeFi users actually pay.** Prediction venues trade Fed decisions; Boros trades funding rates at low leverage. Aave's USDC and USDT borrow rates are what DeFi borrowers really pay.
- **Show the worst case up front.** No competitor homepage does this. With a narrow protected range, it is both the honest choice and a trust advantage.
- **One rate ties all three use cases together.** Every live market references the Aave USDC/USDT borrow rate, so the page can tell one story: lock it, beat it, or call it.

---

## 4. Recommended homepage structure

**Rules for every section:**
- Each button gets its label and link from one helper, `useUseCaseCta(case)`. It reads `useShowAppLinks()` and `FIXED_RATE_LOANS_ENABLED`.
- Before launch, every button goes to `/learn#<anchor>`.
- Live numbers sit in fixed-height slots, carry an "as of HH:MM UTC" stamp and a basis label, and are **hidden** when missing or older than 10 minutes. Never show "--" or "0%".
- Only the hero sits inside `.kairos-hero`. All other sections use DaisyUI classes and theme tokens, with no hard-coded hex colours.
- Colour per use case:
  - Fixed rates: `primary` (teal).
  - Carry: `secondary` (blue).
  - Predict: a new third accent token, defined for both light and dark. Under the Aurora theme `success` is the same colour as `primary` (`globals.aurora.css:706,718`), so it can't be used here.

### 4.0 Hero: "three doors"
- **Status pill:** "Live on Ethereum" when `PROTOCOL_LAUNCHED`, otherwise "Launching on Ethereum".
- **H1:** "Take control of your interest rate."
- **Subhead:** "DeFi borrowing rates move every block. Fix what you pay on Aave, find yields above your fixed cost, or trade where rates go next."
- **Tiles:** full copy in §5, Option A.
- **Below the tiles:**
  - "Browse all markets →" → `/markets`
  - "Just want yield? Earn as a liquidity provider →" → `/earn`
  - One trust line: "Backed by … · Audited by Guardian and Octane · Circle Alliance member"
- **Live data:** v1 shows no live numbers. In v2, each tile gets one chip from `/api/home-snapshot`, rendered on the server.
- **Before launch:** tiles keep their titles. Each button becomes "See how it works →" to `/learn#fixed-rates`, `#carry` or `#predict`. "Browse all markets" becomes "Read Swaps 101 →".

### 4.1 Fixed rates
- **Eyebrow:** FIXED RATES
- **Headline:**
  - Flag off: "Keep your Aave loan. Fix its rate."
  - Flag on: "Fixed-rate borrowing on Aave."
- **Subhead:**
  - Flag off: "One rate for 30, 60 or 90 days on your Aave V3 USDC or USDT loan. No refinancing, no migration."
  - Flag on: "Open a USDC or USDT loan at a fixed rate, or fix the rate on the Aave loan you already have. No refinancing, no migration."
- **Body:** "Pick a term and see your fixed rate and fee before you sign. Your loan and its collateral stay on Aave, in your name; the lock takes a separate USDC or USDT deposit. If Aave's rate rises, the lock pays you the difference within a protected range, roughly up to 1.5× the fixed rate at 30 days. A sustained move beyond it closes the lock early."
- **Three bullets:**
  - **Your loan stays put.** Nothing moves.
  - **One rate, set on day one.** See it before you sign.
  - **Your worst case, shown first.** Protected range and maximum loss on every quote.
    - This bullet depends on `ProtectionBand` being added to `/fix-rate` first.
- **Primary button:**
  - Flag off: **"Fix my rate"** → `/fix-rate?market=<USDC 30-day BUY_FIXED id>`, falling back to `/fix-rate`.
  - Flag on: **"Get a fixed-rate loan"** → `/borrow`.
  - Take the market id from the structured whitelist rows (§10), never a hard-coded string. `/fix-rate` matches ids case-sensitively.
- **Secondary button:**
  - Flag on: "Already borrowing? Fix my rate →" → `/fix-rate?market=…`
  - Always: "How a rate lock works" → `/learn#fixed-rates`
  - Always, as a hand-off to the next section: "Borrowing to earn? See carry trades ↓" (needs Lenis `anchors: true`)
- **Live proof (v2):**
  - A term ladder of three link tiles, e.g. "30 days · from X.XX% · until 1 Nov".
    - Data: `calculateSwapRate` at a $10k size, BUY_FIXED ids only, labelled "Indicative on $10k, before protocol fee · as of HH:MM UTC".
    - Build it by extracting `Tile` from `app/borrow/page.tsx:80-111`.
  - A context line: "Aave USDC variable now: Y.YY% (15-minute average, APR)" from `useCurrentVariableRate`, followed by "Fixed rates usually sit above today's variable rate: you're paying for certainty over the whole term."
  - **No rate-range chart.** Each market's history starts on 2026-09-09 at the earliest, so there is no 90-day range.
- **Static fallback:** `RateLockSchematic` with the three bullets.
- **Footnote:** "Fixed within a protected range. Swap collateral can be liquidated; the most you can lose is the collateral, bounty and protocol fee you post. After the term, your loan is variable again. Aave V3 USDC/USDT on Ethereum."
- **Before launch:** button "See how it works" → `/learn#fixed-rates`. Hide Kairos quotes.

### 4.2 Carry trades
- **Eyebrow:** CARRY TRADES
- **Headline:** "Fix your borrowing cost. Find yields that beat it."
- **Subhead:** "A live screen of dollar yields that clear today's Kairos fixed rate on USDC and USDT."
- **Body:** "Borrow on Aave, lock that rate with Kairos, then hold an asset that pays more: savings rates, tokenized T-bills, synthetic dollars or fixed-yield tokens. We list only trades whose current yield beats today's fixed borrow cost. Your borrow cost is locked within a protected range; the yield you earn usually isn't."
- **Steps strip** (adapted from `app/carry/page.tsx:367-382`): 01 Borrow on Aave · 02 Fix the rate with Kairos · 03 Buy the yield asset elsewhere
- **Primary button:** **"See carry trades"** → `/carry`
- **Secondary button:**
  - Flag on: "Borrow and lock in one signed transaction" → `/borrow`. Note that some wallets need a one-time approval.
  - Flag off: "How carry works" → `/learn#carry`
- **Proof in v1:** an equation card labelled **"Illustrative, not a current quote"**: `Earn 7.10% − Borrow 4.80% fixed = +2.30% a year` · `≈ +$57 on $10,000 over 90 days`.
  - When shipping, set the example borrow rate at or above the live 90-day quote.
- **Proof in v2** (snapshot carry block, priced on `/carry`'s fee-included basis for USDT, 90 days, $10k):
  - "N of M tracked yields clear today's X.XX% 90-day borrow cost (fee included) · best +Y.YY% a year on $10k borrowed · as of HH:MM UTC"
  - Exclude Hyperliquid basis cards from the "best" figure, or label their category.
  - Empty state: "Nothing clears today's fixed rate, so nothing is listed. That's the filter working." The button stays.
- **Never on the homepage:** asset tickers. Show categories only.
- **Footnote:** "Kairos fixes the borrow side only. You borrow on Aave and buy the yield asset elsewhere; its yield and risks are its own. Carry is annualised on the amount borrowed, base yield only. Spreads can shrink or turn negative."
- **Before launch:** button "See how carry works" → `/learn#carry`. The illustrative card stays. On preview hosts, `/api/carry-yields` returns 403, so show the copy-only state there.

### 4.3 Predict
- **Eyebrow:** PREDICT
- **Headline:** "Think rates will move? Call the direction."
- **Subhead:** "Pick Up if you expect Aave's USDC or USDT borrow rate to average higher over the term, Down if lower."
- **Body:** "Each market shows a break-even level for each side. Up profits if the rate averages above its break-even; Down profits if it averages below its own. Between the two, both lose to fees. Terms run from 1 to 90 days. Gains are capped, and the most you can lose is the collateral, bounty and fee you post."
- **Primary button:** **"Call the direction"** → `/predict` (its default term is already 1 day)
- **Secondary button:** "How the payoff works" → `/learn#predict`
- **Proof in v1:** two lazy, read-only cards: "Aave V3 USDC borrow X.XX% · ▲0.12 (24h)".
  - Pipeline: `useDiscoverableMarkets` → `buildMarketPairs` → `sortMarketPairsByTerm`, then `useCurrentReferenceRate` and `useSwapTermRateChange`.
- **Proof in v2:** "Up profits above X.XX% · Down below Y.YY% (1-day average, fees included)", from the `useSideQuote` maths moved into a pure function.
- **Up/Down chips** link to `/predict`. A `?market=&side=` deep link does not exist yet; adding it is S–M effort in v2.
- **Never embed `PredictionCard` or `OrderWidget` on `/`.** Doing so lets people trade without passing the launch gate.
- **Footnote:** "Leveraged positions can be liquidated before expiry. Not available to U.S. persons or in other restricted regions."
- **Before launch:** rate and 24h change stay visible, chips are hidden, and the button becomes "See how it works" → `/learn#predict`.

### 4.4 Today's rates (shop all markets)
Full design in §6.

### 4.5 Know the worst case
- **Headline:** "Know the worst case before you sign."
- **Subhead:** "What you're relying on, in plain words."
- **Body, three bullets:**
  - **Your maximum loss comes first.** Every swap shows the most you can lose on it (collateral, liquidation bounty and protocol fee) before you sign.
  - **Settlement reads Aave directly.** Swaps settle on the growth of Aave V3's variable-borrow index from entry to expiry. A 24-hour trailing average prices the fixed quote.
  - **Someone takes the other side.** A pool of liquidity providers backs every swap. That backing is why protection has a range.
- **Trust band** (`LandingTrustSection`, compact): backers, "Audited by Guardian and Octane", Circle Alliance. Add the line "Positions are recorded onchain in your name; you can wrap them as transferable ERC-721 NFTs."
- **Buttons:** "Read the audit reports" → `AUDITS.reportUrl`; "How our oracles work" → `/blog/how-kairos-secures-its-oracles`
- **Live proof (lazy):** "Total volume swapped" from `useProtocolHeroStats`. If "$300M+" appears, label it "closed beta".
- **Before launch:** no change. Nothing here is gated.

### 4.6 Swaps 101 teaser
- **Headline:** "New to rate swaps? Start with Swaps 101."
- **Body:** "How a fixed rate is built, who takes the other side, what can go wrong, and how each product works."
- **Buttons:** **"Read Swaps 101"** → `/learn`; "Read the whitepaper"
- **Before launch:** no change.

### 4.7 Footer CTA (shortened)
- **Headline:** "Your rate, your call."
- **Buttons:**
  - **"Browse all markets"** → `/markets` (before launch: "Read Swaps 101" → `/learn`)
  - "Read the docs"
  - "Follow on X"
  - Text link: "Fixing a large loan or treasury position? Talk to the team →" `/contact`, with "Not available to U.S. persons, including U.S.-organised entities."
- **Base beta link:** drop it unless the Base beta is still running. Nothing on Base is allowlisted for production.
- **Disclosure line above the footer:** "Rates shown are indicative and exclude the protocol fee unless stated. Fixed rates hold within a protected range. Leveraged positions can be liquidated and you can lose the collateral you post. Not available to U.S. persons or in other restricted regions. Not investment advice. See Terms."

---

## 5. Hero options

### Option A: Three doors (recommended)
```
┌──────────────────────────────────────────────────────────────────────────────┐
│                         ● Live on Ethereum                                   │
│                  Take control of your interest rate.                         │
│   DeFi borrowing rates move every block. Fix what you pay on Aave, find      │
│   yields above your fixed cost, or trade where rates go next.                │
│ ┌────────────────────────┐ ┌────────────────────────┐ ┌────────────────────────┐ │
│ │ FIXED RATES            │ │ CARRY TRADES           │ │ PREDICT                │ │
│ │ Keep your Aave loan.   │ │ Borrow at a fixed cost.│ │ Call the next          │ │
│ │ Fix its rate.          │ │ Find yields above it.  │ │ rate move.             │ │
│ │ One rate for 30, 60 or │ │ A live screen of dollar│ │ Think Aave's borrow    │ │
│ │ 90 days. No refinancing│ │ yields that beat today'│ │ rate will rise or fall?│ │
│ │ [30 days · from X.XX%] │ │ s fixed rate.          │ │ [USDC X.XX% ▲0.12 24h] │ │
│ │ [ Fix my rate → ]      │ │ [ See carry trades → ] │ │ [ Call the direction→] │ │
│ └────────────────────────┘ └────────────────────────┘ └────────────────────────┘ │
│   Browse all markets →        Just want yield? Earn as a liquidity provider → │
│   Backed by … · Audited by Guardian and Octane · Circle Alliance member       │
└──────────────────────────────────────────────────────────────────────────────┘
```

**Tile copy:**

| Tile | Eyebrow | Title | One-line description | Live chip (v2; hidden when missing) | Button → route |
|---|---|---|---|---|---|
| 1 | FIXED RATES | Flag off: "Keep your Aave loan. Fix its rate." Flag on: "Fixed-rate borrowing on Aave." | Flag off: "One rate for 30, 60 or 90 days. No refinancing." Flag on: "Open a USDC or USDT loan at a fixed rate, or fix the one you have." | "30 days · from X.XX% · until 1 Nov", no comparison with the variable rate | Flag off: "Fix my rate" → `/fix-rate?market=…`. Flag on: "Get a fixed-rate loan" → `/borrow`, plus the text link "Already borrowing? Fix my rate" |
| 2 | CARRY TRADES | "Borrow at a fixed cost. Find yields above it." | "A live screen of dollar yields that beat today's fixed rate." | "N trades clear today's rate · best +Y.YY%/yr" (text only until the snapshot exists) | "See carry trades" → `/carry` |
| 3 | PREDICT | "Call the next rate move." | "Think Aave's borrow rate will rise or fall? Pick Up or Down." | "Aave USDC X.XX% · ▲0.12 (24h)" | "Call the direction" → `/predict` |

**Behaviour:**
- **Mobile:** each tile becomes a full-width row about 88px tall, showing eyebrow, title, chip and a chevron. The description is hidden below `sm`. All three rows fit within about 1.5 screens.
- **Click targets:** the whole tile is clickable through a stretched link (a `::after` overlay). Tile 1's secondary link sits above it with `relative z-10`. Do not nest one `<a>` inside another: it is invalid HTML and React 19 reports a hydration error.
- **Hover and focus:** the tile border takes its use-case accent colour.
- **Analytics:** each click fires `hero_tile_click`.
- **Motion:** nothing moves on its own.

**Pros:**
- All three use cases are visible without any interaction.
- Clicks per tile directly answer "which use case attracts people".
- It degrades cleanly before launch.
- Each tile makes one small, true claim.
- It is the lowest build risk.

**Cons:**
- The umbrella headline is less sharp than a single-product promise.
- The tiles take height on mobile.

**Effort:** S–M for v1 with static copy. +S for v2 chips once the snapshot exists.

### Option B: "One rate, three moves" (later challenger)
```
┌──────────────────────────────────────────────────────────────────────────────┐
│                         ● Live on Ethereum                                   │
│               Rates move. Lock yours, beat it, or call it.                    │
│   Here's what Aave USDC borrowers pay right now, and three things you can do. │
│ ┌─────────────────────────────────────────────────────────── [USDC | USDT] ─┐ │
│ │ Aave V3 · USDC variable borrow rate (15-min average, APR)                  │ │
│ │  X.XX%   ▲0.12 (24h)                              as of 12:04 UTC          │ │
│ ├────────────────────────────────────────────────────────────────────────────┤ │
│ │ Lock it   From X.XX% for 30 days · before fee · within a protected range   │ │
│ │                                                       [ Fix my rate → ]    │ │
│ │ Beat it   N yields clear today's 90-day cost (fee incl.)  [ See carry → ]   │ │
│ │ Call it   Up profits above X.XX% · Down below Y.YY%  [ Call the direction→]│ │
│ └────────────────────────────────────────────────────────────────────────────┘ │
│   Browse all markets →        Backed by … · Audited by Guardian and Octane    │
└──────────────────────────────────────────────────────────────────────────────┘
```

- **Copy:** as shown. Footnote: "Indicative rates, simple annual. Fixed rates hold within a protected range. You can lose what you put in. How it works →"
- **Interaction:**
  - The USDC/USDT toggle switches between sibling views, which is a legitimate use of tabs.
  - There is one CTA per row; Up/Down collapse into "Call the direction".
  - No sparkline, because there isn't enough history.
  - If any snapshot field is missing, the hero falls back to Option A.
- **Pros:**
  - The strongest storyline: one real number explains all three products without the word "swap".
  - Honest about scope.
- **Cons:**
  - Dense. It packs about 7 numbers above the fold.
  - On mobile, the third row falls below the first screen.
  - It depends completely on the snapshot.
  - It needs the break-even calculation pulled out as a pure function.
- **Effort:** L.

### Option C: "I want to…" switcher
```
┌──────────────────────────────────────────────────────────────────────────────┐
│                  Take control of your interest rate.                         │
│   I want to: [ Fix my loan's rate ] [ Find yields above it ] [ Call the move ]│
│ ┌──────────────────────────────────────────────┐ ┌─────────────────────────┐ │
│ │ Keep your Aave loan. Fix its rate.           │ │  RateLockSchematic      │ │
│ │ One rate for 30, 60 or 90 days.              │ │  variable ~~~ → ─────   │ │
│ │ No refinancing, no migration.                │ │                         │ │
│ │ [ Fix my rate → ]   How a rate lock works    │ └─────────────────────────┘ │
│ └──────────────────────────────────────────────┘                             │
│   Browse all markets →                                                       │
└──────────────────────────────────────────────────────────────────────────────┘
```

- **Interaction:**
  - Built as an ARIA tabs pattern. Default tab is Fix. It never rotates on its own.
  - `?for=carry` or `?for=predict` preselects a tab, which is useful for campaign links.
  - All panels are rendered in the HTML.
- **Pros:** one clear primary button; feels like a product; compact on mobile.
- **Cons:**
  - Two of the three use cases are hidden by default.
  - Click share mostly measures which tab is the default, not which use case attracts people.
  - More accessibility work.
- **Effort:** M–L.

### Recommendation: Option A
- **Clarity.** All three use cases are readable without interaction, which matters because 57% of attention is above the fold.
- **Honesty.** Each tile makes one small factual claim, which is easy to keep accurate.
- **It answers your question.** Clicks per tile show which use case pulls people in.
- **It ships first.** Static and accurate in v1; live chips in v2.
- **Later test.** Once the snapshot proves reliable (95% or more of hero views render every number), A/B test Option B against it.
- **Rejected for every option:**
  - Rotating the three use cases through `ConvertRatesHeadline`/`FlipLine` or a carousel. In the NN/g, Baymard and Runyon studies, 84–89% of carousel clicks go to slide 1. Motion lasting more than 5 seconds would also need a pause control under WCAG 2.2.2.
  - A "today's rate" hero built around a 90-day chart. That history does not exist.

---

## 6. Shop all markets: "Today's rates"

```
TODAY'S RATES                                         as of 12:04 UTC · Ethereum
Every live Kairos market: what it tracks, the term, and today's fixed rate.

                        Variable now*   1 day    30 days   60 days   90 days
[Aave] USDC borrow         X.XX%        X.XX%    X.XX%     X.XX%     X.XX%   →
[Aave] USDT borrow         X.XX%        X.XX%    X.XX%     X.XX%     X.XX%   →
Fixed: from, on $10k, before protocol fee, simple annual. *15-min average, APR.

[ View all markets ]        Rather take the other side? Earn as a liquidity provider →
```

**Layout:**
- **Rows and cells:** one row per rate index, one column per term. Each cell links to `/market/[id]` through `useMarketHref`, with `prefetch={false}`. The row arrow goes to `/markets`.
- **Mobile:** one card per index (`MarketCardHeader`), with term chips (`MarketCardRow`) that wrap 2×2.

**Data:**
- **Market list:** the structured whitelist rows (§10) or `useDiscoverableMarkets()`, which applies the allowlist and fails closed on prod builds. Then `buildMarketPairs` → `sortMarketPairsByTerm`.
- **"Variable now":** `useCurrentReferenceRate`, one multicall shared with the other sections.
- **Fixed cells:** one `calculateSwapRate` multicall at $10k, **BUY_FIXED ids only**, because the floating side returns 0 (`Views.sol:545-560`). This is the same basis as the hero and section 4.1, so the same market never shows two different figures on one page.

**Loading:** lazy, mounted only when it scrolls into view (`hooks/useIntersectionObserver.ts`). In v2 it reads the snapshot instead.

**States:**
- Loading: skeleton rows the same height as the final rows.
- A cell has no rate: hide that cell.
- No pairs: hide the whole section.
- Not on mainnet: hide the rates.

**Before launch:** cells are read-only and not linked. The heading reads "Markets open at launch on Ethereum", and the CTA becomes "How markets work" → `/learn#markets`.

**Deliberately left out:**
- **Capacity column.** `useAvailableLiquidity` ignores the per-market buy-rate limit, and showing small capacity on the busiest page makes the markets look thin.
- **Base tab.** Nothing on Base is allowlisted for production.
- **Marquee or ticker.**

**Reused:** `MarketCardHeader`/`MarketCardRow` (`components/MarketListCard.tsx`), `useMarketHref`, `getFirstWord` + `MARKET_IMAGES`/`TOKEN_IMAGES` (`utils/marketImgs.ts`), and the empty-state pattern from `HeroLiveMarkets`.

**Not reused:**
- `MarketsTable`: about 12 hooks per pair, and every row is mounted twice (desktop and mobile).
- `HeroLiveMarkets`: one probe per market, two indexer queries, "Pay Fixed / Receive Floating" labels, and a hard-coded `#markets` link.
- `HeroTicker`: pauses only on hover, which fails WCAG 2.2.2.

---

## 7. Swaps 101 page

**Route:** `/learn`. The page H1 is "Swaps 101: how Kairos works", with the eyebrow "Interest rate swaps. Onchain."
- Anchors: `#fixed-rates`, `#carry`, `#predict`, `#markets`, `#risks`.
- **Never add it to `APP_ROUTE_PREFIXES` (`utils/launchGate.ts:12-28`) or the middleware matcher.** It is where every pre-launch CTA lands.
- Server `page.tsx` using `getMetadata`.
- No page is deleted.

| Current section | On `/learn` | Edits |
|---|---|---|
| `LandingHero` "Interest Rate Swaps. Onchain." | Page header | Keep the visual. Buttons become "Back to what you can do" → `/` and Docs. |
| `LandingWhatIsKairos` | "A rate swap in two numbers" | **Cut** "Think Hyperliquid, but for interest rates" and "5,000x". **Add:** "Pay 4% fixed, receive the variable rate. If it averages 5% over the term, you're paid about 1% a year on the notional for the term, less fees, capped by the pool's collateral." Also explain the mapping: Fix = fixed side; Up = fixed side; Down = floating side; Earn = the pool on the other side. |
| `LandingFeatures` | "What makes Kairos different" | **Rewrite** "Any Rate, Any Oracle" as "Built for any onchain rate. Live today: Aave V3 USDC and USDT on Ethereum." **Rewrite** "Composable ERC-721 positions" as "Optionally wrap positions as ERC-721." **Cut** "5,000x" and "Perps-style UX". Replace hex SVG fills with tokens. |
| `LandingOpportunity` ($500T) | "Why rates matter", near the bottom | Context only. Cite the BIS OTC statistics. Drop the "DeFi forgot" headline. |
| `LandingUseCases` | Retired | Replaced by homepage sections 4.1–4.3. Don't carry over its 11 hex colours, "Morpho V2", or "regardless of market conditions". Keep the file until you decide. |
| `LandingWhitepaperBanner` | Bottom of the page | Unchanged. |

**New content:**
- `#fixed-rates`: the protected range with a worked example (5% fixed, 30 days, 2x → protected roughly 2.5%–7.45%; a short spike is absorbed, a sustained one closes the lock early).
- `#carry`: what is locked (the borrow rate) and what isn't (the yield); three venues are involved.
- `#predict`: average versus where the rate ends up; two break-evens; capped gains; maximum loss.
- `#markets`: what a market is (rate, term, leverage), and the LP pool with a link to `/earn`.
- `#risks`: liquidation, the protected range, the 3% fee cap, oracle design (settlement reads the index; the 24h average prices the quote; the risk premium is a signed offchain feed), audits, geofencing.
- A glossary and an FAQ.

**How people reach it:**
- Each homepage section's "How it works" link.
- The teaser band (section 4.6).
- Footer Resources, `resourceLinks` in `Footer.tsx:18-21` (this column always renders).
- "Learn" in `siteMenuLinks` and the desktop nav (`Header.tsx`).
- `MORE_ICONS` in `MobileTabBar.tsx:69-77`.
- `app/sitemap.ts`.

---

## 8. Naming

| Your term | Nav label = section eyebrow | Homepage headline | Button (matches the destination) | Destination |
|---|---|---|---|---|
| Fixed rate loans | **Fixed Rates** | Flag off: "Keep your Aave loan. Fix its rate." Flag on: "Fixed-rate borrowing on Aave." | "Fix my rate" (`/fix-rate`); "Get a fixed-rate loan" (`/borrow`, flag on only) | `/borrow` when the flag is on, otherwise `/fix-rate` |
| Carry trades | **Carry** | "Fix your borrowing cost. Find yields that beat it." | "See carry trades" | `/carry` |
| Predicting rate movements | **Predict** | "Think rates will move? Call the direction." | "Call the direction" (matches `/predict`'s "call the direction") | `/predict` |

**Decisions:**
- **Use one label for fixed rates.** Today there are four: "Borrow Fixed" in the header, "Fixed Rates" in the footer, "Fix Rate" as the page title, and "Fixed Rate DeFi Loans" on the markets banner.
  - Standardise on **Fixed Rates**, and put it in the desktop header. It is already a mobile tab.
  - Retitle `/fix-rate` to "Fix Your Loan's Rate".
  - Rename the markets banner H2 to "Fixed Rates".
- **Never use "Earn the spread" as a headline or nav item.** It collides with **Earn** (the LP page) and reads as a promised yield.
- **Never use "prediction market", "bet", "odds" or "win".** Have counsel review the "Predict" label. If it is flagged, fall back to "Trade Rates".
- **Header order follows the homepage:** Fixed Rates · Carry · Predict · Markets · Earn · Portfolio · Leaderboard · Learn.

---

## 9. Accuracy guardrails

| Topic | Avoid | Use instead | Why |
|---|---|---|---|
| Fixed rates, scope | "Aave or Morpho", "any rate, any duration", Base, Compound | "Aave V3 USDC/USDT on Ethereum · 30, 60 or 90 days" | `market_whitelist.ts:14-58` |
| Fixed rates, strength | "guaranteed", "lose the rate risk", "spike-proof", "the rate you see is the rate you pay" | "One rate for the term, within a protected range" | Cap ≈ s + b(1−i)/L, floor ≈ s − b/L (`utils/aave/math.ts:160-170`). At 30 days and 2x that is about 0.5×–1.5× the fixed rate. |
| Fixed rates, "loan" | "Fixed-rate loan" when the button opens `/fix-rate` | "Fix the rate on your loan" | It is a swap next to the loan. |
| Collateral | "no moving collateral", "without moving a thing" | "Your loan and its collateral stay put; the lock takes a separate USDC/USDT deposit" | `utils/fixRate.ts:435-438` |
| Transactions | "one click" / "one transaction" for `/fix-rate` | "Approve, then lock" (`/fix-rate`); "one signed transaction; some wallets need a one-time approval" (`/borrow`) | `fix-rate/page.tsx:283-291`; `open.ts:72-76` |
| Maximum loss | "Max loss: the collateral you post" | "The collateral, liquidation bounty and protocol fee you post" | `OrderWidget.tsx:1816-1824`. Also fix `fix-rate/page.tsx:634,667`. |
| Fees and savings | "no fees", "free", "always cheaper", "save X%" | Show the fixed rate with its term; "before protocol fee" labels | Protocol fee up to 3%; the fixed rate often sits above the variable rate. |
| Rate basis | Comparing Kairos rates with Aave's displayed APY | "15-minute average, APR" for variable; "from X%, $10k, before fee" for fixed | The page has four different fixed-rate figures; use one per page. |
| History | "ranged A–B% in 90 days" | Leave it out, or "since 9 Sep" from the 30-day market | Market history starts 2026-09-09 at the earliest. |
| Stress test | "$1M at 14% ≈ $11,500 vs ≈ $4,100 locked" | Remove until the cap is applied (net ≈ $9.5k) | `FixRateStressTest.tsx:128-139` |
| Carry, outcome | "Borrow fixed. Earn more.", "earn more than you pay", "risk-free", "lock in the spread", "fully hedged" | "Find yields that beat your fixed cost"; "Your borrow cost is locked within a protected range; the yield isn't" | `carry/page.tsx:169-187` |
| Carry, venue | "Do it all on Kairos", "borrow from Kairos" | "Kairos fixes your borrow cost; you borrow on Aave and buy the asset elsewhere" | Three venues are involved. |
| Carry, assets | Asset tickers on the homepage; "earn X% on your money" | Asset categories; carry as a % of the amount borrowed, base yield, assumptions stated | stUSR (Resolv) and USD0++ are still listed. |
| Carry, terms | "Lock for as long as you hold" | "Lock for up to 90 days" | The longest term is 90 days. |
| Predict, framing | "the market's call/forecast", "Market call 5.21%" | "Up profits if the rate averages above X%; Down below Y%; between the two, both lose to fees" | The quote is a 24h TWAR plus fees plus a premium; each side has its own break-even. |
| Predict, wording | bet, wager, odds, win, jackpot, "prediction market" | "call the direction", "Up/Down", "profits" | State gambling litigation; Terms `:182` |
| Predict, payoff | "if rates go up you win" | "if the rate *averages* above…" | The payoff is on the average over the term, not the end value. |
| Predict, terms | "7 days", "this week", "start with one-day markets", Fed/FOMC hooks | "Terms from 1 to 90 days" | No 7-day term exists; 1-day is 8x leverage with no early exit on USDC. |
| Leverage | "Up to 5,000x", "Hyperliquid for rates" | Leave leverage off the homepage | Gains are capped at about the collateral posted. |
| NFTs | "Positions are NFTs in your wallet" | "Recorded onchain in your name; optionally wrap as ERC-721" | `SwapPositionWrapper.sol` |
| Settlement | "settles against a 24h time-weighted rate", "all priced live onchain" | "Settles on the growth of Aave V3's variable-borrow index; a 24h trailing average prices the quote" | `CumulativeIndexBorrowAave.sol`; the risk premium is an offchain signed feed. |
| Launch status | "Live" before launch | "Live on Ethereum" only when `PROTOCOL_LAUNCHED`, else "Launching on Ethereum" | Includes static metadata. |
| Access | Implying anyone can trade | "Not available to U.S. persons (including U.S.-organised entities) or in other restricted regions" | `geoRestrictions.ts:158`; Terms `:55-59` |
| Volume | "$300M+" shown next to live stats | Label it "closed beta" | It is a static constant. |

---

## 10. Implementation plan

All paths are under `/home/user/protocol/packages/nextjs/`.

### Phase 0: prerequisites (about 2–3 days)

| Task | Files | Effort |
|---|---|---|
| Confirm `NEXT_PUBLIC_PROTOCOL_LAUNCHED` and `NEXT_PUBLIC_FIXED_RATE_LOANS_ENABLED` in the Amplify `main` environment | (Amplify console) | S |
| First-party analytics, shipped on the **current** homepage to record a 2-week baseline | create `app/api/events/route.ts`, `utils/analytics.ts`; modify `components/AnalyticsProvider.tsx`, `app/layout.tsx` (re-enable) | S–M |
| Metadata and SEO | `app/page.tsx` (switch to `getMetadata`, which restores og:image); `app/layout.tsx:70-71` (JSON-LD "on Base"); `app/sitemap.ts` (hide app routes when `!PROTOCOL_LAUNCHED`, add `/learn`, add `/fix-rate` and `/carry`, and `/borrow` only when the flag is on) | S |
| Structured whitelist rows: `{id, side, asset, venue, termDays}`, with `MARKET_WHITELIST` derived from them | `market_whitelist.ts`, `utils/marketWhitelist.ts` | S |
| Fixes to the use-case pages | `app/fix-rate/page.tsx` (default to the first term ≥ `MIN_LOAN_TERM_SECONDS`; add `ProtectionBand`; replace "Aave, Morpho, or wherever it lives" at `:652`; maximum-loss copy at `:634,667`; metadata title); `utils/fixRateScenarios.ts` and `components/FixRateStressTest.tsx` (apply the payout cap); `components/OrderWidget.tsx`, `MarketDirectionSelector.tsx`, `PredictionCards.tsx` (Up/Down wording in the predict trade window); `utils/onboarding/marketFirstSwap.ts:79` ("bet"); `utils/carryTrades.ts` (review stUSR and USD0++); `app/blog/posts/fixed-rate-borrowing-on-kairos.md:29,35,48`; `app/blog/posts/kairos-launches-on-ethereum-mainnet.md:5,13,15,31`; `components/FixedRateLoansBanner.tsx` (H2) | M |
| Navigation | `components/Header.tsx` (add "Fixed Rates" to `appMenuLinks`; reorder; add "Learn"); `components/Footer.tsx` (`resourceLinks`); `components/MobileTabBar.tsx` (`MORE_ICONS`) | S |

### Phase 1: v1, static and accurate (about 1 sprint)

| Task | Files | Effort |
|---|---|---|
| `/learn` page | create `app/learn/page.tsx` (server, `getMetadata`) and `components/learn/LearnPage.tsx` (client); reuse with edits `components/landing/LandingWhatIsKairos.tsx`, `LandingFeatures.tsx`, `LandingOpportunity.tsx`, `LandingWhitepaperBanner.tsx`, `svg/*` (tokens instead of hex), `ScrollReveal.tsx`, `ParallaxLayer.tsx`, `SmoothScrollProvider.tsx` (`anchors: true`) | M |
| CSS structure | `components/landing/LandingPage.tsx`: put `.landing-root` on the outer wrapper and `.kairos-hero` on the hero section only. The unlayered `.kairos-hero *{margin:0;padding:0}` reset (`styles/globals.aurora.css:156-159`) otherwise strips DaisyUI padding. `styles/globals.landing.css`: add a third accent token for both light and dark, plus section styles. | S–M |
| Hero | `components/landing/LandingHero.tsx`: new copy; replace motion `initial={{opacity:0}}` with the CSS `kh-anim-up` animation (for LCP); move the mouse gradient into a ref with CSS variables and `var(--kh-mouse-1/2)` so mouse moves don't re-render the hero. Create `components/landing/HeroUseCaseTile.tsx` (stretched link) and `hooks/useUseCaseCta.ts`. `components/landing/LandingTrustSection.tsx`: add a compact variant. | M |
| Use-case sections | create `components/landing/LandingFixedRates.tsx` (reuses `RateLockSchematic`), `LandingCarry.tsx`, `LandingPredict.tsx`; create `components/fixedRateLoan/TermTile.tsx`, extracted from `app/borrow/page.tsx:80-111` and used there too | M |
| Today's rates board, the **only** live element in v1 (lazy) | create `components/landing/LandingRatesBoard.tsx`; reuses `components/MarketListCard.tsx`, `useMarketHref`, `utils/marketImgs.ts`, `useCurrentReferenceRate`, plus one `calculateSwapRate` multicall | M |
| Worst-case section, teaser and footer | create `components/landing/LandingWorstCase.tsx`, `LandingLearnTeaser.tsx`; rewrite `LandingFooterCTA.tsx` in DaisyUI | S |
| Small fixes to existing hooks | `utils/fixedRateLoan/termRates.ts` (return `isLoading`/`error`); `utils/swapMarkets/index.ts` (expose `dataUpdatedAt`; move the history hooks to react-query; drop the `Content-Type` header on GET, which triggers a CORS preflight) | S |

### Phase 2: v2 live data (about 1 sprint)

1. **Snapshot core (M).**
   - Create `utils/homeSnapshot/` with a server viem client, the allowlist enforced, a 60-second per-instance cache, and `null` returned for any field that fails or when the target network is not mainnet.
   - Create `app/api/home-snapshot/route.ts` and `hooks/useHomeSnapshot.ts`.
   - `app/page.tsx` imports the module **directly**, never through its own route.
   - Contents: variable rate now, fixed rate per term at $10k, protocol fee, 24h change.
2. **Carry block (M).**
   - Move the loaders out of `app/api/carry-yields/route.ts` into a shared cache module, so each instance downloads DefiLlama once.
   - Give the block its own time budget using `Promise.allSettled`.
   - Use `/carry`'s fee-included formula (`app/carry/page.tsx:307-315`) and `effectiveCarryPct`.
3. **Predict break-evens (M), and the `/predict?market=&side=` deep link (S–M).**
   - Create `utils/predict/sideQuote.ts` from `PredictionCard.tsx:88-163`.

**Phase 3, optional:**
- Option B hero as an A/B test.
- ISR on `/`, after confirming Amplify supports it.
- A capacity figure that reads `previewBuyRateLimit`.

### Verification before each ship

- `pnpm next:build` passes. This is the repo's only frontend check.
- **Mobile at 375px:**
  - All three hero rows are visible within about 1.5 screens.
  - No horizontal scroll.
  - Tile tap targets are at least 44px.
- **Pre-launch gate:** test on kairosswap.com with launch off and no `isDev` cookie.
  - No CTA points at an `APP_ROUTE_PREFIXES` route.
  - No `OrderWidget` appears on `/`.
  - `/learn` is reachable.
  - Repeat with launch on.
- **Flag matrix:** `FIXED_RATE_LOANS_ENABLED` on and off. No CTA leads to a `/borrow` 404.
- **Theme tokens:**
  - Light and dark both render.
  - No new hex values.
  - The three use-case accents are visually distinct (success equals primary under Aurora).
- **Performance:** Lighthouse LCP no worse than today; CLS below 0.1 with live numbers loading late; `prefers-reduced-motion` respected.
- **Data:**
  - QA on a preview build with mainnet enabled, because dev builds run `base,sepolia`.
  - Carry copy-only state on a 403 from preview origins.
  - Numbers hidden when missing or stale.
- **Fixed-rate CTA:** `/fix-rate?market=` opens on the 30-day USDC market.

---

## 11. Open questions for you

1. **Are `PROTOCOL_LAUNCHED` and `FIXED_RATE_LOANS_ENABLED` on in production?** The repo can't tell, and the blog post and the code comments contradict each other.
   - *Default:* build for every combination through `useUseCaseCta`. Point tile 1 at `/fix-rate` until the `/borrow` flag is confirmed on.
2. **When `/borrow` is on, should tile 1 lead with "new loan" or "existing loan"?**
   - *Default:* the main button goes to `/borrow` ("Get a fixed-rate loan"), plus the link "Already borrowing? Fix my rate". If you'd rather lead with what sets Kairos apart, use "Keep your Aave loan. Fix its rate." as the title whatever the flag says.
3. **Is the "Predict" label cleared by counsel?**
   - *Default:* keep "Predict" with buttons that say "Call the direction". Get legal review before launch, with "Trade Rates" as the fallback.
4. **Should `/carry` change to match the softer homepage wording?** Its H1 "Borrow fixed. Earn more. Keep the spread." is at the edge of a performance promise.
   - *Default:* homepage uses "Fix your borrowing cost. Find yields that beat it.", and `/carry`'s H1 is softened to the same line.
5. **Is the router behind `/borrow` covered by the Guardian and Octane audits?**
   - *Default:* keep "Audited by Guardian and Octane" in the trust band, but don't place it next to `/borrow` copy until scope is confirmed.
6. **Analytics vendor?**
   - *Default:* a first-party `/api/events` endpoint. It needs no change to the site's Content Security Policy and isn't blocked by ad blockers. Record a 2-week baseline on the current page before switching.

---

## 12. Sources

**Fixed-rate competitors**
- https://github.com/morpho-org/midnight
- https://morpho.org/users
- https://morpho.org/blog/now-live-morpho-midnight
- https://morpho.org/blog/coinbase-launches-fixed-rate-crypto-backed-loans-powered-by-morpho-midnight
- https://www.theblock.co/post/409062/morpho-midnight-fixed-rate-lending-protocol-base-onchain-credit-markets
- https://cointelegraph.com/news/morpho-midnight-fixed-rate-lending-base
- https://www.coinbase.com/borrow
- https://decrypt.co/379091/borrow-against-bitcoin-fixed-rate-coinbase-morpho
- https://www.theblock.co/news/defi/2026-09-22-coinbase-fixed-rate-bitcoin-loans-morpho-midnight-416050
- https://aave.com/
- https://aave.com/blog/aave-v4-live-ethereum
- https://www.pendle.finance/
- https://www.spectra.finance/
- https://www.term.finance/
- https://ts.finance/
- https://blog.notional.finance/introducing-notional-exponent/
- https://ipor.io/
- https://blog.delv.tech/introducing-delv-fixed-borrow-taking-the-chaos-out-of-defi-borrowing/
- https://solanacompass.com/news/kamino-finance-launches-fixed-rate-multiply-vault-on-solana-with-53-locked-borrow-rate
- https://solanacompass.com/news/jupiter-offerbook-enters-public-beta-with-fixed-rate-lending-against-tokens-nfts-and-tcg-cards
- https://solanacompass.com/news/nolus-protocol-goes-live-on-solana-with-fixed-rate-leverage-and-no-margin-calls
- https://www.gsr.io/insights/defis-fixed-rate-problem-gsr-weekly
- https://defiprime.com/onchain-interest-rate-swaps-yield-stripping

**Rate trading and prediction markets**
- https://www.pendle.finance/boros/
- https://docs.pendle.finance/boros-docs/Introduction
- https://rho.trading/
- https://docs.ipor.io/ipor-derivatives/interest-rate-derivatives/interest-rate-derivative
- https://mirror.xyz/simonjones.eth/MuEr8_4djxP3lpLJBTad3efXRLH0E1gOZHVcafK1Ur8
- https://members.delphidigital.io/feed/recapping-voltz-treacherous-summer
- https://thedefiant.io/news/defi/voltz-fixed-rate-defi
- https://www.coingecko.com/learn/hyperliquid-hip3-hip4-tokenized-stocks-and-prediction-markets
- https://polymarket.com/
- https://kalshi.com/
- https://robinhood.com/us/en/prediction-markets/
- https://www.cmegroup.com/markets/interest-rates/cme-fedwatch-tool.html
- https://gvwire.com/2026/09/27/us-appeals-court-rules-against-kalshi-says-states-can-regulate-prediction-markets/
- https://law.justia.com/cases/federal/appellate-courts/ca3/25-1922/25-1922-2026-04-06.html
- https://www.gambling.com/us/news/federal-judge-blocks-minnesota-s-prediction-market-ban-before-it-takes-effect
- https://www.gtlaw.com/en/insights/2026/6/cftc-proposes-new-rules-for-events-contracts-on-prediction-markets

**Carry and leverage**
- https://github.com/contango-xyz
- https://blog.gearbox.finance/the-end-of-looping-on-gearbox/
- https://ethena.fi/
- https://help.defisaver.com/features/trending-zaps/ethena-liquid-leverage
- https://x.com/MorphoLabs/status/1943317929342419253
- https://docs.euler.finance/user-guide/getting-started/
- https://defisaver.com/welcome-summerfi
- https://beincrypto.com/summer-fi-shutdown-lazy-summer-exploit/
- https://halborn.com/blog/post/explained-the-resolv-hack-march-2026
- https://thedefiant.io/how-stream-finance-s-collapse-exposed-defi-s-looping-yield-bubble
- https://www.theblock.co/post/398577/circle-chief-economist-floats-higher-usdc-rates-on-aave-amid-kelpdao-fallout
- https://www.bitmex.com/blog/harvest-funding-payments-on-hyperliquid

**Landing-page patterns and UX research**
- https://app.sky.money/
- https://landingdoctors.com/teardowns/wise-com
- https://ramp.com/savings
- https://stripe.com/
- https://better.com/content/mortgage-rates-today-may-26-2026
- https://www.ledn.io/
- https://www.sofi.com/personal-loans/personal-loan-rates/
- https://www.nngroup.com/articles/scrolling-and-attention/
- https://usability.yale.edu/usability-best-practices/hero-imagescarousels
- https://baymard.com/blog/homepage-carousel
- https://erikrunyon.com/2013/01/carousel-stats/
- https://design-system.nice.org.uk/components/tabs/
- https://liberty.edu/web-services/blog/when-to-use-plain-language-on-the-web

**Repo evidence:** file and line references above are relative to `/home/user/protocol/packages/nextjs/`, with contract references under `/home/user/protocol/packages/hardhat/contracts/`. In this pass I checked these directly:
- `/home/user/protocol/packages/nextjs/market_whitelist.ts`: terms, leverage, market creation dates 2026-09-09 to 09-27, Base empty.
- `/home/user/protocol/packages/nextjs/styles/globals.aurora.css`: success equals primary.
- `/home/user/protocol/packages/nextjs/hooks/useShowAppLinks.ts`
- `/home/user/protocol/packages/nextjs/components/Header.tsx`: Fixed Rates is footer-only.
- `/home/user/protocol/packages/nextjs/utils/aave/math.ts:160-170`: protection band.
- `/home/user/protocol/packages/hardhat/contracts/oracles/cumulativeIndex/CumulativeIndexBorrowAave.sol`: settles on Aave's variable-borrow index.