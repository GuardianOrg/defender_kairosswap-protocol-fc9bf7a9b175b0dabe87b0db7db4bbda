/**
 * Runtime configuration and governance caps (§3H — safety/governance).
 *
 * Everything here is read from the environment with conservative defaults so a
 * misconfigured run fails safe (small budget, mock provider) rather than
 * spending real money against a real provider by accident.
 */

import path from "node:path";

export interface ViperConfig {
  /** Root of the KairosSwap monorepo (used to locate packages/hardhat for the sandbox). */
  repoRoot: string;
  /** Where the Foundry project lives (contracts + forge). */
  hardhatDir: string;
  /** Directory for versioned knowledge-base content committed to git. */
  knowledgeDir: string;
  /** Directory for runtime state: model registry, finding store (gitignored). */
  dataDir: string;

  /** Default provider when a model registry entry does not pin one. */
  defaultProvider: string;

  /** Governance caps. */
  budget: {
    /** Hard USD ceiling for a single review job. Runs abort at the cap (§2.9). */
    perRunUsd: number;
    /** Soft monthly ceiling tracked across runs. */
    perMonthUsd: number;
  };

  /** Fork provider selection (§9): local anvil vs a managed fork service. */
  fork: {
    provider: "anvil" | "tenderly";
    /** RPC url to fork from. Never committed — read from env. */
    rpcUrl?: string;
    /** Egress allowlist for the sandbox (§3H, §2.8). */
    egressAllowlist: string[];
  };

  /** Reporting sinks. Empty string disables a sink. */
  reporting: {
    slackWebhookUrl?: string;
    githubRepo?: string;
    consoleOnly: boolean;
  };

  /**
   * Review scope — path globs (relative to `hardhatDir`) the review may look at.
   * Matters especially in navigation mode, where the model reads the source tree
   * itself and would otherwise roam into experimental/mocks. `excludeGlobs` wins
   * over `includeGlobs`.
   */
  scope: {
    /** Empty = everything under contracts/. */
    includeGlobs: string[];
    /** Out of scope. Defaults exclude the experimental dev oracles + test mocks. */
    excludeGlobs: string[];
  };
}

function csv(raw: string): string[] {
  return raw.split(",").map(s => s.trim()).filter(Boolean);
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

export function loadConfig(overrides: Partial<ViperConfig> = {}): ViperConfig {
  // packages/viper/src/config.ts -> repo root is three levels up.
  const repoRoot = process.env.VIPER_REPO_ROOT ?? path.resolve(__dirname, "..", "..", "..");
  const pkgRoot = path.resolve(__dirname, "..");

  const base: ViperConfig = {
    repoRoot,
    hardhatDir: process.env.VIPER_HARDHAT_DIR ?? path.join(repoRoot, "packages", "hardhat"),
    knowledgeDir: path.join(pkgRoot, "src", "knowledge", "data"),
    dataDir: process.env.VIPER_DATA_DIR ?? path.join(pkgRoot, ".viper"),
    defaultProvider: process.env.VIPER_DEFAULT_PROVIDER ?? "mock",
    budget: {
      perRunUsd: envInt("VIPER_BUDGET_PER_RUN_USD", 25),
      perMonthUsd: envInt("VIPER_BUDGET_PER_MONTH_USD", 500),
    },
    fork: {
      provider: (process.env.VIPER_FORK_PROVIDER as "anvil" | "tenderly") ?? "anvil",
      rpcUrl: process.env.VIPER_FORK_RPC_URL,
      // The sandbox may only reach the fork RPC and the model provider. Nothing else.
      egressAllowlist: (process.env.VIPER_EGRESS_ALLOWLIST ?? "")
        .split(",")
        .map(s => s.trim())
        .filter(Boolean),
    },
    reporting: {
      slackWebhookUrl: process.env.VIPER_SLACK_WEBHOOK_URL,
      githubRepo: process.env.VIPER_GITHUB_REPO ?? "kairosswap/protocol",
      consoleOnly: (process.env.VIPER_CONSOLE_ONLY ?? "true") === "true",
    },
    scope: {
      includeGlobs: csv(process.env.VIPER_INCLUDE_GLOBS ?? ""),
      // In scope: the ENTIRE contracts/ tree EXCEPT experimental dev oracles
      // (contracts/dev — @chainlink Functions, also skipped by Slither), test mocks,
      // and the krystals workspace. Everything else (adapters, oracles, lib,
      // interfaces, SwapCore, Admin, wrappers, …) is reviewed.
      excludeGlobs: csv(
        process.env.VIPER_EXCLUDE_GLOBS ?? "contracts/dev/**,contracts/mocks/**,contracts/krystals/**",
      ),
    },
  };

  return { ...base, ...overrides };
}
