/**
 * bounty.config.ts — the knobs for the KairosSwap audit / bug-bounty export.
 *
 * The generator (`exportBounty.ts`) reads this; almost every change to the export is a config edit
 * HERE, no code needed. See the "GUIDE FOR THE NEXT AGENT" block at the top of exportBounty.ts for
 * the full model (scope categories, glob-based auto-pickup of new tests, the fail-closed scope
 * guard, mock relocation, and the regenerate → push publish loop to kairos-v1).
 *
 * Manifest `source` categories the export produces:
 *   listed       -> AUDIT SCOPE: matches exportGlobs, not excludeGlobs
 *   dependency   -> AUDIT SCOPE: pulled in by the listed files' imports so the export compiles
 *   test-support -> NOT audited: the runnable Foundry suite + mocks (mocks relocate to test-foundry/mocks/)
 *
 * Field cheat-sheet (all edited below):
 *   exportGlobs / excludeGlobs          audit scope
 *   testSupportGlobs / ...Exclude       which tests + mocks ship (the runnable suite)
 *   docs                                markdown docs shipped verbatim (hash-pinned)
 *   externalDeps                        npm deps (pinned + remapped to node_modules)
 *   foundryLibs                         forge-installed libs (forge-std)
 *   addressTableExclude                 hide a contract from the deployed-address table
 *   addressTableInclude / Notes         add non-contract deployment rows (SwapCoreImpl) / annotate a row
 *   oracleStacks                        named-instance oracle deployments shown as their own tables
 *
 * GLOB GOTCHA: `**` needs an intermediate dir, so it misses root-level files — always pair
 * "dir/*.sol" (root) WITH "dir/**\/*.sol" (nested). See exportGlobs / testSupportGlobs below.
 */

export interface ExternalDep {
  /** Remapping prefix as it appears in Solidity imports, e.g. "@openzeppelin/contracts/". */
  remapPrefix: string;
  /** npm package name to pin in the exported package.json. */
  npmPackage: string;
  /**
   * Path (relative to the MONOREPO ROOT) of the package dir whose installed version
   * the monorepo actually compiles against. The generator reads `<dir>/package.json`
   * `.version` and pins that EXACT version so the export matches deployed bytecode.
   */
  versionDir: string;
  /** Remapping line written into the exported foundry.toml / remappings.txt (standalone layout). */
  standaloneRemap: string;
}

export interface FoundryLib {
  /** Import prefix as it appears in Solidity imports, e.g. "forge-std/". */
  remapPrefix: string;
  /** Remapping line written into the exported foundry.toml / remappings.txt. */
  standaloneRemap: string;
  /**
   * Path (relative to packages/hardhat) of the lib to VENDOR into the export — its contents are
   * copied (minus .git) so the export is self-contained and `forge build` works with no `forge
   * install`. Must be checked out in the monorepo (e.g. `git submodule update --init`).
   */
  vendorFrom: string;
  /** Version tag, for the README/manifest note. */
  version: string;
}

export interface DocFile {
  /** Path relative to packages/hardhat; copied byte-for-byte to the same path in the export. */
  path: string;
  /** One-line description shown in the export README's Documentation section. */
  note: string;
}

export interface OracleStackEntry {
  /** Role in the stack (reference rate, base rate, risk premium, ...). */
  role: string;
  /** In-scope contract name shown in the table. */
  contract: string;
  /** `deployments/<net>/<deployment>.json` basename whose address is pulled per network. */
  deployment: string;
}
export interface OracleStack {
  /** Section heading, e.g. "Aave v3 USDC — live oracle stack". */
  title: string;
  /** One-line description under the heading (may be empty). */
  note: string;
  entries: OracleStackEntry[];
}

export interface BountyConfig {
  /** Suggested public repo name (used in README/templates). */
  repoName: string;
  /** One-line protocol description for the README header. */
  description: string;

  /** Solidity files to export, relative to packages/hardhat. Globs: `*` and `**` supported. */
  exportGlobs: string[];

  /**
   * Files that must never ship: dropped from the listed set even if matched by `exportGlobs`.
   * If a shipped file's import graph reaches one, the closure guard fails the export.
   */
  excludeGlobs: string[];

  /**
   * Import prefixes treated as EXTERNAL (not followed during closure walk; resolved via
   * remappings, not relative paths). Anything not starting with one of these and not
   * starting with "." is an error.
   */
  externalDeps: ExternalDep[];

  /**
   * Test-support globs: Foundry tests + mocks shipped so the exported suite is RUNNABLE.
   * These are NOT audit scope — they ship as `source: "test-support"` in the manifest, kept
   * distinct from the audited contracts. Their compile closure may reach mocks (allowed) but
   * must never reach `contracts/dev/` or `contracts/krystals/` (the export fails closed if it does).
   */
  testSupportGlobs: string[];

  /** Paths dropped from the test-support set even if matched by `testSupportGlobs`. */
  testSupportExcludeGlobs: string[];

  /**
   * Markdown docs shipped with the export (copied byte-for-byte to the same relative path, so
   * intra-doc links keep working). Hash-pinned in manifest.json → `docFiles` and covered by
   * verify.sh. The export fails closed if one is missing.
   */
  docs: DocFile[];

  /**
   * Foundry libraries the shipped tests need, delivered via `forge install` (not npm). Drives
   * the exported remapping + the README setup step. Pin an exact version so the export is reproducible.
   */
  foundryLibs: FoundryLib[];

  /** Networks whose `deployments/<net>/*.json` feed the deployed-address table in the README. */
  addressNetworks: string[];

  /** Contract basenames to omit from the deployed-address table (still in audit scope; just not
   *  surfaced as a headline deployed address — e.g. an adapter that isn't the live instance). */
  addressTableExclude: string[];

  /** Deployment record basenames to add to the deployed-address table even though no in-scope
   *  source file carries that name (e.g. `SwapCoreImpl`, the logic contract behind the store). */
  addressTableInclude: string[];

  /** Optional note appended to a row's contract cell, keyed by deployment/contract name. */
  addressTableNotes: Record<string, string>;

  /** Named oracle stacks rendered as their own address tables (the suffixed instance deployments
   *  the plain address table can't match), showing each contract's role + per-network address. */
  oracleStacks: OracleStack[];
}

const config: BountyConfig = {
  repoName: "kairos-protocol-bounty",
  description: "KairosSwap — on-chain interest-rate swaps. Source snapshot for the Guardian program.",

  // --- Scope: everything under contracts/ EXCEPT dev/, mocks/, krystals/, and v1.1/ -----------
  // The audit scope IS the live protocol. Dev/legacy/deprecated contracts live in
  // contracts/dev/, test scaffolding in contracts/mocks/, the KTK rewards system in
  // contracts/krystals/, and contracts under separate review in contracts/v1.1/ — all out of
  // scope (see excludeGlobs). Using a glob rather than a
  // hand-picked list keeps the export from drifting as contracts are added, moved, or retired.
  exportGlobs: [
    "contracts/*.sol", // root-level (SwapCore, Admin, SwapPositionWrapper) — ** below needs an intermediate dir
    "contracts/**/*.sol", // everything in sub-directories
  ],

  excludeGlobs: [
    "contracts/dev/**", // dev / legacy / deprecated / retired contracts — out of audit scope
    "contracts/mocks/**", // test scaffolding
    "contracts/krystals/**", // rewards system (KTK) — out of bounty scope
    "contracts/v1.1/**", // v1.1 — under separate review, returns to scope later (mirrors contracts/ layout)
    "contracts/fixedrate/**", // fixed-rate loan integration (Aave router) — built on the protocol, not part of it
    "contracts/rateorderbook/**", // peer-to-peer short-tenor order book — a separate product, not yet audited
    "contracts/updown/**", // daily rate Up/Down markets — built on the protocol's oracles, not part of it
  ],
  // ---------------------------------------------------------------------------------

  externalDeps: [
    {
      remapPrefix: "@openzeppelin/contracts/",
      npmPackage: "@openzeppelin/contracts",
      // NOTE: monorepo compiles against the versioned dir, NOT the default 4.7.3 symlink.
      versionDir: "node_modules/@openzeppelin/contracts-5.0.2",
      standaloneRemap: "@openzeppelin/contracts/=node_modules/@openzeppelin/contracts/",
    },
    {
      remapPrefix: "@chainlink/",
      npmPackage: "@chainlink/contracts",
      versionDir: "node_modules/@chainlink/contracts",
      standaloneRemap: "@chainlink/=node_modules/@chainlink/",
    },
    {
      remapPrefix: "@pythnetwork/",
      npmPackage: "@pythnetwork/pyth-sdk-solidity",
      versionDir: "node_modules/@pythnetwork/pyth-sdk-solidity",
      standaloneRemap: "@pythnetwork/=node_modules/@pythnetwork/",
    },
    {
      remapPrefix: "@bgd-labs/",
      npmPackage: "@bgd-labs/aave-address-book",
      versionDir: "node_modules/@bgd-labs/aave-address-book",
      standaloneRemap: "@bgd-labs/=node_modules/@bgd-labs/",
    },
    {
      remapPrefix: "solady/",
      npmPackage: "solady",
      versionDir: "node_modules/solady",
      standaloneRemap: "solady/=node_modules/solady/",
    },
  ],

  // --- Runnable test suite: ship the in-scope Foundry tests + the mocks they need ----
  // These make the exported suite runnable (`forge test`) but are NOT audit scope — the
  // manifest tags them `test-support`. test-foundry/dev/ is excluded: those suites target
  // deprecated contracts/dev/ contracts that don't ship. Mocks matched here are RELOCATED by the
  // exporter from contracts/mocks/ to test-foundry/mocks/ (imports rewritten) so the shipped
  // contracts/ tree is 100% audit scope — see relocate() in exportBounty.ts.
  testSupportGlobs: [
    "test-foundry/*.sol", // top-level unit suites — ** below needs an intermediate dir
    "test-foundry/**/*.sol", // subdir suites (base, fuzz, invariants, halmos, stress, handlers)
    "contracts/mocks/*.sol", // top-level mocks the tests instantiate (audit-excluded, but tests need them)
    "contracts/mocks/**/*.sol", // nested mocks, if any
  ],
  testSupportExcludeGlobs: [
    "test-foundry/dev/**", // dev-subject tests reference contracts/dev/ — not shippable in scope
    "test-foundry/v1.1/**", // v1.1-subject tests reference contracts/v1.1/ — out of scope until v1.1 returns
    "test-foundry/fixedrate/**", // fixed-rate loan integration tests reference contracts/fixedrate/
    "test-foundry/rateorderbook/**", // order-book tests reference contracts/rateorderbook/
    "test-foundry/updown/**", // rate Up/Down tests reference contracts/updown/
    "test-foundry/krystals/**", // KrystalsDistributor tests reference contracts/krystals/ (out of bounty scope)
  ],

  // --- Docs shipped with the export (onboarding context for auditors + their agents) --------
  docs: [
    { path: "LICENSE", note: "Business Source License 1.1 — license terms for this source snapshot" },
    { path: "ARCHITECTURE.md", note: "Protocol architecture, money-movement flows, and an audit triage map" },
    {
      path: "contracts/CLAUDE.md",
      note: "Authoritative architecture reference: file map, lifecycle, invariants & gotchas (agent-oriented)",
    },
    { path: "ERROR_CODES.md", note: "Full error-code reference (E1xx config … E7xx validation)" },
    { path: "SCOPE_ASSUMPTIONS.md", note: "Audit scope assumptions and known-accepted behaviors" },
    {
      path: "test-foundry/README.md",
      note: "Test-suite layout, auditor walkthrough entry point, test-authoring footguns",
    },
  ],

  foundryLibs: [
    {
      remapPrefix: "forge-std/",
      standaloneRemap: "forge-std/=lib/forge-std/src/",
      vendorFrom: "lib/forge-std", // copied into the export so it compiles with no `forge install`
      version: "v1.14.0",
    },
  ],

  addressNetworks: ["base", "mainnet"],
  addressTableExclude: ["PythAdapter"], // bare PythAdapter deployment is not the live instance
  addressTableInclude: ["SwapCoreImpl"], // logic contract the SwapStore delegatecalls into
  addressTableNotes: { SwapCore: "= `SwapStore` proxy; SwapCore ABI at this address" },

  oracleStacks: [
    {
      title: "Aave v3 USDC — live oracle stack (borrow)",
      note: "Reference rate → base swap rate → risk premium, as wired for the Aave USDC markets.",
      entries: [
        {
          role: "Reference rate (cumulative Aave borrow index)",
          contract: "CumulativeIndexBorrowAave",
          deployment: "CumulativeIndexBorrowAave_aave_v3_usdc_borrow",
        },
        { role: "Base rate", contract: "IndexBaseRateV1", deployment: "IndexBaseRateV1_aave_v3_usdc_borrow" },
        {
          role: "Base rate floor",
          contract: "AaveBaseBorrowRateMinimum",
          deployment: "AaveBaseBorrowRateMinimum_aave_v3_usdc_borrow",
        },
        {
          role: "Base swap rate — fixed side (upgradable wrapper)",
          contract: "UpgradableTenorRateOracle",
          deployment: "UpgradableTenorRateOracle_aave_v3_usdc_borrow",
        },
        {
          role: "Base swap rate — floating side (raw twin)",
          contract: "RawIndexBaseRateV1",
          deployment: "RawIndexBaseRateV1_aave_v3_usdc_borrow",
        },
        {
          role: "Base swap rate — floating side (upgradable wrapper)",
          contract: "UpgradableTenorRateOracle",
          deployment: "UpgradableTenorRateOracle_aave_v3_usdc_borrow_raw",
        },
        { role: "Risk premium (signed)", contract: "RiskRateOracle", deployment: "RiskRateOracle_aave_v3_usdc_borrow" },
        {
          role: "Risk-premium wrapper — upper (1d)",
          contract: "UpgradableSidedPremiumOracle",
          deployment: "UpgradableSidedPremiumOracle_aave_v3_usdc_borrow_1d_up",
        },
        {
          role: "Risk-premium wrapper — lower (1d)",
          contract: "UpgradableSidedPremiumOracle",
          deployment: "UpgradableSidedPremiumOracle_aave_v3_usdc_borrow_1d_lo",
        },
      ],
    },
  ],
};

export default config;
