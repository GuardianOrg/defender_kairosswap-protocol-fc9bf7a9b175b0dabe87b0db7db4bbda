/**
 * Read-only preview of what the krystals lambda would publish, against the live indexer, as if T0
 * were now (or the given T0). Writes nothing anywhere: in-memory store, no chain writes.
 *
 *   npx tsx deploy/preview.ts [t0 unix seconds]
 */
import { formatUnits } from "viem";
import { KairosIndexer, mainnetAccounts } from "../aws";
import { type Hex, type RunStore, run } from "../run";

class MemoryStore implements RunStore {
  files = new Map<string, string>();
  async getJson<T>(key: string) {
    const v = this.files.get(key);
    return v === undefined ? null : (JSON.parse(v) as T);
  }
  async putJsonOnce(key: string, value: unknown) {
    if (this.files.has(key)) return false;
    this.files.set(key, JSON.stringify(value));
    return true;
  }
  async putJson(key: string, value: unknown) {
    this.files.set(key, JSON.stringify(value));
  }
  async listKeys(prefix: string) {
    return [...this.files.keys()].filter(k => k.startsWith(prefix));
  }
}

async function main() {
  const indexer = new KairosIndexer(process.env.INDEXER_URL || "https://idx.kairosswap.com/graphql");
  const head = await indexer.head("mainnet");
  const t0 = Number(process.argv[2] || head.timestamp - 3600);
  const store = new MemoryStore();
  const chain = {
    chainId: 8453,
    distributor: "0x34C22976C6aF8f26cd48b038CD01ae05A81E1f22" as Hex,
    merkleRoot: async () => `0x${"0".repeat(64)}` as Hex,
    totalCumulative: async () => 0n,
    maxTotalCumulative: async () => 20_995_008_305_400_080_999_994_101_760n,
    setRoot: async () => {
      throw new Error("preview never writes");
    },
  };
  const r = await run({ store, indexer, chain, mainnet: mainnetAccounts(), log: m => console.log(`  ${m}`) }, {
    t0,
    insiders: new Set(),
    writesEnabled: false,
    indexerLagSec: 600,
    maxPeriodsPerRun: 500,
  }, head.timestamp);
  const k = (v: string) => Number(formatUnits(BigInt(v), 18)).toLocaleString("en-US", { maximumFractionDigits: 0 });
  const headStart = (await store.getJson<{ accounts: Record<string, { ktk: string; season0: string; topUp: string }> }>("state/head-start.json"))!;
  const rows = Object.entries(headStart.accounts).sort((a, b) =>
    BigInt(b[1].ktk) + BigInt(b[1].season0) > BigInt(a[1].ktk) + BigInt(a[1].season0) ? 1 : -1,
  );
  console.log(`T0 ${new Date(t0 * 1000).toISOString()} · ${rows.length} early wallets · action ${r.action} · total ${k(r.totalCumulative)}`);
  console.log("wallet                                       beta KTK   S0 Points   → Krystals at launch (held + top-up)");
  for (const [a, e] of rows) {
    const atLaunch = (BigInt(e.ktk) + BigInt(e.topUp)).toString();
    console.log(`${a}  ${k(e.ktk).padStart(9)}  ${k(e.season0).padStart(10)}   ${k(atLaunch).padStart(14)}`);
  }
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
