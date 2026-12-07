import { ethers } from "ethers";
import { getSecrets } from "./secretsManager";
import { notifyFallback } from "./logger";

export interface NetworkConfig {
  rpcUrl: string;
  chainId: number;
}

export const NETWORK_CONFIGS: Record<string, NetworkConfig> = {
  sepolia: {
    rpcUrl: process.env.ETH_NODE_URL_SEPOLIA || "",
    chainId: 11155111,
  },
  mainnet: {
    rpcUrl: process.env.ETH_NODE_URL_MAINNET || "",
    chainId: 1,
  },
  base: {
    rpcUrl: process.env.ETH_NODE_URL_BASE || "",
    chainId: 8453,
  },
  arbitrum: {
    rpcUrl: process.env.ETH_NODE_URL_ARBITRUM || "",
    chainId: 42161,
  },
  optimism: {
    rpcUrl: process.env.ETH_NODE_URL_OPTIMISM || "",
    chainId: 10,
  },
};

// Public fallback RPCs. Latest-state only — none are archive nodes, so
// historical lookbacks past ~128 blocks will fail here and surface as
// RPC errors rather than silent bad data.
const PUBLIC_RPCS: Record<string, string[]> = {
  mainnet: ["https://ethereum-rpc.publicnode.com", "https://eth.llamarpc.com"],
  base: ["https://mainnet.base.org", "https://base-rpc.publicnode.com"],
  sepolia: ["https://ethereum-sepolia-rpc.publicnode.com"],
  arbitrum: ["https://arb1.arbitrum.io/rpc", "https://arbitrum-one-rpc.publicnode.com"],
  optimism: ["https://mainnet.optimism.io", "https://optimism-rpc.publicnode.com"],
};

const ALCHEMY_SUBDOMAINS: Record<string, string> = {
  mainnet: "eth-mainnet",
  base: "base-mainnet",
  sepolia: "eth-sepolia",
  arbitrum: "arb-mainnet",
  optimism: "opt-mainnet",
};

function alchemyUrl(network: string): string | undefined {
  const key = process.env.ALCHEMY_API_KEY;
  const subdomain = ALCHEMY_SUBDOMAINS[network];
  if (!key || !subdomain) return undefined;
  return `https://${subdomain}.g.alchemy.com/v2/${key}`;
}

/** Strip the path component so leaked logs can't be replayed against the provider. */
export function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}/<redacted>`;
  } catch {
    return "<unparseable>";
  }
}

/**
 * Ordered fallback URL list for a network:
 *   1. Primary (env / Secrets Manager — QuikNode today)
 *   2. Alchemy (if ALCHEMY_API_KEY is set; archive-capable on mainnet)
 *   3. Public RPC list (full-node only, no archive)
 */
export function resolveRpcUrls(network: string): string[] {
  const cfg = NETWORK_CONFIGS[network];
  const envKey = `ETH_NODE_URL_${network.toUpperCase()}`;
  const primary = (process.env as Record<string, string | undefined>)[envKey] || cfg?.rpcUrl || "";
  return [primary, alchemyUrl(network), ...(PUBLIC_RPCS[network] ?? [])].filter(
    (u): u is string => !!u,
  );
}

export interface RpcPick {
  url: string;
  tier: number; // 0 = primary, 1 = alchemy, 2+ = public
}

/**
 * Probe each candidate URL with eth_blockNumber and return the first that
 * responds within 4s. Posts a Slack warning when a non-primary tier is
 * selected so on-call sees the degradation. The caller constructs its own
 * provider/transport from the returned URL — keeping ethers/viem types
 * local to each lambda's node_modules.
 */
export async function pickHealthyRpcUrl(network: string): Promise<RpcPick> {
  const cfg = NETWORK_CONFIGS[network];
  if (!cfg) throw new Error(`Unknown network: ${network}`);

  const candidates = resolveRpcUrls(network);
  if (candidates.length === 0) throw new Error(`No RPC URLs configured for ${network}`);

  const errors: string[] = [];
  for (let i = 0; i < candidates.length; i++) {
    const url = candidates[i];
    let probe: ethers.JsonRpcProvider | undefined;
    try {
      probe = new ethers.JsonRpcProvider(url, cfg.chainId, { staticNetwork: true });
      await Promise.race([
        probe.getBlockNumber(),
        new Promise((_, reject) => setTimeout(() => reject(new Error("rpc probe timeout")), 4000)),
      ]);
      console.log(`[rpc] ${network} -> ${redactUrl(url)} (tier ${i})`);
      probe.destroy();
      if (i > 0) {
        const tierName = i === 1 ? "Alchemy" : "public RPC";
        notifyFallback(
          `*${network}* primary RPC failed — using *${tierName}* (\`${redactUrl(url)}\`).\n` +
            `Primary error: \`${errors[0] ?? "unknown"}\``,
        );
      }
      return { url, tier: i };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.warn(`[rpc] ${network} candidate failed: ${redactUrl(url)} (${msg})`);
      errors.push(`${redactUrl(url)}: ${msg}`);
      probe?.destroy();
    }
  }
  notifyFallback(
    `*${network}* — ALL RPC candidates failed (${candidates.length} tried). Service is degraded.`,
  );
  throw new Error(
    `No working RPC for ${network} across ${candidates.length} candidates: ${errors.join("; ")}`,
  );
}

/**
 * Initialize secrets from AWS Secrets Manager and populate process.env + NETWORK_CONFIGS.
 */
export async function initializeSecrets(secretName: string): Promise<Record<string, string>> {
  const secrets = await getSecrets(secretName);

  for (const [key, value] of Object.entries(secrets)) {
    if (value) {
      process.env[key] = value;
    }
  }

  // Update NETWORK_CONFIGS rpcUrls
  const rpcMapping: Record<string, string> = {
    sepolia: secrets.ETH_NODE_URL_SEPOLIA,
    mainnet: secrets.ETH_NODE_URL_MAINNET,
    base: secrets.ETH_NODE_URL_BASE,
    arbitrum: secrets.ETH_NODE_URL_ARBITRUM,
    optimism: secrets.ETH_NODE_URL_OPTIMISM,
  };

  for (const [network, url] of Object.entries(rpcMapping)) {
    if (url && NETWORK_CONFIGS[network]) {
      NETWORK_CONFIGS[network].rpcUrl = url;
    }
  }

  return secrets;
}
