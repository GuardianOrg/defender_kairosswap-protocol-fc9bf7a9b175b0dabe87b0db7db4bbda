/**
 * Regenerates src/generated/* from the monorepo's deployment records.
 *
 *   pnpm generate               (from packages/sdk)
 *
 * Sources (paths relative to this package; override with KAIROS_MONOREPO=/path/to/protocol
 * once the SDK lives in its own repo):
 *   packages/nextjs/contracts/deployedContracts.ts   addresses + ABIs (Scaffold-ETH output)
 *   packages/nextjs/market_whitelist.ts              listed / retired market ids
 *   packages/nextjs/token_whitelist.json             listed swap tokens
 *
 * Only the contracts the SDK calls are emitted, and the ABI is taken from the first chain
 * that deploys each one. Every other chain's ABI must match it exactly, or the
 * script fails: one typed ABI per contract is what lets viem infer argument and return types,
 * so a chain running a different interface has to be noticed, not papered over.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const monorepo = resolve(process.env.KAIROS_MONOREPO ?? join(here, "../../.."));
const nextjs = join(monorepo, "packages/nextjs");
const outDir = join(here, "../src/generated");

/** chainId → human name; the order fixes which chain's ABI is the reference. */
const CHAINS = { 1: "mainnet", 8453: "base", 11155111: "sepolia" } as const;
/** deployedContracts name → exported ABI identifier. */
const CONTRACTS = {
  SwapCore: "swapCoreAbi",
  Views: "viewsAbi",
  SwapPositionWrapper: "swapPositionWrapperAbi",
  Admin: "adminAbi",
} as const;

type Deployment = { address: string; abi: readonly unknown[] };
type Deployed = Record<string, Record<string, Deployment>>;

async function loadDeployedContracts(): Promise<Deployed> {
  // The file imports a scaffold-eth type through the app's `~~` alias and ends in
  // `satisfies`; strip both so it evaluates standalone.
  const src = readFileSync(join(nextjs, "contracts/deployedContracts.ts"), "utf8")
    .replace(/^import .*$/m, "")
    .replace(/export default deployedContracts satisfies \w+;/, "export default deployedContracts;");
  const tmp = join(here, ".deployedContracts.tmp.ts");
  writeFileSync(tmp, src);
  try {
    return (await import(pathToFileURL(tmp).href)).default as Deployed;
  } finally {
    rmSync(tmp, { force: true });
  }
}

/**
 * Order-insensitive form of an ABI: keys sorted at every level, items sorted. Hardhat and
 * Foundry deployments of the same contract emit identical ABIs with different key/item order.
 */
function canonicalForm(abi: readonly unknown[]): string {
  const sortKeys = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(sortKeys)
      : v && typeof v === "object"
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map(k => [k, sortKeys((v as Record<string, unknown>)[k])]),
          )
        : v;
  return JSON.stringify(abi.map(i => JSON.stringify(sortKeys(i))).sort());
}

/** Signature list for a readable diff when two chains' ABIs disagree. */
function signatures(abi: readonly unknown[]): Set<string> {
  return new Set(
    abi.map(item => {
      const i = item as { type: string; name?: string; inputs?: { type: string }[] };
      return `${i.type} ${i.name ?? ""}(${(i.inputs ?? []).map(p => p.type).join(",")})`;
    }),
  );
}

const banner = `// AUTO-GENERATED from the KairosSwap deployments. Do not edit.\n`;

async function main() {
  const deployed = await loadDeployedContracts();
  const { MARKET_WHITELIST, RETIRED_MARKETS } = await import(pathToFileURL(join(nextjs, "market_whitelist.ts")).href);
  const tokenWhitelist = JSON.parse(readFileSync(join(nextjs, "token_whitelist.json"), "utf8")) as Record<
    string,
    string[]
  >;

  let abis = banner;
  const addresses: Record<string, Record<string, string>> = {};
  for (const id of Object.keys(CHAINS)) addresses[id] = {};

  for (const [name, ident] of Object.entries(CONTRACTS)) {
    let reference: { chain: string; abi: readonly unknown[] } | undefined;
    for (const chainId of Object.keys(CHAINS)) {
      const d = deployed[chainId]?.[name];
      if (!d) continue;
      addresses[chainId]![name] = d.address;
      if (!reference) {
        reference = { chain: chainId, abi: d.abi };
        continue;
      }
      if (canonicalForm(d.abi) !== canonicalForm(reference.abi)) {
        const a = signatures(reference.abi);
        const b = signatures(d.abi);
        const onlyA = [...a].filter(s => !b.has(s));
        const onlyB = [...b].filter(s => !a.has(s));
        throw new Error(
          `${name} ABI differs between chain ${reference.chain} and ${chainId}.\n` +
            `  only on ${reference.chain}: ${onlyA.join("; ") || "(none: same signatures, different metadata)"}\n` +
            `  only on ${chainId}: ${onlyB.join("; ") || "(none)"}`,
        );
      }
    }
    if (!reference) throw new Error(`${name} is not deployed on any supported chain`);
    abis += `\nexport const ${ident} = ${JSON.stringify(reference.abi, null, 2)} as const;\n`;
  }

  const lower = (ids: readonly string[] = []) => ids.map(id => id.toLowerCase());
  const markets: Record<string, string[]> = {};
  const retired: Record<string, string[]> = {};
  const tokens: Record<string, string[]> = {};
  for (const id of Object.keys(CHAINS)) {
    markets[id] = lower(MARKET_WHITELIST[Number(id)]);
    retired[id] = lower(RETIRED_MARKETS?.[Number(id)]);
    tokens[id] = tokenWhitelist[id] ?? [];
  }

  const addressesSrc =
    banner +
    `\nexport const deployments = ${JSON.stringify(addresses, null, 2)} as const;\n`;
  const whitelistSrc =
    banner +
    `\n/** Market ids listed in the Kairos app, lowercase, keyed by chain id. Pairs: BUY_FIXED then BUY_FLOATING. */\n` +
    `export const listedMarketIds = ${JSON.stringify(markets, null, 2)} as const;\n` +
    `\n/** Markets the app has retired: still on-chain (positions can be closed) but no longer offered. */\n` +
    `export const retiredMarketIds = ${JSON.stringify(retired, null, 2)} as const;\n` +
    `\n/** Swap tokens listed in the Kairos app, keyed by chain id. */\n` +
    `export const listedTokens = ${JSON.stringify(tokens, null, 2)} as const;\n`;

  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "abis.ts"), abis);
  writeFileSync(join(outDir, "addresses.ts"), addressesSrc);
  writeFileSync(join(outDir, "whitelist.ts"), whitelistSrc);
  console.log(`wrote ${outDir}/{abis,addresses,whitelist}.ts`);
  for (const [id, a] of Object.entries(addresses)) console.log(`  ${id}: ${Object.keys(a).join(", ")}`);
}

main().catch(e => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
