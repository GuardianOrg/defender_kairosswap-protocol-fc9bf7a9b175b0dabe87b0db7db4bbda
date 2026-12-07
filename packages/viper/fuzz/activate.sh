#!/usr/bin/env bash
# Activate the KairosSwap fuzz harness into the Foundry project.
#
# Why staged (not already in test-foundry): a harness placed under
# packages/hardhat/test-foundry/ is compiled by `forge test`, so a harness that
# does not compile would break the foundry-tests CI job. This script copies the
# harness into place and COMPILE-VERIFIES it with `forge build` before you commit
# — the verification step that can't be done without the Foundry toolchain.
#
# Usage: from packages/viper/fuzz/, run:  ./activate.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HARDHAT="$(cd "$HERE/../../hardhat" && pwd)"

echo "→ copying harness + configs into $HARDHAT"
mkdir -p "$HARDHAT/test-foundry/fuzz"
cp "$HERE/ViperFuzzHarness.sol" "$HARDHAT/test-foundry/fuzz/ViperFuzzHarness.sol"
cp "$HERE/medusa.json" "$HARDHAT/medusa.json"
cp "$HERE/echidna.yaml" "$HARDHAT/echidna.yaml"

echo "→ compile-verifying with forge build (must pass before committing)"
( cd "$HARDHAT" && forge build )

echo
echo "✓ Harness compiles. Next:"
echo "    cd $HARDHAT"
echo "    medusa fuzz --config medusa.json          # or:"
echo "    echidna . --contract ViperFuzzHarness --config echidna.yaml"
echo
echo "Viper picks these up automatically: packages/viper's fuzzing arm detects"
echo "medusa.json / echidna.yaml in packages/hardhat and runs them on --deep-fuzz."
echo "Add corpus-medusa/ and corpus-echidna/ to .gitignore (or commit a seed corpus"
echo "for CI replay — see packages/viper/docs/CI_VS_VIPER.md)."
