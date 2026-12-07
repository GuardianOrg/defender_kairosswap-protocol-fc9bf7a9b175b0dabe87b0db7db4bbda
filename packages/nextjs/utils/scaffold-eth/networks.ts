import * as chains from "viem/chains";
import scaffoldConfig from "~~/scaffold.config";
import { IS_PROD_BUILD } from "~~/services/store/marketFilterStore";

type ChainAttributes = {
  // color | [lightThemeColor, darkThemeColor]
  color: string | [string, string];
  // Used to fetch price by providing mainnet token address
  // for networks having native currency other than ETH
  nativeCurrencyTokenAddress?: string;
};

export type ChainWithAttributes = chains.Chain & Partial<ChainAttributes>;
export type AllowedChainIds = (typeof scaffoldConfig.targetNetworks)[number]["id"];

/**
 * chainId → the `chain` value the Ponder indexer stamps on every row (its chain keys in
 * packages/indexer/ponder.config.ts). Keyed by id because viem's display name is not that key:
 * mainnet is "Ethereum" to viem but "mainnet" to the indexer.
 */
export const INDEXER_CHAIN_NAMES: Record<number, string> = {
  [chains.mainnet.id]: "mainnet",
  [chains.base.id]: "base",
  [chains.sepolia.id]: "sepolia",
  [chains.hardhat.id]: "hardhat",
};

/** The indexer's `chain` filter value for a network. Unindexed chains fall back to the lowercased name. */
export const indexerChainName = (network: { id: number; name: string }): string =>
  INDEXER_CHAIN_NAMES[network.id] ?? network.name.toLowerCase();

/** Inverse of `indexerChainName` — the chain id behind an indexer `chain` value, if indexed. */
export const chainIdFromIndexerName = (chain: string): number | undefined => {
  const match = Object.entries(INDEXER_CHAIN_NAMES).find(([, name]) => name === chain.toLowerCase());
  return match ? Number(match[0]) : undefined;
};

// Keyless, CORS-enabled public RPC endpoints, used only as the browser's last-resort
// fallback behind the /api/rpc proxy (services/web3/wagmiConfig.tsx) and for the
// one-shot native-currency price read. Keyed provider URLs never belong here: anything
// referenced from client code ships in the bundle and is visible in every viem error
// (`URL: https://…/v2/<key>`). The paid, keyed upstreams live server-side in
// RPC_URL_* and are only reachable through the proxy. Keep in sync with the
// connect-src list in next.config.ts.
export const PUBLIC_RPC_URLS: Record<number, string> = {
  [chains.mainnet.id]: "https://eth.drpc.org",
  [chains.base.id]: "https://base.drpc.org",
  [chains.sepolia.id]: "https://sepolia.drpc.org",
};

export const getPublicRpcUrl = (chainId: number): string | undefined => PUBLIC_RPC_URLS[chainId];

export const NETWORKS_EXTRA_DATA: Record<string, ChainAttributes> = {
  [chains.hardhat.id]: {
    color: "#b8af0c",
  },
  [chains.mainnet.id]: {
    color: "#ff8b9e",
  },
  [chains.sepolia.id]: {
    color: ["#5f4bb6", "#87ff65"],
  },
  [chains.gnosis.id]: {
    color: "#48a9a6",
  },
  [chains.polygon.id]: {
    color: "#2bbdf7",
    nativeCurrencyTokenAddress: "0x7D1AfA7B718fb893dB30A3aBc0Cfc608AaCfeBB0",
  },
  [chains.polygonMumbai.id]: {
    color: "#92D9FA",
    nativeCurrencyTokenAddress: "0x7D1AfA7B718fb893dB30A3aBc0Cfc608AaCfeBB0",
  },
  [chains.optimismSepolia.id]: {
    color: "#f01a37",
  },
  [chains.optimism.id]: {
    color: "#f01a37",
  },
  [chains.arbitrumSepolia.id]: {
    color: "#28a0f0",
  },
  [chains.arbitrum.id]: {
    color: "#28a0f0",
  },
  [chains.fantom.id]: {
    color: "#1969ff",
  },
  [chains.fantomTestnet.id]: {
    color: "#1969ff",
  },
  [chains.scrollSepolia.id]: {
    color: "#fbebd4",
  },
  [chains.celo.id]: {
    color: "#FCFF52",
  },
  [chains.celoAlfajores.id]: {
    color: "#476520",
  },
  [chains.base.id]: {
    color: "#0052ff",
  },
};

/**
 * Gives the block explorer transaction URL, returns empty string if the network is a local chain
 */
export function getBlockExplorerTxLink(chainId: number, txnHash: string) {
  const chainNames = Object.keys(chains);

  const targetChainArr = chainNames.filter(chainName => {
    const wagmiChain = chains[chainName as keyof typeof chains];
    return wagmiChain.id === chainId;
  });

  if (targetChainArr.length === 0) {
    return "";
  }

  const targetChain = targetChainArr[0] as keyof typeof chains;
  const blockExplorerTxURL = chains[targetChain]?.blockExplorers?.default?.url;

  if (!blockExplorerTxURL) {
    return "";
  }

  return `${blockExplorerTxURL}/tx/${txnHash}`;
}

/**
 * Gives the block explorer URL for a given address.
 * Defaults to Etherscan if no (wagmi) block explorer is configured for the network.
 */
export function getBlockExplorerAddressLink(network: chains.Chain, address: string) {
  const blockExplorerBaseURL = network.blockExplorers?.default?.url;
  if (network.id === chains.hardhat.id) {
    return `/blockexplorer/address/${address}`;
  }

  if (!blockExplorerBaseURL) {
    return `https://etherscan.io/address/${address}`;
  }

  return `${blockExplorerBaseURL}/address/${address}`;
}

/**
 * Networks a prod build (NEXT_PUBLIC_ENV="prod") falls back to when NEXT_PUBLIC_ENABLED_CHAINS
 * is unset or matches nothing. Prod is Ethereum mainnet; a missing or typo'd env var must
 * never widen that to every chain in scaffold.config.
 */
const PROD_FALLBACK_NETWORKS: readonly chains.Chain[] = [chains.mainnet];

/**
 * `localStorage.isDev === "true"`, tolerating browsers that throw on storage access
 * (e.g. a framed app with third-party storage blocked). Client-only — callers must
 * already be past a `window` check.
 *
 * Note: this flag does NOT widen the network list (see getTargetNetworks). It is shared
 * with the geo/launch bypasses, and a teammate who sets it for those must not silently
 * gain chains the deployment does not expose.
 */
export const isDevFlagSet = (): boolean => {
  try {
    return localStorage.getItem("isDev") === "true";
  } catch {
    return false;
  }
};

/**
 * `NEXT_PUBLIC_ENABLED_CHAINS` resolved once against `scaffoldConfig.targetNetworks`, **in the
 * order the env var lists them** — so element 0 is the network the operator named first and
 * therefore the deployment's default (see getTargetNetworks). Tokens are a chain id, viem's
 * display name ("ethereum") or the indexer's key ("mainnet"), so "mainnet" and "ethereum"
 * both select chain 1. Unknown tokens and duplicates are dropped; an env var that is unset
 * or matches nothing yields an empty list, which callers treat as "not configured".
 *
 * Resolved at module load: the var is a build-time constant on the client (Next.js inlines
 * NEXT_PUBLIC_*) and fixed for the process on the server, and getTargetNetworks() runs on
 * every render of the network switcher.
 */
const ENV_ENABLED_NETWORKS: readonly chains.Chain[] = (() => {
  const envList = process.env.NEXT_PUBLIC_ENABLED_CHAINS;
  if (!envList) return [];

  const picked: chains.Chain[] = [];
  for (const token of envList.split(",").map(s => s.trim().toLowerCase())) {
    if (!token) continue;
    const match = scaffoldConfig.targetNetworks.find(
      n => String(n.id) === token || n.name.toLowerCase() === token || indexerChainName(n) === token,
    );
    if (match && !picked.some(p => p.id === match.id)) picked.push(match);
  }
  return picked;
})();

/**
 * True when NEXT_PUBLIC_ENABLED_CHAINS names at least one real network — i.e. the operator
 * has stated which chains this deployment exposes, so nothing may widen past that list.
 */
export const hasExplicitChainAllowlist = (): boolean => ENV_ENABLED_NETWORKS.length > 0;

/**
 * Returns the networks the UI should expose, filtered for the current environment. Element 0
 * is the deployment's default network: what the store seeds the browse network with, what
 * the markets page's network filter shows first, and what wagmi resolves a chainId-less read
 * against (services/web3/wagmiConfig.tsx).
 *
 * Precedence (first match wins):
 *   1. `NEXT_PUBLIC_ENABLED_CHAINS` set → exactly those networks, in the order the var lists
 *      them (comma-separated chain ids or names — viem's or the indexer's, so "mainnet" and
 *      "ethereum" both select chain 1 — e.g. "mainnet,sepolia" or "1,11155111"). The var is
 *      authoritative everywhere: SSR and client, deployed and localhost. Naming one chain is
 *      how a deployment goes single-chain — the network switcher and the markets network
 *      filter hide themselves at one enabled network.
 *   2. Unset (or matching nothing): prod builds fail closed to `PROD_FALLBACK_NETWORKS`
 *      (mainnet only); every other build — localhost included — exposes all
 *      `scaffoldConfig.targetNetworks`, which is what local development wants by default.
 *
 * Deliberately env-only and free of `window`/localStorage reads, so the server and the client
 * always render the same network list (no hydration mismatch) and what a developer sees
 * locally is what that env var produces in a deploy. To work on a different set of chains
 * locally, edit `NEXT_PUBLIC_ENABLED_CHAINS` in `.env.local` (unset = everything) rather than
 * relying on a runtime flag. `localStorage.isDev` no longer widens the list: it is shared with
 * the geo and launch bypasses, and setting it for those must not hand a tester chains the
 * deployment does not expose.
 *
 * Per-environment setup (Amplify console env vars, per branch):
 *   - production (main): NEXT_PUBLIC_ENV=prod and NEXT_PUBLIC_ENABLED_CHAINS=mainnet
 *   - dev / preview: NEXT_PUBLIC_ENABLED_CHAINS=base,sepolia (or leave unset for everything)
 *
 * @returns targetNetworks array, including extra metadata from NETWORKS_EXTRA_DATA
 */
/**
 * Every network the app is built with (scaffold.config), enabled or not, with its attributes: for a product
 * that lives on its own chain whatever NEXT_PUBLIC_ENABLED_CHAINS allows (the order book, on Base).
 */
export function getAllNetworks(): ChainWithAttributes[] {
  return scaffoldConfig.targetNetworks.map(n => ({ ...n, ...NETWORKS_EXTRA_DATA[n.id] }));
}

export function getTargetNetworks(): ChainWithAttributes[] {
  const withMeta = (list: readonly chains.Chain[]): ChainWithAttributes[] =>
    list.map(n => ({ ...n, ...NETWORKS_EXTRA_DATA[n.id] }));

  if (ENV_ENABLED_NETWORKS.length > 0) return withMeta(ENV_ENABLED_NETWORKS);

  return withMeta(IS_PROD_BUILD ? PROD_FALLBACK_NETWORKS : scaffoldConfig.targetNetworks);
}
