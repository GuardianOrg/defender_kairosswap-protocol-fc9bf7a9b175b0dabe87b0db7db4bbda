# Order book market maker: runbook

`orderbook-make` quotes a two-sided ladder on the rate order books around a forecast of the rate each fill
will settle on. It keeps a collateral budget in use, leans against its own position, and stops adding risk
once a day's loss passes a limit. The bot is the standalone service in `packages/orderbook-maker`
(`src/maker.ts`, settings in `src/strategy.ts`), which runs in production on Fargate
(`packages/orderbook-maker/README.md`). This runbook covers running it by hand for testing through the
`orderbook-make` task (`tasks/rateOrderBookMaker.ts`), and the forecast backtest
(`tasks/rateOrderBookBacktest.ts`).

All commands run from `packages/hardhat`.

## Before you start

- **The books are deployed and a series is open.** On Base the keeper opens each daily series within 15
  minutes of 00:00 UTC. On a fork, run the local setup (see `scripts/rateOrderBookLocalSetup.ts`), with
  `NO_LADDER=1` to leave the book empty so the bot's quotes are the only liquidity. The bot opens a
  series itself when it can.
- **The wallet.**
  - On `localhost` the bot trades as an impersonated address of its own (or `--account`) and funds
    itself from Aave's USDC.
  - On any other network it trades as **the first signer configured for that network**. Today that's the
    deployer key, so give it a dedicated key before real money is involved.
  - On Base it mints kUSD (the books' test token) whenever it runs short.
  - With real USDC it can only deposit what the wallet holds: fund it with the budget plus about 50–100%
    for drift and the gap between series.
- **The forecast and σ are current.** The defaults come from 90-day backtests ending 2026-10-17 (funding)
  and 2026-10-29 (Aave, Compound). See
  [Updating the forecast and σ](#updating-the-forecast-and-σ).

## Run it

```sh
# What it would quote on every deployed book, without sending anything
npx hardhat orderbook-make --dry-run --once --network localhost

# Live, every deployed book, with settings you can edit while it runs
npx hardhat orderbook-make --strategy strategy.json --network base

# One book only
npx hardhat orderbook-make --book compound --strategy strategy.json --network base
```

| Flag | Default | Notes |
|---|---|---|
| `--book` | every deployed book | `aave`, `compound` or `funding` |
| `--strategy` | none | JSON overrides, re-read when the file changes |
| `--interval` | 10 | Seconds between passes |
| `--dry-run` | off | Prints the plan and sends nothing; plans as if the deposit had been made |
| `--once` | off | One pass, then exit |
| `--take-every` | 20 | Test taker: average seconds between random takes (0 turns it off). Needs a second signer, so it never runs on Base with one key |
| `--fill-from` | your wallet on `localhost`, otherwise none | Test aid: fills these accounts' resting orders within `--fill-within` bp. These takes sit **outside** the budget and limits |

## Settings

Defaults live in `packages/orderbook-maker/src/strategy.ts`, as `DEFAULT_STRATEGY` plus per-book `BOOK_STRATEGY`. A
`--strategy` file overrides them. A book's own entry wins over `"default"`:

```json
{
  "default": { "maxDailyLoss": 10 },
  "aave": { "collateralBudget": 60 },
  "compound": { "collateralBudget": 40 }
}
```

| Setting | Default | What it does |
|---|---|---|
| `collateralBudget` | aave 60, compound 40, funding 50 USDC | Margin the position and quotes may use per series. Each side's quotes get the budget left at that side's end of the band after the position |
| `depositBuffer` | 0.25 | Deposit kept at budget × (1 + this). If the deposit falls short, the budget shrinks to fit |
| `ladder` | 0σ×1, 0.1σ×2, 0.2σ×3, 0.3σ×4, 0.4σ×5, 0.5σ×6 | Levels per side, nearest first: edge from the forecast in σ (0 is the nearest tick), and weight (share of the side's budget) |
| `forecast` | `{ twar1h: 0.5, twar24h: 0.5 }`; funding `{ twar24h: 1 }` | Weights over `spot`, `twar1h`, `twar6h`, `twar24h` and `twar7d`, summing to 1 |
| `sigma` | per book, from the backtest | Typical miss (bp per year) by hours left in the series |
| `maxPosition` | 5,000,000 USDC | The side that adds to the position is quoted only up to this. When a side's ladder adds up to more, every level shrinks by the same factor, so the ladder keeps its shape |
| `lean` | 1 | How far the ladder slides at `maxPosition`, in σ, toward the side that reduces the position. Levels pushed past the forecast are capped at the position's size, shrunk in proportion |
| `maxDailyLoss` | 15 USDC | Past this, marked at the forecast, the bot quotes only the reducing side, up to the position's size |
| `requoteTicks` / `requoteMinutes` | 2 / 15 | Re-quote when the centre moves this far, or this often (block time). It also re-quotes after any fill |
| `quoteLifetimeMinutes` | 30 | Each quote's `goodTill`. If the bot stops, its quotes stop filling within this long. Must be at least 16 and longer than `requoteMinutes` |

Priority, highest first: `maxDailyLoss`, then `maxPosition`, then the budget.

### Changing settings while it runs

Edit and save the `--strategy` file. On the next pass the bot logs one of these:

```
aave: strategy reloaded: forecast 0.5×twar1h + 0.5×twar24h; budget 30 USDC (deposit +25%), ladder ...
```

and re-quotes on the new settings. Or, if the file doesn't load or validate:

```
aave: strategy.json not applied (aave strategy forecast: weights must sum to 1, got 1.2); keeping the current strategy
```

The bot then keeps running on the last good settings. Nothing checks whether a valid value is a sensible
one: 600 instead of 60 applies. With real USDC, the wallet's balance is the hard cap on what it can put at
risk.

### From a Google Sheet, with a halt switch

`--sheet <link>` (instead of `--strategy`) reads the settings from a Google Sheet on every pass (every
`--interval`, 10s by default), so an edit applies within a pass. Share the sheet as **Anyone with the link
can view** and pass its normal link; the bot reads the whole workbook's live export and finds its tabs by
name. Don't use "Publish to web": Google refreshes that copy only about every 5 minutes. The link is readable by
anyone who has it, so keep it among the team.

```sh
npx hardhat orderbook-make --sheet "https://docs.google.com/spreadsheets/d/<id>/edit" --network base
```

One tab per entry, named `default` or a book (`aave`, `compound`, `aave7d`, `compound7d`, `funding`), each with a
`setting, value` header row (further columns, like notes, are ignored; other tabs are ignored too). Template:
`packages/orderbook-maker/sheet-template/`, a CSV per tab.

| tab      | setting          | value | notes                                         |
|----------|------------------|-------|-----------------------------------------------|
| default  | halt             | FALSE | TRUE: cancel every book's quotes and pause    |
| default  | staleMinutes     | 10    | halt if the sheet can't be read for this long |
| default  | maxDailyLoss     | 15    | any setting in the table above                |
| default  | ladder.0         | 1     | ladder weight, by edge in σ                   |
| aave     | halt             | FALSE | every book needs its own; no row halts it     |
| aave     | collateralBudget | 60    | a book's tab wins over default                |
| aave     | forecast.twar1h  | 0.5   | forecast weights, by input                    |
| compound | halt             | FALSE |                                               |
| compound | sigma.6          | 65    | σ (bp/yr) by hours left                       |

A book's tab that doesn't parse, or settings that don't validate, halt that book alone; a `default` tab that
doesn't parse halts every book. Any URL that isn't a Google Sheets link (a local file server) is read as one CSV
of `book, setting, value` rows.

Rows of `forecast.*`, `sigma.*` or `ladder.*` replace that whole list for the entry; settings left out
keep their defaults.

**Halting.** Set `halt` to TRUE (for `default` or a book). On its next pass the bot cancels its resting
quotes and stops quoting and taking on that book, but keeps reading the sheet; set it back to FALSE and
it re-quotes:

```
compound: halted in the sheet: cancelling its quotes and pausing
compound: cancelled 12 quotes (halted in the sheet)
compound: resumed (halted in the sheet no longer)
```

**The dead man's switch.** A sheet that can't be read (unshared, deleted, Google down) or that fails to
parse or validate is logged and ignored: the bot keeps the last good settings. Once it has gone
`staleMinutes` without a good read, it halts every book the same way, and resumes on the next good read.
The bot only starts if the sheet reads and validates.

## Reading the log

These lines are from a fork run.

**Start-up.** One line per book with its settings:

```
aave: forecast 0.5×twar1h + 0.5×twar24h; budget 60 USDC (deposit +25%), ladder 0σ×1, 0.1σ×2, 0.2σ×3, 0.3σ×4, 0.4σ×5, 0.5σ×6; max position 5,000,000 USDC, lean 1σ, max daily loss 15 USDC, quotes good for 30 min
```

**Each re-quote.** For example:

```
aave: forecast 5.607% (σ 11.4 bp), centre 5.587%; position pays fixed on 348,279 USDC, today +$0.01; budget for bids 55 USDC, asks 65 USDC; bids 5.585%–5.530%, asks 5.600%–5.705%
```

- **forecast** is the rate it expects fills to settle on. **σ** is the typical miss for the time left.
  The series settles inside its band, so once the rate has run hot or cold the rest of the series can
  only pay so much. Near a limit the bot quotes and marks at the average settlement instead: the
  forecast's spread of outcomes, each held inside the band. With the forecast at the limit that is about
  0.4σ inside it, and the line reads `forecast 8.860%, 8.473% on average inside the band`. Quoting at the
  limit itself would risk the whole band for no edge.
- **centre** is where the ladder sits: the forecast, slid by the lean. Here the bot pays fixed, so the
  centre is below the forecast and its inside ask (5.600%) is below it too. That's an unprofitable level
  on the side that flattens the position.
- **position** and **today** show the series' position and its value marked at the forecast.
- **budget for bids / asks** shows what each side's quotes may lock. The position shifts it: 55/65 here,
  against 60/60 when flat.

**Each fill of its quotes:**

```
aave: filled receive fixed on 377,700 USDC at 5.600%: edge -0.70 bp as quoted, -0.70 bp now
```

**Quiet passes** print nothing. A single `quoting around 5.587%` means nothing needed to change.

## The fill log

Every fill of the bot's quotes is appended to `cache/orderbook-make/<book>-fills.jsonl`:

| Field | Meaning |
|---|---|
| `side`, `rate`, `notional` | What filled |
| `hoursLeft`, `sigmaBp` | Time left in the series, and σ then |
| `forecastQuoted`, `forecastNow` | The forecast when the ladder was quoted, and when the fill was logged |
| `edgeQuotedBp` | The edge it meant to earn. Positive is in its favour |
| `edgeNowBp` | The edge against the latest forecast. Consistently below `edgeQuotedBp` means takers fill after the rate moves: that gap is what being picked off costs |

Average edge and total notional so far:

```sh
jq -s '{fills: length, notional: (map(.notional) | add), avgEdgeQuoted: (map(.edgeQuotedBp) | add / length), avgEdgeNow: (map(.edgeNowBp) | add / length)}' cache/orderbook-make/aave-fills.jsonl
```

## The report

`orderbook-make-report` prints, for each book, the bot's position, its resting orders, its collateral,
the open series' P&L, and what each past series made. It only reads, so it's safe to run while the bot
runs, on a fork or on Base.

```sh
npx hardhat orderbook-make-report --network localhost
npx hardhat orderbook-make-report --watch --network base   # again every minute
```

| Flag | Default | Notes |
|---|---|---|
| `--account` | the bot's own on `localhost`, otherwise the first signer | The address to report on |
| `--strategy` | none | The bot's strategy file, so the forecast it marks at matches the bot's |
| `--days` | 7 | How far back to read past series |
| `--watch` / `--interval` | off / 60 | Print again every this many seconds |

- **P&L at the forecast** is what the position is worth at expiry if the rate runs at the forecast from
  here, plus fees and rebates. **Settles between** is its range across the band.
- **Past series** come from the book's deposit, withdrawal and claim events: payout less what went in. A
  series that ended but isn't claimed is valued at its settlement index.
- **Fills** summarise the fill log for the open series, and **all fills** every fill it has logged. The
  log exists only on the machine the bot runs on.

## Stopping

- **Ctrl-C.** The bot stops sending. Its quotes stay on the book until their `goodTill`, at most
  `quoteLifetimeMinutes` (30) later, and then stop filling.
- **Pulling the quotes at once.** With `--sheet`, set `halt` to TRUE: the bot cancels them on its next
  pass. Otherwise there's no cancel task yet. Cancel the bot's orders from its wallet with
  the book's `cancel(orderIds)`, for example from the app's Open orders card if the key is in a browser
  wallet.
- **Getting the money out.** Free collateral in a live series comes out through the book's `withdraw`
  (there's no task for it yet). Ended series: `npx hardhat orderbook-claim --book aave --network base`. While
  the bot runs, it rolls each ended series into the next one itself.

## Updating the forecast and σ

```sh
npx hardhat orderbook-backtest --book aave --network base
npx hardhat orderbook-backtest --book compound --forecast '{"spot":0.3,"twar24h":0.7}' --network base
npx hardhat orderbook-backtest --book funding --days 180
```

- **Network needed.** Aave and Compound read Base's history from an archive RPC (`ETH_NODE_URL_BASE`).
  The funding book reads Hyperliquid's public API on any network.
- **Caching.** Samples are cached under `cache/orderbook-backtest/`, so a rerun only fetches new hours.
- **Applying a result.** The best model by RMSE, and any `--forecast` you pass, end with paste-ready lines
  such as `strategy: forecast: {...}, sigma: [...]`. Put them in `BOOK_STRATEGY` or a strategy file. σ
  only means something for the forecast it was measured with, so change the two together.
- **Lending books.** Bias was within noise on both. Don't build a side preference in without a much
  longer sample.

## Shutting down or upgrading a book

1. **Upgrading.** Deploy the new book at least 12 hours ahead: its first series needs a band checkpoint
   12–48 hours old.
2. **Pause in the daily gap,** between 23:45 UTC (trading cutoff) and 00:00 UTC. Call `pause()` as the
   owner.
   - Paused: new series, trading, deposits and rolling.
   - Still working: settlement, claims to wallets, withdrawals and cancels.
   - Pausing in the gap cuts no live series short.
3. **Stop the bot on that book.** Restart it with `--book` set to the others. Its roll step uses
   `claimInto`, which a paused book refuses, so it would fail on every pass there. Claim the bot's last
   series with `orderbook-claim`.
4. **Retire it in the app.** Mark the book `retired` in `packages/nextjs/utils/orderBooks.ts`. The page
   then shows it as withdraw-only.

## Troubleshooting

| Message | Meaning | What to do |
|---|---|---|
| `trading closed until the next series opens` | Inside the 15-minute cutoff, or the daily gap | Nothing: it resumes when the next series opens |
| `series … cannot open yet (NoBandCheckpoint)` | The book needs a checkpoint 12–48 hours old | Wait. A new book's first series opens about 12 hours after its first `poke()` |
| `series … cannot open yet (EnforcedPause)` | The book is paused | Stop the bot on that book (see above) |
| `waiting for the feed to report this hour` | Funding book: the hour's funding isn't reported yet | Nothing |
| `forecasting without twar24h (unreadable here), the other inputs reweighted` | A past index couldn't be read, for example an RPC without archive history | Use an archive RPC. Meanwhile the forecast rests on the remaining inputs |
| `no forecast input could be read` | Nothing readable | Check the RPC |
| `(past maxDailyLoss: reducing only)` | The day's marked loss passed `maxDailyLoss` | Intended. It clears at the next series. Raise the limit only deliberately |
| `maker: … depositing what the wallet holds` | The wallet can't cover the deposit | Fund the wallet. Meanwhile the budget is smaller |
| `series … is waiting to finalize` | The ended series can't be finalized yet, so it can't roll | Nothing: it rolls once the series settles |
| `skipping a … take (over --max-take)` | Test aid: a `--fill-from` target is larger than `--max-take` | Raise `--max-take` or ignore |
| `… not applied (…)` | The strategy file failed to load or validate | Fix the file. The bot keeps the last good settings |
