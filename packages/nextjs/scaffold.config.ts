import * as chains from "viem/chains";

export type ScaffoldConfig = {
  targetNetworks: readonly chains.Chain[];
  pollingInterval: number;
  rpcOverrides?: Record<number, string>;
  /** Chain IDs whose RPC calls should be proxied through /api/rpc/[chainId] */
  rpcProxyChains?: number[];
  walletConnectProjectId: string;
  onlyLocalBurnerWallet: boolean;
};

const scaffoldConfig = {
  // The networks on which your DApp is live. Element 0 drives the contract-name
  // type union for `useScaffoldReadContract` / `useScaffoldWriteContract`; base
  // stays first as the historical anchor of that union (mainnet has its own full
  // deployedContracts entry — reordering would change the inferred union).
  // Element 0 is NOT the runtime default network — that is the first ENABLED
  // network, getTargetNetworks()[0]. Restrict per environment with
  // NEXT_PUBLIC_ENABLED_CHAINS, which is authoritative everywhere (SSR, client,
  // localhost) and whose ORDER decides the default: production runs
  // NEXT_PUBLIC_ENABLED_CHAINS=mainnet, so mainnet is both the only network and the
  // default. A prod build (NEXT_PUBLIC_ENV=prod) with the var unset fails closed to
  // mainnet only; any other build with it unset exposes this whole list, defaulting
  // to element 0 (see utils/scaffold-eth/networks.ts:getTargetNetworks).
  targetNetworks: [chains.base, chains.mainnet, chains.sepolia, chains.hardhat],

  // The interval at which your front-end polls the RPC servers for new data
  // it has no effect if you only target the local network (default is 4000)
  pollingInterval: 30000,

  // RPC calls for these chains are proxied through /api/rpc/[chainId] so that
  // QuickNode API keys stay server-side. Set the actual URLs in env vars:
  //   RPC_URL_MAINNET, RPC_URL_BASE, RPC_URL_SEPOLIA (no NEXT_PUBLIC_ prefix!)
  rpcProxyChains: [chains.mainnet.id, chains.base.id, chains.sepolia.id],

  // Direct RPC overrides (client-side — only use for public/free endpoints)
  rpcOverrides: {
    // [chains.mainnet.id]: "https://mainnet.buidlguidl.com",
  },

  // This is ours WalletConnect's default project ID.
  // You can get your own at https://cloud.walletconnect.com
  // It's recommended to store it in an env variable:
  // .env.local for local testing, and in the Vercel/system env config for live apps.
  walletConnectProjectId: process.env.NEXT_PUBLIC_WALLET_CONNECT_PROJECT_ID || "3a8170812b534d0ff9d794f19a901d64",

  // Only show the Burner Wallet when running on hardhat network
  onlyLocalBurnerWallet: true,
} as const satisfies ScaffoldConfig;

export default scaffoldConfig;
