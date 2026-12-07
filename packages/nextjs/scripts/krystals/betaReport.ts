/**
 * Krystals beta report — the KTK already on Base against the mainnet Points a Season 0 snapshot
 * would mint, straight from the indexer (utils/krystals/cohorts.ts for the arithmetic).
 *
 *   pnpm --filter @se-2/nextjs krystals:beta-report --out ./beta-report
 *   pnpm --filter @se-2/nextjs krystals:beta-report --cutoff 1760000000 --exclude insiders.json --out ./beta-report
 *   pnpm --filter @se-2/nextjs krystals:beta-report --inputs ./krystals-s0/inputs.json --out ./beta-report
 *
 * Reads the indexer's KTK tables (krystalHolders, krystalMints, krystalStatss — the Base token) and
 * the mainnet Points book at --cutoff (default: the indexer's head), or a snapshot's recorded
 * inputs.json. Prints and writes beta-report.json:
 *   - KTK supply and holders, and how evenly they hold it; balances above 10M KTK (Klaim v1 decimals artefacts)
 *     are listed and left out of every comparison
 *   - every mint grouped by its reason string (Klaim v1 "Swap completion reward", batch mints, …)
 *   - mainnet Points per wallet at the cutoff, scored like the snapshot
 *   - wallets in both cohorts, beta's share if Season 0 mints 1:1, and the collateral-days a
 *     newcomer needs to match the median beta wallet
 * Options: --exclude (["0x…"] left out of both cohorts), INDEXER_URL (default: the prod indexer).
 */
import { fetchAll, queryIndexer } from "../../utils/competitionData";
import { type Distribution, compareCohorts, mintSources } from "../../utils/krystals/cohorts";
import { buildSeason0 } from "../../utils/krystals/season0";
import { POINTS_PER_COLLATERAL_DAY, unpricedTokens } from "../../utils/leaderboard";
import { DEFAULT_INDEXER, type Season0Inputs, fetchPointsInputs, pricingFor } from "./pointsInputs";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { formatUnits, getAddress } from "viem";

const args = process.argv.slice(2);
const opt = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const readJson = <T>(path: string | undefined): T | undefined =>
  path ? (JSON.parse(readFileSync(path, "utf8")) as T) : undefined;

/** Above this, a balance is almost certainly a Klaim v1 decimals artefact (largest verified beta wallet: ~76k). */
const SUSPECT_BALANCE = 10_000_000n * 10n ** 18n;

const fmt = (units: bigint) => Number(formatUnits(units, 18)).toLocaleString("en-US", { maximumFractionDigits: 0 });
const pct = (share: number) => `${(share * 100).toFixed(1)}%`;
const date = (ts: number) => new Date(ts * 1000).toISOString().slice(0, 10);
const describe = (d: Distribution) =>
  `${d.count} wallets, ${fmt(d.total)} total, median ${fmt(d.median)}, p90 ${fmt(d.p90)}, max ${fmt(d.max)}, ` +
  `top 10 hold ${pct(d.top10Share)}, Gini ${d.gini.toFixed(2)}`;

async function main() {
  const outDir = opt("out");
  const indexerUrl = process.env.INDEXER_URL || DEFAULT_INDEXER;
  const exclude = new Set((readJson<string[]>(opt("exclude")) ?? []).map(a => getAddress(a).toLowerCase()));

  const [stats, holders, mints] = await Promise.all([
    queryIndexer<{
      krystalStatss: {
        items: {
          totalSupply: string;
          holderCount: number;
          mintCount: number;
          transfersEnabled: boolean;
          mintingEnabled: boolean;
          paused: boolean;
          lastUpdatedAt: number;
        }[];
      };
    }>(
      indexerUrl,
      `{ krystalStatss(limit: 1) { items { totalSupply holderCount mintCount transfersEnabled mintingEnabled paused lastUpdatedAt } } }`,
    ),
    fetchAll<{ address: string; balance: string; firstSeenAt: number }>(
      indexerUrl,
      "krystalHolders",
      `balance_gt: "0"`,
      "address",
      "address balance firstSeenAt",
    ),
    fetchAll<{ to: string; amount: string; reason: string; isBatch: boolean; timestamp: number }>(
      indexerUrl,
      "krystalMints",
      "",
      "timestamp",
      "to amount reason isBatch timestamp",
    ),
  ]);

  const replay = readJson<Season0Inputs>(opt("inputs"));
  const cutoff = Number(opt("cutoff") ?? 0);
  const inputs = replay ?? (await fetchPointsInputs(indexerUrl, cutoff));
  const cutoffSec = replay ? replay.cutoff : cutoff || inputs.indexer.timestamp;
  const pricing = pricingFor(inputs);
  const unpriced = unpricedTokens(inputs.swaps, pricing);
  if (unpriced.length > 0) throw new Error(`No decimals for swap token(s): ${unpriced.join(", ")}`);
  const season = buildSeason0(inputs.swaps, pricing, { cutoffSec });

  const betaBalances = new Map(holders.map(h => [h.address.toLowerCase(), BigInt(h.balance)]));
  const season0 = new Map(season.accounts.map(a => [a.account, a.krystals]));
  // Klaim v1 assumed 6-decimal collateral (× 1e12), so a claimed swap in an 18-decimal mock token (kETH) minted
  // ~1e12× too much. Flag balances no real beta activity could reach and leave them out of the comparison.
  const suspects = [...betaBalances]
    .filter(([, balance]) => balance > SUSPECT_BALANCE)
    .map(([address, balance]) => ({ address, ktk: balance.toString() }));
  const outOfComparison = new Set([...exclude, ...suspects.map(s => s.address)]);
  const comparison = compareCohorts(betaBalances, season0, POINTS_PER_COLLATERAL_DAY, outOfComparison);
  const sources = mintSources(
    mints.map(m => ({
      to: m.to,
      amount: BigInt(m.amount),
      reason: m.reason,
      isBatch: m.isBatch,
      timestamp: m.timestamp,
    })),
  );
  const top = [...betaBalances]
    .filter(([address]) => !outOfComparison.has(address))
    .sort((a, b) => (a[1] !== b[1] ? (b[1] > a[1] ? 1 : -1) : a[0] < b[0] ? -1 : 1))
    .slice(0, 25)
    .map(([address, balance]) => ({
      address,
      ktk: balance.toString(),
      season0: (season0.get(address) ?? 0n).toString(),
    }));

  const ktk = stats.krystalStatss.items[0];
  console.log(`KTK on Base (indexer, ${ktk ? date(ktk.lastUpdatedAt) : "no stats row"})`);
  if (ktk) {
    console.log(`  supply ${fmt(BigInt(ktk.totalSupply))}, ${ktk.holderCount} holders, ${ktk.mintCount} mints`);
    console.log(`  minting ${ktk.mintingEnabled ? "ON" : "off"}, transfers ${ktk.transfersEnabled ? "ON" : "off"}`);
  }
  console.log(`  beta cohort: ${describe(comparison.beta)}`);
  if (suspects.length > 0) {
    console.log(
      `  ${suspects.length} balance(s) above ${fmt(SUSPECT_BALANCE)}, likely Klaim decimals artefacts (left out of the figures above):`,
    );
    for (const s of suspects) console.log(`    ${s.address} ${fmt(BigInt(s.ktk))}`);
  }
  console.log(`\nMints by source`);
  for (const s of sources) {
    console.log(
      `  ${s.isBatch ? "batch " : "single"} "${s.reason}": ${fmt(s.total)} to ${s.wallets} wallets in ${s.mints} mints, ` +
        `${date(s.firstAt)} → ${date(s.lastAt)}`,
    );
  }
  console.log(`\nMainnet Points at ${date(cutoffSec)} (indexer block ${inputs.indexer.block})`);
  console.log(`  season 0 cohort: ${describe(comparison.season0)}`);
  console.log(`  in both cohorts: ${comparison.overlap.length}`);
  console.log(`\nIf Season 0 mints 1:1 on top of today's KTK, beta holds ${pct(comparison.betaShareAfterSeason0)}`);
  console.log(
    `A newcomer matches the median beta wallet with ${comparison.collateralDaysToMatchMedianBeta.toLocaleString(
      "en-US",
      {
        maximumFractionDigits: 0,
      },
    )} collateral-days at ${POINTS_PER_COLLATERAL_DAY} points per $1 per day ` +
      `(e.g. $1,000 for ${(comparison.collateralDaysToMatchMedianBeta / 1000).toFixed(1)} days)`,
  );

  if (outDir) {
    mkdirSync(outDir, { recursive: true });
    const report = {
      cutoff: cutoffSec,
      indexerBlock: inputs.indexer.block,
      ktk: ktk ?? null,
      comparison: JSON.parse(JSON.stringify(comparison, (_k, v) => (typeof v === "bigint" ? v.toString() : v))),
      mintSources: sources.map(s => ({ ...s, total: s.total.toString() })),
      topBetaHolders: top,
      suspectBalances: suspects,
      excluded: [...exclude],
    };
    writeFileSync(join(outDir, "beta-report.json"), `${JSON.stringify(report, null, 2)}\n`);
    console.log(`\nwrote ${join(outDir, "beta-report.json")}`);
  }
}

main().catch(e => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
