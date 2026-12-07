# Plan: `/trade` v2, Dream's ticket builder rebuilt for Kairos rate swaps (2026-10-12)

> **Superseded** by `tasks/plan-get-started.md`: the flow moved to `/get-started` and was redesigned as "The Glass". This file is kept as history.

The reference is the Dream video Vince uploaded (`D - Should we drop this`, 25 s, 1920×1080). Frames were extracted at 4 fps and reviewed. It replaces the v1 `/trade` UI, which was built without seeing the video (see `tasks/lessons.md`). The order hook, payoff maths, catalogue, and the transaction-safety and error logic are kept. Only the UI is rebuilt.

Frames (scratchpad, not committed): `…/scratchpad/dream/f4/f_001..100.png`. The key screens are in `crops/`: c_004 asset, c_010 direction, c_016 level, c_042 date, c_051 and c_070 amount, print_082 and c_100 ticket, top_100 header. Overviews and motion sheets are in `sheets/`: sheet_01..09, wheel_motion, step_transition.

## 1. What Dream does (observed frame by frame)

### Shell
- **Background:** a full-viewport night sky (near-black navy, faint stars) with a dark flower hillside photo along the bottom third.
- **Top bar:** the logo on the left, six step dots centred (active = a short white pill, done = grey, upcoming = dim), and a Download pill on the right.
- **Footer:** a tiny copyright line and social icons.
- **Column:** about 560 px wide and centred. The question is a bold 40 px white sans headline, with a 15 px grey line under it.

### The sentence
"I think [HYPE] will be [↑ above] [$98.00] by [Dec 11] with [$100]"
- The connecting words are grey.
- Filled slots are dark glass pills with white text.
- The current slot has a bright white outline.
- Empty slots are dashed outlines.
- Pills update live while scrubbing.

### Bottom
- A round dark-glass back button (←) and a wide cream primary pill: "Continue ↵".
- When nothing is chosen yet, the button is dark translucent and says what's missing ("Pick a side").
- Enter continues; the keys 1 and 2 pick a side.

### Motion
- Steps change with a cross-fade and blur of about 200 ms, and the step dots animate their width.
- Every changing number rolls like an odometer: prices, stats and the simulator.

### Step 1: "What do you want to trade?" / "Pick an asset. Prices update live."
- A vertical drum wheel. The centre item sits in a glass pill: icon, name, a small grey ticker, and the live price on the right.
- Neighbouring items fade, shrink, tilt and shift left along an arc.
- Hint: "● Live prices · scroll, drag or type a name".

### Step 2: "What's your prediction?" / "Hyperliquid is currently at $84.96"
- Two cards in a glass tray. Each has a payoff hockey-stick chart with a gradient area (green for up, red for down) and a dot at the kink.
- Below the chart: a round arrow icon, a title ("will go up" / "will go down"), a subtitle ("Call Option" / "Put Option"), and a key hint (1 / 2).

### Step 3: "Where will Hyperliquid be?"
- A price drum with a curved rail and a pill thumb on its left.
- The selected value sits in a green-tinted glowing glass card: an italic serif "Price Level ⓘ" label, a big value and "+9% Increase".
- A stats card below lists Option Price and Breakeven (blue pills) and From Current Price (dark pill). The labels have dotted underlines and tooltips.
- Footnote: "…must be above $99.56 by November 8 (8am UTC) to profit."

### Step 4: "How soon do you think this happens?"
- A big rolling date ("Friday, Dec 4"), with "in 56 days · $8.561 per option · 29% chance" under it.
- A timeline ruler drawn along a gentle arc: day ticks, month and year labels, and a yellow needle in the centre.
- Event icons sit under the ruler and are labelled when the needle is on one.
- Hint: "Drag or scroll the timeline. Click the date to type one."

### Step 5: "How much do you want to put in?" / "You can never lose more than you put in."
- A big "$100", with "buys 10.68 HYPE call options · max loss $100" under it.
- A log ruler from $10 to $500 with a yellow needle.
- A "Payout simulator ⓘ" card:
  - "HYPE at $109.76 on Dec 11", with a draggable dot on the payoff line (red loss flat, then green).
  - Dashed zero line, with "Now" and "Breakeven" guides.
  - "Your return would be" with a big pill ("$126" plus a "1.3×" chip) and "+$26 profit"; or "$0" with a red "−$140 loss".
- The primary button reads "Print my ticket".

### Step 6: the ticket
- A dark printer bar says "● Printing your ticket…", then "● Your ticket is ready" with a green dot.
- A cream receipt feeds down out of the slot, bottom edge first, and has a scalloped bottom edge.
- **Receipt content:**
  - The title, then the sentence as pills ("You're betting that…").
  - A perforated divider with notches at both edges and the logo.
  - A 3×2 stats grid: Cost, Size, Breakeven / Options, Chance, Countdown.
  - A black box: a QR code, "Scan to place your trade", and two numbered steps.
  - A tiny "Ref … · Indicative pricing".
- A toolbar then fades in: "Open in Dream" (cream), then "Post", "Share", "Edit" and "New ticket" (dark glass).

## 2. Kairos mapping

The sentence reads: "I think [USDC rate] will average [↑ above] [6.00%] over [30 days] with [$100]".

Kairos has no strike, and its break-even depends on the term. So the period comes before the level.

### 1. Rate: "What rate do you want to trade?" / "Pick a rate. Rates update live."
- The wheel lists the rate groups from `useTradeCatalogue`, e.g. "Aave USDC borrow rate" with the ticker "USDC" and the live current rate (`useCurrentReferenceRate`) on the right.
- Hint: "● Live rates · scroll, drag or type a name".

### 2. Direction: "Which way will it go?" / "Aave's USDC borrow rate is 5.10% right now."
- **Up card:** "The rate will go up", sub "Pay fixed · gains if it averages higher".
- **Down card:** "The rate will go down", sub "Receive fixed · gains if it averages lower".
- The mini charts are swap payoffs: linear, floored at the maximum loss and capped at the maximum gain.
- Up is mint (success) and Down is blue (secondary), never red. Red is reserved for faults, and the house precedent on Predict is Up = success, Down = secondary.
- Keys 1 and 2 pick a side.

### 3. Period: "How long should it run?" / "Only the rate's average over this period counts."
- A big rolling date, with "in 30 days · fixed 5.56% · break-even 5.56%" under it.
- The arc timeline runs from today to about 100 days. The visible terms (30, 60 and 90 days; 1-day terms are hidden, per `rateGroups`) are the only snap points. Each is marked under the ruler and labelled when the needle reaches it.
- No macro-event icons: the copy rules forbid Fed/FOMC hooks.

### 4. Level: "Where will it average?" / "Pick the average you think the rate will beat." (Down: "…stay below.")
- A rate drum in 0.05% steps around today's rate, never below 0% on a Cumulative market.
- The selected card has an italic serif mint "Your target ⓘ", the big value, and the distance in points from today.
- **Stats card:** fixed rate you pay / receive (blue pill), break-even (blue pill), and from today's rate (dark pill).
- **Footnote:** "Aave's USDC borrow rate must average above 5.56% until Nov 9 for this to profit."
- The numbers come from the 1%-of-pool preview (`useSideQuote` → `previewQuote`/`summarize`) and are shown with "about" until an amount exists.
- The default target is break-even ± 0.50 points.

### 5. Amount: "How much do you want to put in?" / "You can't lose more than you put in."
- A big amount, with "opens a 42,984 USDC position · max loss 100.01 USDC" under it.
- A log ruler bounded by `useSwapOrder`'s `minTotalSize` and `maxTotalSize`. It snaps to nice values; clicking the number lets you type one.
- **Payout simulator:**
  - Header: "USDC rate averages 6.00% to Nov 9". The rate is draggable and starts at the step 4 target.
  - The curve comes from `payoffCurve` and `payoffAtAverage`, with Today and Break-even guides.
  - "Your return would be" shows a pill with the amount you get back and a multiple chip. The profit line is mint; a loss line is muted, never red.
- The primary button reads "Print my ticket".

### 6. Ticket
- **Printer bar:** "Printing your ticket…" while the receipt prints.
- **Receipt:**
  - Title: "USDC 30D · Up · 5.56%".
  - "You're calling that [USDC rate] will average [↑ above] [5.56%] until [November 9, 2026]". Never "betting".
  - A perforation with the Kairos hourglass mark.
  - **Stats grid:** You put in, Position, Break-even / Most you can make, Fixed rate, ● Countdown.
- **Black box:** "Open it from your wallet", with "1 Allow USDC (once)" and "2 Open the position". The real CTA (ConnectGate plus `ticketAction`) lives inside it, along with a one-line risk acknowledgement.
- **Tiny footer:** "Quoted from today's rates · Gains are capped · Can be liquidated before it ends".
- **Bar status on success:** "● Your position is open". The Position ID appears on the receipt, and the toolbar shows "View in Portfolio" (cream), "Post", "Share", "Edit" (back to amount) and "New ticket".
- Queued, unconfirmed, rejected, price-moved, reverted and cancelled outcomes show in the bar status and on the receipt, with the submit lock as already implemented. The lock is set as the buy is sent (`sending`), and every outcome also goes straight to the session draft, so a buy that settles after `/trade` unmounted (a visit to Portfolio mid-send) is never offered again on the way back.

The Kairos site header stays, for the wallet. There's no Download pill.

## 3. Visual system (Aurora × Dream)

### Scene
- The page always renders dark (a scoped `data-theme="dark"`): a deep navy-black sky, sparse faint stars, and a Kairos aurora glow along the bottom where Dream has its flower hill. The glow is soft blurred teal-to-blue ribbons drifting slowly, still under reduced motion.
- No photos.

### Type
- Questions are DM Sans semibold, about 42 px on desktop and 28–30 px on mobile, tightly tracked.
- Accent labels ("Your target", "Fixed rate") are Instrument Serif italic in mint, like Dream's "Price Level".
- Big numbers are DM Sans semibold with tabular figures. Space Mono is used only for tiny tick labels.

### Surfaces and colour
- Glass is a 4% white fill with an 8% white border at a 20–28 px radius. The current pill has a white outline and a soft glow.
- The cream CTA is a CSS custom-property token.
- Raw colour values are allowed only in one scoped token block (`styles/trade.css`), the way `globals.aurora.css` defines its tokens. Components use semantic classes and tokens.
- Up is mint (success/primary), Down is blue (secondary), and the needle is amber (warning).

### Motion
- `motion/react` (already a dependency) handles step transitions, the print animation and the toolbar.
- Pointer and touch drag, wheel and keyboard input work on both wheels and both rulers.
- Every animation respects `prefers-reduced-motion`.

### Mobile (375–390 px)
- The same flow. The sentence wraps to two lines.
- The wheels show five items, and the rulers run full-bleed.
- The direction cards stay side by side if they fit, otherwise they stack.
- The back and CTA bar sticks above the tab bar (`--app-bottom-inset`).
- No horizontal overflow.

## 4. Reuse (do not rebuild)
- **One buy path:** `hooks/useSwapOrder`, in total mode, with `onSubmitOutcome`.
- **Maths:** `utils/trade/payoff`.
- **Preview inputs:** `hooks/useSideQuote` (`previewInput`).
- **Data:** `hooks/trade/useTradeCatalogue` and `useTradeBalances`.
- **Flow helpers:** `utils/trade/{rateGroups,errors,ticketAction,urlState}`.
- **Components and analytics:** `ConnectGate`, `LocaleNumberInput`, `InfoTip`, and analytics `track`.
- **Port, don't drop:** the wiring in the current `components/trade/TradeOrder.tsx` and `TradeFlow.tsx`. That means the amount rule (no silent clamp), the frozen order while busy, the submit lock (queued or unconfirmed), outcome wording, the URL and draft state, and analytics.

## 5. Files
- `components/trade/ui/*`, the primitives: WheelPicker, ArcRuler, RollingNumber, SentencePills, StepDots, DirectionCard, PayoutSimulator, TicketPrinter, NightScene.
- `components/trade/steps/*`: Rate, Direction, Period, Level, Amount and Ticket.
- `components/trade/TradeFlow.tsx`.
- `styles/trade.css`.
- The v1 step components in `components/trade/` are replaced.

## 6. Acceptance
- **Screenshots** at 1440×900 and 390×844 against the mock chain: every step, the print sequence and the success state. Each is compared side by side with the Dream frames.
- **Page checks:** no horizontal scroll, one h1, and no console errors.
- **Numbers:** they match `payoff.ts` and `useSwapOrder`.
- **End to end:** the `scratchpad/e2e` approve → buy run passes on the new ticket.
- **Code checks:** tsc shows no new errors, lint and prettier are clean, the trade tests pass, and `next build` succeeds.
