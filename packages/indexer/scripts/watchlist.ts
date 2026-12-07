/**
 * Regenerates watchlist.generated.ts: the markets and contracts the indexer watches (see watchlist.ts), from
 *   packages/nextjs/market_whitelist.ts                           listed + retired market ids
 *   packages/hardhat/tasks/prodMarkets.config.ts                  every market row's oracles, before the market is listed
 *   abis/RateOrderBookAbi.ts, abis/FundingRateOrderBookAbi.ts      the order books (season1.test.ts keeps them complete)
 *   packages/hardhat/deployments/<chain>                          what each address is and when it was deployed
 * and two on-chain reads, kept in the file as `facts`: each market's oracles (SwapCore.markets) and each wrapper's
 * downstream. A book's index source is immutable, so it comes from the book's constructor args instead.
 *
 *   pnpm indexer:watchlist          read the chain (ETH_NODE_URL_<CHAIN>, else packages/nextjs/.env) and write the file
 *   pnpm indexer:watchlist --check  re-derive from the stored facts and fail if the file is stale (CI; no RPC)
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createPublicClient, http, parseAbi, type Abi, type AbiFunction } from "viem";
import { FundingRateOrderBookAbi } from "../abis/FundingRateOrderBookAbi";
import { RateOrderBookAbi } from "../abis/RateOrderBookAbi";
import { SwapCoreAbi as SwapCoreBaseAbi } from "../abis/SwapCoreAbi";
import { SwapCoreAbi as SwapCoreMainnetAbi } from "../abis/SwapCoreMainnetAbi";
import { SwapCoreAbi as SwapCoreSepoliaAbi } from "../abis/SwapCoreSepoliaAbi";
import type { WatchKind } from "../watchlist";

// packages/nextjs and packages/hardhat are CommonJS packages and this one is ESM. An `import` of them lost the named
// exports on Node 26; require returns a module's exports however it is compiled.
const requireTs = createRequire(import.meta.url);
const { MARKET_WHITELIST, RETIRED_MARKETS } = requireTs(
  "../../nextjs/market_whitelist.ts",
) as typeof import("../../nextjs/market_whitelist");
const { PROD_MARKETS } = requireTs("../../hardhat/tasks/prodMarkets.config.ts") as {
  PROD_MARKETS: Record<number, Array<{ id: string } & Partial<Record<(typeof ROW_ORACLES)[number], string>>>>;
};
/** A market row's oracles: deployment names or raw addresses. */
const ROW_ORACLES = [
  "referenceRateOracle",
  "baseSwapRateOracle",
  "floatingBaseSwapRateOracle",
  "fixedRiskPremiumOracle",
  "floatingRiskPremiumOracle",
] as const;

const here = dirname(fileURLToPath(import.meta.url));
const OUT = join(here, "../watchlist.generated.ts");
const DEPLOYMENTS = join(here, "../../hardhat/deployments");
const NEXTJS_ENV = join(here, "../../nextjs/.env");

const CHAINS = {
  mainnet: { id: 1, swapCore: SwapCoreMainnetAbi.address, rpcEnv: "ETH_NODE_URL_MAINNET" },
  base: { id: 8453, swapCore: SwapCoreBaseAbi.address, rpcEnv: "ETH_NODE_URL_BASE" },
  sepolia: { id: 11155111, swapCore: SwapCoreSepoliaAbi.address, rpcEnv: "ETH_NODE_URL_SEPOLIA" },
} as const;
type Chain = keyof typeof CHAINS;

/** Deployment-name prefix → kind. `null`: no events or owner controls to watch. */
const KINDS: ReadonlyArray<[string, WatchKind | null]> = [
  ["UpgradableTenorRateOracle_", "UpgradableTenorRateOracle"],
  ["UpgradableSidedPremiumOracle_", "UpgradableSidedPremiumOracle"],
  ["UpgradableRateOracle_", "UpgradableRateOracle"],
  ["RiskRateOracle_", "RiskRateOracle"],
  ["IndexBaseRateV1_", "BaseRateOracle"],
  ["MorphoBaseRateV1_", "BaseRateOracle"],
  ["CreFundingFeed_", "CreFundingFeed"],
  ["RawIndexBaseRateV1_", null],
  ["RawMorphoBaseRateV1_", null],
  ["CumulativeIndexBorrowAave_", null],
  ["CumulativeIndexBorrowCompound_", null],
  ["CumulativeIndexBorrowMorpho_", null],
  ["OrderBookIndexBorrowCompound_", null],
  ["MockCumulativeOnlyOracle_", null],
  ["MockTenorRate_", null],
  ["MockTenorRateRaw_", null],
  ["MockVolatileIndexSource_", null],
  ["StaticRiskPremiumOracle_", null],
];
const WRAPPERS: ReadonlySet<WatchKind> = new Set([
  "UpgradableRateOracle",
  "UpgradableTenorRateOracle",
  "UpgradableSidedPremiumOracle",
]);

type MarketOracles = { referenceRateOracle: string; baseSwapRateOracle: string; riskPremiumOracle: string };
type Facts = { marketOracles: Record<string, MarketOracles>; downstreams: Record<string, string> };
type Contract = { address: string; kind: WatchKind; name: string; deployBlock: number };
type ChainWatchlist = { markets: string[]; contracts: Contract[]; facts: Facts };

type DeploymentRecord = { names: string[]; deployBlock?: number; args?: unknown[]; abi: Abi };

const lower = (a: string) => a.toLowerCase();

function loadDeployments(chain: Chain): Map<string, DeploymentRecord> {
  const records = new Map<string, DeploymentRecord>();
  const dir = join(DEPLOYMENTS, chain);
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".json")) continue;
    const json = JSON.parse(readFileSync(join(dir, file), "utf8"));
    if (typeof json.address !== "string") continue;
    const address = lower(json.address);
    const record: DeploymentRecord = records.get(address) ?? { names: [], abi: json.abi };
    record.names.push(file.slice(0, -".json".length));
    record.deployBlock ??= json.receipt?.blockNumber;
    record.args ??= json.args;
    records.set(address, record);
  }
  return records;
}

function marketIds(chain: Chain): string[] {
  const id = CHAINS[chain].id;
  return [...new Set([...(MARKET_WHITELIST[id] ?? []), ...(RETIRED_MARKETS[id] ?? [])].map(lower))].sort();
}

function bookAddresses(chain: Chain): string[] {
  const lists = [RateOrderBookAbi.addresses, FundingRateOrderBookAbi.addresses] as Array<Record<string, readonly string[]>>;
  return [...new Set(lists.flatMap(l => l[chain] ?? []).map(lower))].sort();
}

/** The book's immutable index source, from its constructor's Config struct. */
function indexSourceOf(book: string, record: DeploymentRecord): string {
  const ctor = record.abi.find(x => x.type === "constructor") as { inputs: { components?: { name: string }[] }[] } | undefined;
  const cfg = record.args?.[0];
  const names = ctor?.inputs[0]?.components?.map(c => c.name) ?? [];
  const source = Array.isArray(cfg)
    ? cfg[names.indexOf("indexSource")]
    : (cfg as Record<string, unknown> | undefined)?.indexSource;
  if (typeof source !== "string") throw new Error(`no indexSource in the deployment args of book ${book}`);
  return lower(source);
}

/** Derives a chain's watchlist from its facts. Returns the wrappers whose downstream is not in the facts yet. */
function derive(chain: Chain, facts: Facts): { watchlist: ChainWatchlist; missingDownstreams: string[] } {
  const records = loadDeployments(chain);
  const contracts = new Map<string, Contract>();
  const used: Facts = { marketOracles: {}, downstreams: {} };
  const missingDownstreams: string[] = [];

  const visit = (address: string, from: string) => {
    if (contracts.has(address)) return;
    const record = records.get(address);
    if (!record) throw new Error(`${chain}: no deployment record for ${address} (from ${from})`);
    const kinds = new Set(record.names.map(n => KINDS.find(([prefix]) => n.startsWith(prefix))?.[1]));
    if (kinds.has(undefined)) throw new Error(`${chain}: ${record.names.join(", ")} at ${address} is of no known kind`);
    if (kinds.size !== 1) throw new Error(`${chain}: ${record.names.join(", ")} at ${address} have different kinds`);
    const kind = [...kinds][0]!;
    if (kind === null) return;
    if (record.deployBlock === undefined) throw new Error(`${chain}: ${record.names[0]} has no deploy block`);
    contracts.set(address, { address, kind, name: record.names.sort()[0]!, deployBlock: record.deployBlock });
    if (!WRAPPERS.has(kind)) return;
    const downstream = facts.downstreams[address];
    if (downstream === undefined) return void missingDownstreams.push(address);
    used.downstreams[address] = downstream;
    visit(downstream, `${record.names[0]}.downstream()`);
  };

  const markets = marketIds(chain);
  for (const market of markets) {
    const oracles = facts.marketOracles[market];
    if (!oracles) throw new Error(`${chain}: no on-chain facts for market ${market}; run \`pnpm indexer:watchlist\``);
    used.marketOracles[market] = oracles;
    for (const oracle of Object.values(oracles)) visit(oracle, `market ${market}`);
  }
  // A market row's oracles, so they are watched from their deploy, before the market is created or listed. One with
  // no deployment record is not deployed yet, or a raw address that is not ours: nothing to watch.
  const byName = new Map([...records].flatMap(([address, r]) => r.names.map(n => [n, address] as const)));
  for (const row of PROD_MARKETS[CHAINS[chain].id] ?? []) {
    for (const field of ROW_ORACLES) {
      const ref = row[field];
      if (!ref) continue;
      const address = /^0x[0-9a-fA-F]{40}$/.test(ref) ? lower(ref) : byName.get(ref);
      if (address && records.has(address)) visit(address, `market row ${row.id}`);
    }
  }
  for (const book of bookAddresses(chain)) {
    const record = records.get(book);
    if (!record?.deployBlock) throw new Error(`${chain}: no deployment record for order book ${book}`);
    contracts.set(book, { address: book, kind: "OrderBook", name: record.names.sort()[0]!, deployBlock: record.deployBlock });
    visit(indexSourceOf(book, record), `order book ${book}`);
  }

  const sorted = [...contracts.values()].sort((a, b) => a.kind.localeCompare(b.kind) || a.address.localeCompare(b.address));
  return { watchlist: { markets, contracts: sorted, facts: used }, missingDownstreams };
}

async function readFacts(chain: Chain): Promise<Facts> {
  const facts: Facts = { marketOracles: {}, downstreams: {} };
  let rpc: ReturnType<typeof createPublicClient> | undefined;
  const client = () => {
    if (rpc) return rpc;
    if (existsSync(NEXTJS_ENV)) process.loadEnvFile(NEXTJS_ENV);
    const url = process.env[CHAINS[chain].rpcEnv];
    if (!url) throw new Error(`${chain}: set ${CHAINS[chain].rpcEnv} to read its markets and wrappers`);
    return (rpc = createPublicClient({ transport: http(url) }));
  };

  const markets = marketIds(chain);
  const swapCoreAbi = JSON.parse(readFileSync(join(DEPLOYMENTS, chain, "SwapCore.json"), "utf8")).abi as Abi;
  const marketsFn = swapCoreAbi.find(x => x.type === "function" && x.name === "markets") as AbiFunction;
  const outputIndex = (name: string) => {
    const i = marketsFn.outputs.findIndex(o => o.name === name);
    if (i < 0) throw new Error(`${chain}: SwapCore.markets() returns no ${name}`);
    return i;
  };
  const fields = ["referenceRateOracle", "baseSwapRateOracle", "riskPremiumOracle"] as const;
  for (const market of markets) {
    const result = (await client().readContract({
      address: CHAINS[chain].swapCore,
      abi: [marketsFn],
      functionName: "markets",
      args: [market as `0x${string}`],
    })) as readonly unknown[];
    const oracles = Object.fromEntries(fields.map(f => [f, lower(result[outputIndex(f)] as string)])) as MarketOracles;
    if (/^0x0{40}$/.test(oracles.referenceRateOracle)) throw new Error(`${chain}: market ${market} does not exist`);
    facts.marketOracles[market] = oracles;
  }

  const downstreamAbi = parseAbi(["function downstream() view returns (address)"]);
  for (;;) {
    const { missingDownstreams } = derive(chain, facts);
    if (missingDownstreams.length === 0) return facts;
    for (const wrapper of missingDownstreams) {
      const downstream = await client().readContract({
        address: wrapper as `0x${string}`,
        abi: downstreamAbi,
        functionName: "downstream",
      });
      facts.downstreams[wrapper] = lower(downstream);
    }
  }
}

function render(chains: Record<Chain, Facts>): Record<Chain, ChainWatchlist> {
  const out = {} as Record<Chain, ChainWatchlist>;
  for (const chain of Object.keys(CHAINS) as Chain[]) {
    const { watchlist, missingDownstreams } = derive(chain, chains[chain]);
    if (missingDownstreams.length > 0) {
      throw new Error(`${chain}: no downstream fact for ${missingDownstreams.join(", ")}; run \`pnpm indexer:watchlist\``);
    }
    out[chain] = watchlist;
  }
  return out;
}

const HEADER = `// Generated by \`pnpm indexer:watchlist\` (scripts/watchlist.ts); CI fails when it is stale. Rerun it after changing
// packages/nextjs/market_whitelist.ts, packages/hardhat/tasks/prodMarkets.config.ts or an order book list in abis/,
// or after a wrapper's downstream changes.
// \`facts\` holds the on-chain reads the rest is derived from, so \`--check\` can re-derive it without RPC.
`;

async function main() {
  const check = process.argv.includes("--check");
  if (check) {
    if (!existsSync(OUT)) throw new Error("watchlist.generated.ts is missing; run `pnpm indexer:watchlist`");
    const { WATCHLIST } = (await import(pathToFileURL(OUT).href)) as { WATCHLIST: Record<Chain, ChainWatchlist> };
    const facts = Object.fromEntries(
      (Object.keys(CHAINS) as Chain[]).map(c => [c, WATCHLIST[c]?.facts ?? { marketOracles: {}, downstreams: {} }]),
    ) as Record<Chain, Facts>;
    if (JSON.stringify(render(facts)) !== JSON.stringify(WATCHLIST)) {
      throw new Error("watchlist.generated.ts is stale; run `pnpm indexer:watchlist`");
    }
    console.log("watchlist.generated.ts is up to date");
    return;
  }
  const facts = {} as Record<Chain, Facts>;
  for (const chain of Object.keys(CHAINS) as Chain[]) facts[chain] = await readFacts(chain);
  writeFileSync(OUT, `${HEADER}export const WATCHLIST = ${JSON.stringify(render(facts), null, 2)};\n`);
  console.log(`wrote ${OUT}`);
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
