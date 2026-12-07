#!/usr/bin/env bash
# Horizon Quest, end to end: final calc with the raffle → deploy QuestPrizes on Ethereum → winners' tree →
# fund the contract and set its root. Safe to rerun: the deploy, the transfer and setRoot each skip once done.
#
#   ./packages/nextjs/scripts/questHorizonFinal.sh
#
# Inputs in $DIR (default ~/horizon-final): entries.json (export:raffle-entrants) and exclude.json.
# The deployer key's password is asked for twice (deploy, then fund + setRoot).
set -euo pipefail

DIR=${DIR:-$HOME/horizon-final}
FUND_USD=${FUND_USD:-1000}
export NEXT_PUBLIC_QUEST_START=1792166400 # Fri Oct 16 2026 16:00 UTC
export NEXT_PUBLIC_QUEST_END=1793376000   # Fri Oct 30 2026 16:00 UTC
# The raffle's seed: the first Ethereum block after the quest ended (its last block is 26306626), unknowable
# while the quest ran and checkable by anyone after.
SEED_BLOCK=26306627

ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
NEXTJS=$ROOT/packages/nextjs
HARDHAT=$ROOT/packages/hardhat
PRIZES_FILE=$NEXTJS/public/quests/horizon-prizes.json

for f in entries.json exclude.json; do
  [ -f "$DIR/$f" ] || { echo "Missing $DIR/$f"; exit 1; }
done

echo "== 1/4 Final calc (raffle seed block $SEED_BLOCK)"
(cd "$NEXTJS" && pnpm -s competition --final \
  --exclude "$DIR/exclude.json" \
  --raffle-entries "$DIR/entries.json" --raffle-seed-block "$SEED_BLOCK" \
  --out "$DIR/results")
echo
cat "$DIR/results/awards.csv"
echo
read -r -p "Pay these winners from a new QuestPrizes on Ethereum, funded with \$$FUND_USD? [y/N] " ok
[ "$ok" = "y" ] || { echo "Stopped before anything on-chain."; exit 1; }

echo "== 2/4 Deploy QuestPrizes"
if [ -f "$HARDHAT/deployments/mainnet/QuestPrizes.json" ]; then
  echo "Already deployed; skipping"
else
  (cd "$HARDHAT" && pnpm deploy:quest-prizes)
fi
CONTRACT=$(node -p "require('$HARDHAT/deployments/mainnet/QuestPrizes.json').address")
echo "QuestPrizes: $CONTRACT"

echo "== 3/4 Winners' tree"
(cd "$NEXTJS" && pnpm -s quest:prizes-tree --results "$DIR/results" --contract "$CONTRACT" --out "$PRIZES_FILE")

echo "== 4/4 Fund \$$FUND_USD and setRoot"
(cd "$HARDHAT" && QUEST_PRIZES_FILE="$PRIZES_FILE" QUEST_PRIZES_FUND_USD="$FUND_USD" TS_NODE_TRANSPILE_ONLY=1 \
  pnpm run deploy run scripts/questPrizesFund.ts --network mainnet)

echo
echo "Done. Ship it: commit $PRIZES_FILE, packages/hardhat/deployments/mainnet/QuestPrizes.json and"
echo "packages/nextjs/contracts/deployedContracts.ts, then merge. Winners see the claim sheet once the app deploys."
