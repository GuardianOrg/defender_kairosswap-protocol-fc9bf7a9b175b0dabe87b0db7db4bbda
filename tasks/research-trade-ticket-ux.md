# Research: the trade step in prediction products, and the Predict trade modal

Goal: get a first-time visitor from tapping Up/Down to a confirmed first trade as fast as possible, in a modal that
never scrolls. Desk research by a design agent, 2026-10-23. It drew on search results and help pages only, because
direct page fetches were blocked from the build container; "(3p)" marks third-party guides.

## What others do

| Product | Ticket | Payout and risk | Taps and friction | Worth copying |
|---|---|---|---|---|
| Polymarket | Buy Up / Buy Down with the price; amount in $; quick-add chips (+$1/+$5/+$10/+$100) | "To win $" line; fees not on the ticket | Side → amount → Trade → sign. A relayer pays gas; approvals are signed once at wallet setup | 1-Tap mode (3p): preset amounts that show the payout and fire on one tap |
| Kalshi | Yes/No; size in $ or contracts | Review step shows cost and max payout | Review → Submit. 1-tap send exists but is off by default | Dollar quick orders |
| Robinhood | Contract, Yes/No, quantity, immediate-or-cancel limit order | $1/$0 settlement; max profit = $1 − cost | The account is already funded | 15-minute crypto markets, $1 minimum |
| PancakeSwap Prediction | Enter UP/DOWN → commit amount, % buttons, slider | Payout multiplier on each side of the card; "can't change your position once entered" | Enable (one-time approval) → Confirm → wallet | The payout sits on the entry button |
| Hyperliquid HIP-4 | Outcome cards, Yes/No, implied % | Fully collateralised: what you pay is the most you can lose | Unified margin: no approval per market | Funds in place before the ticket |
| DraftKings / FanDuel | Tap the odds → slip with a stake box | Payout recalculates live as you type | One tap to place; limit errors in red under the stake box | Fix-it errors next to the input |
| Coinbase buy | Fiat amount; flip to the crypto amount | Fees folded into the quote | Preview → Buy | Total shown including fees |
| Uniswap | — | — | Approve and swap in one click via EIP-5792 batching on smart wallets | One wallet popup instead of two |

Sources: startpolymarket.com guides (3p), docs.polymarket.com/trading/gasless, help.kalshi.com (quick orders),
kalshi.com/pro/help/default-order-behaviors, robinhood.com event-contracts support, docs.pancakeswap.finance prediction
guide, Dwellir and Chainstack on HIP-4, fanduel.com and sportsbook.draftkings.com guides, help.coinbase.com,
blog.uniswap.org/smart-wallets-are-live.

## What matters most for a first trade

1. The amount is pre-filled and set by chips, so the button works the moment the ticket opens.
2. The money outcome sits next to the stake and updates live.
3. One main button that names the action and the amount.
4. Fees and mechanics are kept out of the ticket; figures are after fees, with the detail one tap away.
5. Setup (approval, network, funding) is off the trade path, or merged into one tap.
6. Errors appear next to the input and can be fixed there; no dead buttons.
7. The choice is made on the card, so the ticket only confirms it.
8. One plain risk sentence at the point of confirming.

## Element ranking and what shipped (modal)

| Element | Priority | Done |
|---|---|---|
| Action button | P0 | In the modal's pinned footer. "Approve & buy Up ↑" runs the approval, then the trade, in one tap (the approval waits until it is mined and the allowance reads back; a wallet that only queues it, like a Safe, needs a second tap). "Buy Up ↑ · $10" once approved. A step line shows "① Approve USDC (one time) › ② Buy" when needed |
| Amount, $10 default | P0 | "Amount" box with a $ prefix, balance on the right once connected, figure at 30px |
| Position and leverage | P0 | Fixed-height line under the amount: "≈ $96.8K position", plus the leverage tag |
| APR if the rate holds | P0 | Centred: 44px APR with "APR if the rate holds" under it, then two columns, the flat return ("+4.8% +$0.48", "Return in 5h 54m") and the spread ("+74.0 bp", "Spread vs 4.72% break-even") |
| Most you can lose | P0 | Beside Max profit in one panel; the worst fill the slippage allows, so it is never understated |
| Market and side | P0 | In the modal's own title row, beside the close button |
| Quick-amount chips | P1 | $5 / $10 / $25 / $50; a chip bigger than the book can fill is disabled |
| Max profit | P1 | Left of the panel |
| Notices (close all, own orders cancelled, partial fill, cap) | P1–P2 | One slot; the most important wins |
| Deposit line | P2 | One line; its height is held so nothing shifts |
| Rates, taker fee, break-even, slippage, how it works | P3 | Dropped from the modal (2026-10-23): no evidence a details view helps a first trade, and the break-even and spread already sit under the APR |

Fit, measured with Playwright from 375×600 to 430×932 (phone sheets) and at 1440×900: no scrolling, and the button is
always on screen. On a phone under 680px tall the sheet takes the full height and shares the spare room out between
the groups; on a taller phone it is as tall as its content, with the button 1.5rem under the form, so there is no
empty band above the button.

## Not done yet (proposals)

- **Batched approve and trade (EIP-5792):** one wallet popup on smart wallets (`wagmi/experimental` `useSendCalls`).
- **Gas check:** "Needs a little ETH on Base for gas". The modal doesn't check this today.
- **One-tap fixes on blocked buttons:** "Not enough USDC · Use 7.40", "Minimum 12 USDC · Use 12".
- **Max chip:** the smallest of wallet balance, book depth and deposit room, net of the slippage buffer.
- **Remember the amount:** keep the last amount for the second trade.
- **Card changes:**
  - make each grid-card side panel the button, as the hero's are;
  - add "· most you can lose 10 USDC" to the footnote;
  - load the quote, balance and allowance in the background while the card is on screen, so the sheet opens ready.
- **Needs a real wallet to verify:** that the sheet stays open, amount intact, through Connect and the Terms step.
