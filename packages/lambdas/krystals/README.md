# krystals lambda

Every 6 hours: closes the finished 6-hour periods of Krystals Season 1, publishes the cumulative claim
tree to S3, and sets the root on `KrystalsDistributor`. The scoring rules live in
`packages/nextjs/utils/krystals/season1.ts` (21B cap, 2% head start, weekly budgets halving every 12
weeks, losers ×10); the plan is `tasks/plan-krystals-phased.md`, Phase 3.

## Safety

- **The lambda only posts roots.** Its KMS key is the distributor's `rootPoster`, which can call
  `setRoot` and nothing else; the key is used by nothing else, and only its dedicated role may sign
  with it. The distributor's owner is a separate human wallet: it pauses and unpauses claims,
  replaces the root poster, and hands ownership on in two steps.
- **Hard ceiling on-chain.** `maxTotalCumulative` is immutable: 21B less the KTK minted elsewhere,
  fixed at deploy. Whatever the key does, nothing can be minted through the distributor beyond it.
- **Checked before every root:**
  - every leaf is at or above the previously published tree;
  - the total is at or above the chain's total and under the max;
  - each period spends no more than its budget;
  - the tree's proofs all verify.
- **Writes are fail-closed** (`CONTRACT_WRITES_ENABLED`). Dev deploys as a dry run unless you enable writes.

## Idempotent

Run it as often as you like (`run.ts` header has the details):
- State lives in S3 and on-chain, never in the container.
- The head start and each closed period are written once, with a conditional put, and never recomputed.
- A period closes only after the indexer has passed it, plus a 10-minute lag.
- The tree file is uploaded before the root is set.
- The root is set only when it differs from the chain's.
- Reserved concurrency is 1, with no async retries.

`npm test` covers reruns, crash recovery, concurrent writes, indexer lag, the 10× loss boost, and the cap and monotonic guards.

## Base recipients for mainnet contract wallets

A mainnet contract wallet (a Safe, say) may not exist at its address on Base. The lambda checks
every account with mainnet-earned Krystals (Season 0 Points or Season 1 credits), even when that
address also holds KTK on Base (KTK can be minted to an address nobody controls there). Beta-only
wallets are not checked. A contract wallet without an entry in
`<env>/config/recipients.json` (`{ "0xmainnetWallet": "0xbaseRecipient" }`, or the wallet mapped to
itself when it does control that address on Base) is held out of the tree,
and a Slack alert names it. Its credits keep accumulating and land in full at the recipient once
mapped. Add entries; never change one: remapping a wallet that already has a leaf would lower it,
and the run refuses.

## One-time setup per environment (by a human)

1. **KMS key:** asymmetric, `ECC_SECG_P256K1`, `SIGN_VERIFY`, alias `alias/kairos-krystals-<env>`.
2. **Role**, one per environment, never shared: `./deploy/01-role.sh <env>` creates
   `kairos-lambda-krystals-role` for prod and `kairos-lambda-krystals-<env>-role` otherwise. It's the only
   principal that environment's key allows to `kms:Sign` (`./deploy/02-kms-key.sh <env>`). `deploy.sh` adds
   the inline permissions (that key, the env's bucket prefix, the env's secret) and refuses a role that
   carries another environment's.
3. **Bucket** for state and trees. Make only `<env>/trees/*` and `<env>/latest.json` publicly
   readable, with CORS `GET` from the app's origins.
4. **Distributor** on Base (Krystals live on Base only), with the key's address as root poster and a human
   wallet as owner:
   `KRYSTALS_DISTRIBUTOR_ROOT_POSTER=<kms address> KRYSTALS_DISTRIBUTOR_OWNER=<wallet> pnpm hardhat deploy --network base --deploy-scripts deploy/krystals --tags KrystalsDistributor`.
   Replacing a distributor: the KTK owner first retires the old one
   (`KRYSTALS_RETIRE=<old> … scripts/krystalsRetireDistributor.ts`), the secret's `KRYSTALS_DISTRIBUTOR`
   moves to the new address, and the env's `state/`, `trees/` and `latest.json` move to an archive
   prefix (the lambda refuses a head start built for another T0 or early share).
   Then the KTK owner calls `addApprovedMinter(<distributor>)`. It deploys paused: the owner calls
   `unpause()` once the first root has been checked.
5. **Secret** `kairos/lambda/krystals/<env>` (`./deploy/04-secret.sh <env> <t0> <insiders csv | none>`; the insider list is required, `none` writes an empty one; always Base),
   including `ETH_NODE_URL_MAINNET` for the contract-wallet check:
   `INDEXER_URL`, `ETH_NODE_URL_BASE`, `KRYSTALS_NETWORK` (`base`), `KRYSTALS_DISTRIBUTOR`,
   `KRYSTALS_T0`, `KRYSTALS_BUCKET`, `KMS_KRYSTALS_SIGNER_KEY_ID`, `KRYSTALS_INSIDERS`, `SLACK_WEBHOOK_URL`.
6. **Deploy:** `KMS_KRYSTALS_SIGNER_KEY_ID=alias/kairos-krystals-prod KRYSTALS_BUCKET=kairos-krystals ./deploy/deploy.sh prod`.
7. **App env:**
   - `NEXT_PUBLIC_KRYSTALS_TREE_URL=https://<bucket>.s3.amazonaws.com/<env>`;
   - run `generateTsAbis` so `deployedContracts` carries the distributor.
