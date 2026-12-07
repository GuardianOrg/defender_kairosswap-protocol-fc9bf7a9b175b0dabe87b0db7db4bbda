#!/usr/bin/env bash
#
# publish.sh — regenerate the audit export and push the refreshed snapshot to kairos-v1.
# Run via `pnpm bounty:publish` from packages/hardhat.
#
# The export refuses a dirty monorepo tree (provenance) — commit/stash first, or run
# `pnpm bounty:export -- --allow-dirty` by hand for a throwaway build.
#
set -euo pipefail

HARDHAT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$HARDHAT_DIR"

# 1. regenerate the export (writes ../bounty, which is its own git repo pointed at kairos-v1)
TS_NODE_TRANSPILE_ONLY=1 npx ts-node bounty/exportBounty.ts

# 2. commit + push the refreshed snapshot, if anything changed
OUT="$(cd "$HARDHAT_DIR/../bounty" && pwd)"
REMOTE_URL="git@github.com:kairosswap/kairos-v1.git"

# The export dir is its own git repo, gitignored in the monorepo — so a fresh checkout or
# worktree regenerates the files but has no repo here. Note `rev-parse --is-inside-work-tree`
# can't detect that (it walks up and finds the MONOREPO, whose gitignore then swallows `add -A`
# into a silent "nothing to push"). Instead compare toplevels, and bootstrap automatically:
# init, point origin at kairos-v1, and attach the published history beneath the fresh export.
if [ "$(git -C "$OUT" rev-parse --show-toplevel 2>/dev/null)" != "$OUT" ]; then
  echo "bounty:publish — $OUT has no git repo (fresh checkout/worktree); attaching $REMOTE_URL"
  git -C "$OUT" init -b main
  git -C "$OUT" remote add origin "$REMOTE_URL"
  if git -C "$OUT" fetch origin main; then
    # HEAD/index = published history; working tree keeps the freshly generated export
    git -C "$OUT" reset -q origin/main
  else
    echo "bounty:publish — remote has no main branch yet; this push will be the initial snapshot."
  fi
elif ! git -C "$OUT" remote get-url origin >/dev/null 2>&1; then
  git -C "$OUT" remote add origin "$REMOTE_URL"
fi

git -C "$OUT" add -A
if git -C "$OUT" diff --cached --quiet; then
  echo "bounty:publish — export unchanged, nothing to push."
else
  git -C "$OUT" commit -m "Refresh export snapshot (monorepo $(git -C "$HARDHAT_DIR" rev-parse --short HEAD))"
  git -C "$OUT" push -u origin main
  echo "bounty:publish — pushed refreshed export to kairos-v1."
fi
