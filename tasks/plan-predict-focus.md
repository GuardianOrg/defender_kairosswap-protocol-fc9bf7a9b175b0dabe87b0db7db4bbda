# Plan: refocus the site on Predict

The site offers too many products with no clear lead. Predict (Up/Down on today's lending rate, on the order books)
becomes the front door; the other products keep their pages and homepage sections.

## Decisions (founder, 2026-10-22)

- **Card headline figure:** the return on the money put in if the rate holds where it is until the series ends, at
  the modal's default size (10 USDC Total Required). The APR sits on a small line under it. Green when positive,
  muted grey otherwise (no red).
- **Copy:** the ban in `plan-homepage-use-cases.md` §9 stays everywhere: no "bet", "odds", "win", "prediction
  market". The cards' "wins if it averages above" becomes "profits if it averages above".
- **Swaps 101 / Get Started rename:** skipped. Get Started stays as it is in the header and the footer.
- **Order modal default:** Total Required, 10 USDC (or the minimum order's cost when that is more, or the book's
  depth when that is less).

## Work

1. **Main menu** (`components/Header.tsx`): Get Started, Predict Rates, Earn, Borrow Fixed, Carry, Leaderboard 🏆.
   Markets, Order Book and Portfolio leave the header (Portfolio keeps its own button beside Connect and its mobile
   tab). The footer's Product column keeps Markets, Order Book and Portfolio so they stay reachable.
2. **Shared Predict card** (`components/predict/`): the order book card, its Up/Down panels and its trade modal move
   out of `app/orderbook/predict/_components/PredictBooks.tsx`. Each panel: side label, return if the rate holds
   (big), APR, "profits if it averages above/below X%" (the break-even at the reference size), "Spread now ±bp".
   The bid/ask spread row is dropped (it clashed with "Spread now"). A `hero` variant for the homepage. A hook picks
   the book and side with the highest return.
3. **Order modal** (`PredictOrder.tsx`): opens on Total Required at 10 USDC; still opens on Position Size, set to
   close it all, when the account holds the other side.
4. **/predict toggle:** "1 day | All markets", default 1 day (the order book cards). All adds the main protocol's
   prediction cards at every term, with a note that longer terms start below break-even and suit experienced
   traders. Kept in the URL as `?view=all`.
5. **Homepage hero:** H1 "Which way are rates going?", a subheading on calling rate moves, the hero card of the
   highest-return market as the main CTA (Up/Down opens the trade modal on the homepage), "See every market" to
   /predict. The Swap Now button and the three tiles go; the pill, Alliance badge, "Just want yield?" link and the
   trust block stay. Metadata moves to Predict. `/` tolerates a wallet on the order book's chain
   (`isOrderBookPath`), so a homepage trade isn't switched back mid-flow. With the order book off, the hero shows a
   plain CTA to /predict instead of the card.

## Verification

`pnpm next:lint`, `pnpm next:check-types`, `pnpm next:build`; screenshots of `/`, `/predict` (both views) and the
modal at phone and desktop widths.

## Review (2026-10-22)

Done on `claude/modest-curie-5eertv`, as planned, with these specifics:

- Mobile: Predict replaces Markets as the first tab; Markets and Order Book move to the More sheet.
- Card return: `components/predict/predictQuote.ts`, priced exactly as the modal prices a new 10 USDC position
  (`pnpm test:predict` checks it against the same position settled directly). The homepage card, the /predict cards
  and the modal agree.
- Hero: loads every book hidden, shows a skeleton, then the best book (or the first after 6 s) and keeps it for the
  visit. Below `lg` the card drops its blur, per the Safari note in globals.landing.css.
- Not deleted: `components/landing/HeroUseCaseTile.tsx` and `HERO_TILES` in `useCases.ts` are now unused (the hero no
  longer has the three tiles). Remove them once confirmed.
- Checks: eslint and prettier clean, `next build` passes, screenshots of `/`, `/predict` and the modal at 1440px and
  390px, dark and light, against a local stub of the order book (no RPC reachable from the build container).

### Follow-ups (2026-10-23)

- Cards lead with the APR; the flat return sits under it with the time left ("+3.0% in 6h 12m").
- Phones (below md) get the cards as a stack to swipe through (`components/predict/SwipeDeck.tsx`): left for the
  next market, right for the previous, round with no end; Up/Down still opens the trade. On /predict it holds today's
  order book cards; on the homepage every book, opening on the best. The All markets view's protocol cards stay a list.
- The trade modal takes a size in USDC only (Total Required): no position-size entry, no ⇄, no slider. An exact
  "Close all" stays for an account holding the other side. Max profit, Effective leverage (a highlighted card) and
  Current Spread lead; Position size, the rates, Taker Fee and Break-even follow in small print.

### Follow-ups (2026-10-23, later)

- **The trade modal's amount reaches the whole book.** One take fills at most 32 orders, so one transaction now
  batches up to 4 takes (`MAX_TAKES`, `previewTakes` in `components/predict/predictQuote.ts`), each from where the
  last stopped: 128 orders.
  - Gas, measured on solc 0.8.34 with the repo's settings, every fill a different maker at a different price: 2.54M for
    32 fills, 9.67M for 128. That is inside the 16.77M per-transaction cap (EIP-7825), with room for the deposit and
    the expired-order clean-up.
  - The cap is what all of it costs; typing past it buys all of it, to the last unit. APR, return, spread, break-even,
    position, leverage, max profit and most you can lose all follow the amount. The series' open-interest cap is left
    to the contract: a fill from a maker closing their own position doesn't add to open interest, and only the makers'
    positions, which the app doesn't read, would tell.
  - A shared-input fix came with it: `LocaleNumberInput` now shows a clamped value even when the clamp lands on the
    value already held (typing past the cap twice used to leave the typed number on screen).
- **"1 day | All markets" is hidden** (`LONGER_TERMS` in `PredictBooks.tsx`). The longer-term markets are the main
  protocol's, on mainnet: priced on 1% of liquidity over a full term, traded through `OrderWidget`, and read through
  hooks that follow the app's single target network. Showing them as the same cards needs a $10 quote for them, a
  matching trade form, and a `chainId` through those hooks. Network switching itself is fine in production (mainnet
  only), where writes prompt the switch and nothing switches back.

### Follow-ups (2026-10-23, nav)

- **Three products in the nav: Predict, Hedge, Earn.** The header reads Get Started · Predict Rates · Hedge · Earn ·
  Leaderboard 🏆.
  - Hedge is the pool markets page (`/markets`), renamed so it reads as a different use from Predict: locking a rate
    rather than calling one. Its desktop page keeps the Fixed Rate DeFi Loans banner; on a phone, where the banner is
    hidden, a one-line link to `/borrow` takes its place, and the page's title reads Hedge.
  - Borrow Fixed and Carry leave the nav for the footer (Borrowing and Product columns) and the phone's More sheet.
    Both ask more of a newcomer: a loan plus a swap.
  - Phone tabs: Predict, Hedge, Earn, Portfolio, More. Hedge takes Borrow's place.
- **Predict defaults to the cards; the order book is "Pro mode"**, a button under the page's heading, in place of the
  "Open the order book" line under the cards.
- **The homepage card is "Best current spread"** (was "Best return now"), and it now picks the market by spread too:
  how far the rate now sits past a side's break-even. Return also scales with each book's leverage, so the two can
  pick differently. On a phone the label takes its own line above the market's name.
