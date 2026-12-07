/**
 * The real implementations of run.ts's dependencies: S3 for state and published trees, the Kairos
 * indexer for inputs, and the distributor on-chain, signed by the lambda's own KMS key.
 */
import { GetObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { ethers } from "ethers";
import { krystalsSwapChains, krystalsSwapMarkets, krystalsSwapTokens } from "../../nextjs/krystals_config";
import { fetchAll, gqlString, queryIndexer } from "../../nextjs/utils/competitionData";
import { KmsSigner } from "./kms_signer";
import { pickHealthyRpcUrl } from "../shared";
import type { IndexedOrderBooks } from "../../nextjs/utils/krystals/season1";
import type { Hex, IndexedSwap, RunChain, RunIndexer, RunMainnet, RunStore } from "./run";

// ── S3 ─────────────────────────────────────────────────────────────────────────────────────────

/**
 * State and published files under one prefix per environment (`dev/`, `prod/`). `trees/*` and
 * `latest.json` must be publicly readable (the app fetches them); grant that with a bucket policy on
 * those keys, not object ACLs. `state/*` stays private.
 */
export class S3Store implements RunStore {
  private s3 = new S3Client({ region: process.env.AWS_REGION || "us-east-1" });
  constructor(
    private bucket: string,
    private prefix: string,
  ) {}

  private key(k: string) {
    return `${this.prefix}/${k}`;
  }

  async getJson<T>(key: string): Promise<T | null> {
    try {
      const res = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: this.key(key) }));
      return JSON.parse(await res.Body!.transformToString()) as T;
    } catch (e) {
      if ((e as { name?: string }).name === "NoSuchKey") return null;
      throw e;
    }
  }

  async putJsonOnce(key: string, value: unknown): Promise<boolean> {
    try {
      await this.s3.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: this.key(key),
          Body: JSON.stringify(value),
          ContentType: "application/json",
          // Trees are immutable for their root; state files are never rewritten.
          CacheControl: "public, max-age=31536000, immutable",
          IfNoneMatch: "*",
        }),
      );
      return true;
    } catch (e) {
      const err = e as { name?: string; $metadata?: { httpStatusCode?: number } };
      if (err.name === "PreconditionFailed" || err.$metadata?.httpStatusCode === 412) return false;
      throw e;
    }
  }

  async putJson(key: string, value: unknown): Promise<void> {
    await this.s3.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: this.key(key),
        Body: JSON.stringify(value),
        ContentType: "application/json",
        CacheControl: "public, max-age=60",
      }),
    );
  }

  async listKeys(prefix: string): Promise<string[]> {
    const keys: string[] = [];
    let token: string | undefined;
    do {
      const res = await this.s3.send(
        new ListObjectsV2Command({ Bucket: this.bucket, Prefix: this.key(prefix), ContinuationToken: token }),
      );
      for (const o of res.Contents ?? []) if (o.Key) keys.push(o.Key.slice(this.prefix.length + 1));
      token = res.IsTruncated ? res.NextContinuationToken : undefined;
    } while (token);
    return keys;
  }
}

// ── Indexer ────────────────────────────────────────────────────────────────────────────────────

/** Swaps in the markets that earn Krystals on each chain (krystals_config.ts), and Base KTK holders. */
export class KairosIndexer implements RunIndexer {
  constructor(private url: string) {}

  async head(chain: string) {
    const statusUrl = this.url.replace(/\/graphql\/?$/, "") + "/status";
    const res = await fetch(statusUrl);
    if (!res.ok) throw new Error(`Indexer status HTTP ${res.status}`);
    const status = (await res.json()) as Record<string, { block?: { number?: number; timestamp?: number } }>;
    const block = status[chain]?.block;
    if (typeof block?.number !== "number" || typeof block.timestamp !== "number") {
      throw new Error(`Indexer status has no ${chain} block`);
    }
    return { block: block.number, timestamp: block.timestamp };
  }

  async swaps() {
    const rows: IndexedSwap[] = [];
    const decimals: Record<string, number> = {};
    // Season 1: stablecoins at par, so a drifting price can't make one period's inputs differ between runs.
    const prices: Record<string, number> = {};
    // Season 0: the indexer's price, or par when it has none (usdPriceOrPar), as the app's Points card.
    const s0Prices: Record<string, number> = {};
    for (const { chainId, indexer: chain } of krystalsSwapChains()) {
      const earning = krystalsSwapMarkets(chainId);
      const tokens = krystalsSwapTokens(chainId);
      const markets = await fetchAll<{ marketId: string; swapToken: string }>(
        this.url,
        "marketCreateds",
        `chain: "${gqlString(chain)}"`,
        "timestamp",
        "marketId swapToken",
      );
      const ids = markets
        .filter(m => earning.has(m.marketId.toLowerCase()) && tokens.has(m.swapToken.toLowerCase()))
        .map(m => `"${gqlString(m.marketId.toLowerCase())}"`);
      if (ids.length === 0) throw new Error(`No Points markets on the indexer for ${chain}`);

      rows.push(
        ...(await fetchAll<IndexedSwap>(
          this.url,
          "swapss",
          `chain: "${gqlString(chain)}", marketId_in: [${ids.join(", ")}]`,
          "createdTimestamp",
          "originalBuyer token notionalAmount buyerCollateral entryTimestamp swapTerm status closedTimestamp rateType baseRate floatingRate netRecipient amountSettled",
        )),
      );
      const priced = await queryIndexer<{
        tokenPriceSnapshots: { items: { token: string; priceUsd: number }[] };
        tokenMetricss: { items: { token: string; decimals: number }[] };
      }>(
        this.url,
        `{ tokenPriceSnapshots(where: { chain: "${gqlString(chain)}" }, limit: 1000) { items { token priceUsd } }
           tokenMetricss(where: { chain: "${gqlString(chain)}" }, limit: 1000) { items { token decimals } } }`,
      );
      for (const i of priced.tokenMetricss.items) decimals[i.token.toLowerCase()] = Number(i.decimals);
      for (const token of tokens) prices[token] = 1;
      for (const i of priced.tokenPriceSnapshots.items) {
        const price = Number(i.priceUsd ?? 0);
        s0Prices[i.token.toLowerCase()] = price > 0 ? price : 1;
      }
      for (const token of tokens) s0Prices[token] ??= 1;
    }
    return {
      rows: rows.map(r => ({
        ...r,
        entryTimestamp: Number(r.entryTimestamp),
        swapTerm: Number(r.swapTerm),
        closedTimestamp: r.closedTimestamp === null ? null : Number(r.closedTimestamp),
        rateType: Number(r.rateType),
        netRecipient: r.netRecipient === null ? null : Number(r.netRecipient),
      })),
      decimals,
      prices,
      s0Prices,
    };
  }

  async orderBooks(): Promise<IndexedOrderBooks> {
    const [collateral, fills, series] = await Promise.all([
      fetchAll<IndexedOrderBooks["collateral"][number]>(
        this.url,
        "orderBookCollaterals",
        "",
        "timestamp",
        "book expiry account kind amount timestamp",
      ),
      fetchAll<IndexedOrderBooks["fills"][number]>(
        this.url,
        "orderBookFills",
        "",
        "timestamp",
        "id book expiry maker taker makerSide notional indexAtFill fixedLeg indexUnits fee rebate timestamp txHash",
      ),
      fetchAll<IndexedOrderBooks["series"][number]>(
        this.url,
        "orderBookSeriess",
        "",
        "expiry",
        "book expiry indexLo indexHi settlementIndex finalizedAt",
      ),
    ]);
    return {
      collateral: collateral.map(c => ({ ...c, expiry: Number(c.expiry), timestamp: Number(c.timestamp) })),
      fills: fills.map(f => ({
        ...f,
        expiry: Number(f.expiry),
        makerSide: Number(f.makerSide),
        timestamp: Number(f.timestamp),
      })),
      series: series.map(s => ({
        ...s,
        expiry: Number(s.expiry),
        settlementIndex: s.settlementIndex ?? null,
        finalizedAt: s.finalizedAt === null || s.finalizedAt === undefined ? null : Number(s.finalizedAt),
      })),
    };
  }

  /** KTK balances on Base as of `cutoffSec`, folded from every Transfer (mints included) before it. */
  async ktkBalancesAt(cutoffSec: number) {
    const transfers = await fetchAll<{ from: string; to: string; amount: string }>(
      this.url,
      "krystalTransfers",
      `timestamp_lt: ${Math.floor(cutoffSec)}`,
      "timestamp",
      "from to amount",
    );
    const balances = new Map<string, bigint>();
    for (const t of transfers) {
      const amount = BigInt(t.amount);
      const from = t.from.toLowerCase();
      const to = t.to.toLowerCase();
      if (from !== ZERO_ADDRESS) balances.set(from, (balances.get(from) ?? 0n) - amount);
      if (to !== ZERO_ADDRESS) balances.set(to, (balances.get(to) ?? 0n) + amount);
    }
    for (const [account, balance] of balances) {
      if (balance < 0n) throw new Error(`KTK history gives ${account} a negative balance; indexer incomplete`);
      if (balance === 0n) balances.delete(account);
    }
    return balances;
  }
}

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
/** EIP-7702 delegation designator: an EOA with code, still controlled by its key on every chain. */
const DELEGATION_PREFIX = "0xef0100";

/**
 * Contract checks on mainnet. The provider is opened only when a check is needed, and a check refuses
 * to run on a public fallback RPC: its answer is recorded once and decides where a wallet's Krystals
 * go for good, so it must come from the primary (ETH_NODE_URL_MAINNET) or Alchemy.
 */
export function mainnetAccounts(): RunMainnet {
  let provider: Promise<ethers.JsonRpcProvider> | null = null;
  const trusted = [process.env.ETH_NODE_URL_MAINNET, process.env.ALCHEMY_API_KEY].filter(Boolean).length;
  const open = async () => {
    const { url, tier } = await pickHealthyRpcUrl("mainnet");
    if (tier >= trusted) throw new Error("only a public mainnet RPC is reachable; contract checks wait for the primary");
    return new ethers.JsonRpcProvider(url, 1, { staticNetwork: true });
  };
  return {
    isContract: async address => {
      provider ??= open();
      const code = await (await provider).getCode(address);
      return code !== "0x" && !code.toLowerCase().startsWith(DELEGATION_PREFIX);
    },
  };
}

// ── Chain ──────────────────────────────────────────────────────────────────────────────────────

const DISTRIBUTOR_ABI = [
  "function merkleRoot() view returns (bytes32)",
  "function totalCumulative() view returns (uint256)",
  "function maxTotalCumulative() view returns (uint256)",
  "function rootPoster() view returns (address)",
  "function setRoot(bytes32 newRoot, uint256 newTotalCumulative)",
];

export async function distributorChain(network: string, chainId: number, distributor: Hex, kmsKeyId: string): Promise<RunChain> {
  const { url } = await pickHealthyRpcUrl(network);
  const provider = new ethers.JsonRpcProvider(url, chainId, { staticNetwork: true });
  const signer = new KmsSigner(kmsKeyId);
  await signer.init();
  const contract = new ethers.Contract(distributor, DISTRIBUTOR_ABI, signer.connect(provider));
  const poster = (await contract.rootPoster()) as string;
  if (poster.toLowerCase() !== (await signer.getAddress()).toLowerCase()) {
    throw new Error(`distributor root poster ${poster} is not this lambda's KMS signer ${await signer.getAddress()}`);
  }
  return {
    chainId,
    distributor,
    merkleRoot: async () => (await contract.merkleRoot()) as Hex,
    totalCumulative: async () => (await contract.totalCumulative()) as bigint,
    maxTotalCumulative: async () => (await contract.maxTotalCumulative()) as bigint,
    setRoot: async (root, total) => {
      const tx = await contract.setRoot(root, total);
      const receipt = await tx.wait(1);
      if (!receipt || receipt.status !== 1) throw new Error(`setRoot ${tx.hash} reverted`);
      return tx.hash as string;
    },
  };
}
