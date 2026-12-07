# Order book market maker on Fargate

One always-on Fargate task running the market maker on the **real-USDC books** on Base. It is controlled
from a Google Sheet, one tab per market plus `default` (template: `sheet-template/`, a CSV per tab), and signs with its own KMS key, which nothing else
can sign with.

A standalone Node service (plain ethers, no Hardhat): `src/main.ts` reads its configuration from the
environment and runs the maker in `src/maker.ts`, with the strategy in `src/strategy.ts`, the sheet's
controls in `src/sheet.ts`, and the KMS signer in `src/kmsSigner.ts`. The books' addresses and ABIs come
from their committed records in `packages/hardhat/deployments/base`. packages/hardhat's `orderbook-make`
task runs the same code by hand for testing (a local fork, the kUSD books).

```sh
pnpm maker:check-types && pnpm maker:test && pnpm maker:build       # from the repo root
ETH_NODE_URL_BASE=... ORDERBOOK_MAKER_SHEET_URL=... ORDERBOOK_MAKER_DRY_RUN=1 \
  ORDERBOOK_MAKER_ACCOUNT=0x... node dist/main.js                    # what it would do, sending nothing
```

| Piece | Name |
|---|---|
| Signing key | `alias/kairos-orderbook-maker-prod` (secp256k1). Only the task role may `kms:Sign` |
| Task role / execution role | `kairos-orderbook-maker-prod-task` / `kairos-orderbook-maker-prod-execution` |
| Secret | `kairos/orderbook-maker/prod`: `ETH_NODE_URL_BASE`, `ORDERBOOK_MAKER_SHEET_URL`, `ORDERBOOK_MAKER_SLACK_WEBHOOK_URL` |
| Image | ECR `kairos-orderbook-maker`, tag `maker-<commit>` (immutable) |
| Service | cluster `kairos-orderbook-maker`, service `kairos-orderbook-maker-prod`, one task |
| Logs | `/ecs/kairos-orderbook-maker` |
| CI | `.github/workflows/orderbook-maker-deploy.yml`: merges to main redeploy it |

## Setting it up (once, from this folder: `packages/orderbook-maker`)

```sh
./01-roles.sh prod
./02-kms-key.sh prod                    # prints the bot's address
./03-secret.sh prod "<sheet link>" "<Slack webhook>"
./04-infra.sh
./deploy.sh prod                        # builds, pushes, creates the service
./05-ci.sh prod                         # merges to main redeploy from now on
```

Before turning it on, send the printed address Base ETH for gas and USDC for collateral. About
`collateralBudget × (1 + depositBuffer)` per book per series is enough, since it rolls each ended series into
the next. The bot refuses to trade from a key that owns a book.

## Running it

- **The sheet:** one tab per market, named `default`, `aave`, `compound`, `aave7d`, `compound7d`, `funding`,
  `ethfunding`, each with a `setting, value, notes` header (`sheet-template/`). Other tabs are ignored, so an old tab
  can stay as a record. The bot reads the whole workbook from the same link. A market tab that doesn't parse halts that market
  alone; a `default` tab that doesn't parse leaves the last good read in force, as an unreadable sheet does.
- **A book trades only once the sheet says so:** each book needs its own `<book> halt FALSE` row. A book with no
  halt row is halted (logged as "no halt row in the sheet"), so a book added to `ORDERBOOK_MAKER_BOOKS` stays put
  until you add its row. A book whose settings in the sheet don't validate (e.g. `collateralBudget 0`) is halted on
  its own, with an alert unless its halt row already stops it; the other books carry on, and it resumes once the
  sheet is fixed.
- **Start / pause:** set `default halt` in the sheet to FALSE / TRUE. The bot reads the sheet every 2s
  on its own timer, so a halt cancels its quotes within seconds (1.2s in a fork test), once any pass
  already in flight finishes. It stays running and keeps reading the sheet.
- **Settings:** edit the sheet. They apply within seconds too, with the normal sheet link
  (`…/d/<id>/edit`, shared as "Anyone with the link can view"). A "Publish to web" link
  (`…/d/e/…/pub?output=csv`) lags by up to about 5 minutes: don't use one.
- **Dead man's switch:** if the sheet can't be read for `staleMinutes`, it halts.
- **Slack** (`src/notify.ts`). Alerts, each sent again hourly while it lasts and once when it clears:
  - errors: a book's passes failing 3 in a row (its quotes are then cancelled), quotes that could not be
    cancelled, the sheet unread long enough to halt every book, the bot stopping on an error;
  - warnings: a failed top-up or roll, the sheet failing to read, the wallet under 0.01 ETH or 100 USDC
    (checked every minute), a book not quoting for 30 min for want of an input (the feed, the forecast),
    a series' loss past maxDailyLoss (reducing only), a position at 80% of maxPosition (clears under 70%),
    a series still unable to finalize 4h after it ended.

  Notices: each start with the wallet's balances, halts set or cleared and strategies applied from the
  sheet, an hourly digest of fills, and a daily summary (13:00 UTC) of each book's open series, last day
  and wallet.
- **Logs:** `aws logs tail /ecs/kairos-orderbook-maker --follow --profile kairos --region us-east-1`
- **Stop it entirely:** `aws ecs update-service --cluster kairos-orderbook-maker --service
  kairos-orderbook-maker-prod --desired-count 0 --profile kairos --region us-east-1` (halt first so
  its quotes are cancelled; otherwise they lapse within `quoteLifetimeMinutes`).
- **Changing the sheet link or Slack webhook:** `./03-secret.sh prod "<new link>" ["<new webhook>"]`, then
  `./deploy.sh prod`.
