import type { NextConfig } from "next";
import path from "node:path";

// VULN-007: Use non-NEXT_PUBLIC_ prefix — only read server-side in next.config.ts
const FLAG_TURN_OFF_CSP = process.env.FLAG_TURN_OFF_CSP === "true";

const originMap: Record<string, string> = {
  production: "https://kairosswap.com",
  development: "https://dev.kairosswap.com",
  localhost: "http://localhost:3000",
};
const allowedOrigin = (origin: string | undefined) => originMap?.[origin || ""] || originMap["production"];

// Cloudflare Turnstile (contact form captcha) — loads api.js and renders in an iframe,
// so it must be allowed in both script-src and frame-src.
const cloudflareTurnstile = "https://challenges.cloudflare.com";

// Formo analytics disabled — re-add "https://*.formo.so" here if it is ever restored.
const scriptSrc = ["https://kairosswap.com", cloudflareTurnstile];

const isLocalhost = process.env.NEXT_PUBLIC_ENV === "localhost";

const connectSrc = [
  "https://kairosswap.com",
  "https://ipinfo.io",
  // Localhost URLs only in local dev — prevents XSS from probing user's local services
  ...(isLocalhost ? ["http://127.0.0.1:8545", "http://localhost:8545", "http://localhost:42069"] : []),
  // Keyless public RPC fallbacks behind the /api/rpc proxy (services/web3/wagmiConfig.tsx),
  // one per chain — keep in sync with utils/scaffold-eth/networks.ts:PUBLIC_RPC_URLS. Missing
  // one here silently blocks that chain's fallback ("Refused to connect … violates the
  // document's Content Security Policy") and every read behind it fails outright.
  "https://eth.drpc.org",
  "https://base.drpc.org",
  "https://sepolia.drpc.org",
  // viem's bare http() defaults, the tier after the public fallback.
  "https://eth.merkle.io",
  "https://mainnet.base.org",
  "https://api.kairosswap.com",
  "https://apidev.kairosswap.com",
  "https://idx.kairosswap.com",
  "https://idxdev.kairosswap.com",
  // Hyperliquid's public info API: the funding order book chart's predicted funding (useHyperliquidPredictedFunding).
  "https://api.hyperliquid.xyz",
  // Krystals claim trees and latest.json (NEXT_PUBLIC_KRYSTALS_TREE_URL). Blocked, every claim
  // shows "Claims open soon" because the tree fetch fails.
  "https://kairos-krystals.s3.amazonaws.com",
  "https://explorer-api.walletconnect.com",
  "https://pulse.walletconnect.org",
  // WalletConnect relay + RPC (both domains: the SDK falls back from .org to .com). Without the
  // relay socket, every wallet RainbowKit connects over WalletConnect fails to connect.
  "wss://relay.walletconnect.org",
  "wss://relay.walletconnect.com",
  "https://rpc.walletconnect.org",
  "https://rpc.walletconnect.com",
  "https://euc.li",
  // Formo analytics disabled — re-add "https://*.formo.so" here if it is ever restored.
];

// const devOnlyFrameSrc = APP_ENV === "dev" ? ["https://app.netlify.com"] : [];

const frameSrc = [
  "https://kairosswap.com",
  cloudflareTurnstile,
  // WalletConnect Verify API, loaded in an iframe to attest the dapp's domain to the wallet.
  "https://verify.walletconnect.org",
  "https://verify.walletconnect.com",
  // ...devOnlyFrameSrc,
];

// Safe{Wallet} runs the app as a Safe App inside its iframe (see utils/safeWallet.ts). These are
// the only origins allowed to embed the page; every other embedder is still refused.
const safeAppOrigins = ["https://app.safe.global"];

const imgSrc = [
  "https://kairosswap.com",
  "https://alliance.xyz",
  "https://euc.li",
  "https://explorer-api.walletconnect.com",
];

const cspHeader = `
    default-src 'self';
    frame-src 'self' ${frameSrc.join(" ")};
    frame-ancestors ${safeAppOrigins.join(" ")};
    script-src 'self' 'unsafe-eval' 'unsafe-inline' ${scriptSrc.join(" ")};
    style-src 'self' 'unsafe-inline';
    img-src 'self' blob: data: ${imgSrc.join(" ")};
    connect-src 'self' ${connectSrc.join(" ")};
    font-src 'self';
    object-src 'none';
    base-uri 'self';
    form-action 'self';
    block-all-mixed-content;
    upgrade-insecure-requests;
`;

const nextConfig: NextConfig = {
  reactStrictMode: true,
  devIndicators: false,
  // Workspace package consumed as TypeScript source (app/api/mcp).
  transpilePackages: ["@kairosswap/mcp"],
  // VULN-014: Strip console.log/warn in production builds (keep console.error for debugging)
  compiler: {
    removeConsole: process.env.NODE_ENV === "production" ? { exclude: ["error"] } : false,
  },
  typescript: {
    ignoreBuildErrors: process.env.NEXT_PUBLIC_IGNORE_BUILD_ERROR === "true",
  },
  eslint: {
    ignoreDuringBuilds: process.env.NEXT_PUBLIC_IGNORE_BUILD_ERROR === "true",
  },
  webpack: config => {
    config.resolve.fallback = { fs: false, net: false, tls: false };
    config.externals.push("pino-pretty", "lokijs", "encoding");
    // One copy of the Safe Apps SDK for everyone: @safe-global/safe-apps-provider `require`s it
    // (CommonJS build) while wagmi's Safe connector and utils/safeWallet.ts `import()` it (ESM
    // build). Resolve all of them to the ESM build. Never the CommonJS one: wagmi's connector is
    // strict ESM ("type": "module"), so webpack hands its `import()` of a CommonJS file the whole
    // `module.exports` as `default` — `new SDK()` then throws "SDK is not a constructor", the
    // connector never connects, and RainbowKit sits on "Opening Safe..." inside the Safe iframe.
    // A `require` of the ESM build gets its named exports, which is all the provider reads.
    const safeSdkCjs = require.resolve("@safe-global/safe-apps-sdk");
    const safeSdkEsm = safeSdkCjs.replace(/dist[\\/]cjs[\\/]index\.js$/, path.join("dist", "esm", "index.js"));
    if (safeSdkEsm === safeSdkCjs) throw new Error(`Unexpected @safe-global/safe-apps-sdk entry: ${safeSdkCjs}`);
    config.resolve.alias["@safe-global/safe-apps-sdk$"] = safeSdkEsm;
    return config;
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          {
            key: "Content-Security-Policy",
            value: FLAG_TURN_OFF_CSP ? "" : cspHeader.replace(/\n/g, ""),
          },
          // TODO experiment with this to see if weird Download prompt goes away
          // https://linear.app/rocko/issue/ROC-342
          //   {
          //     key: 'Content-Type',
          //     value: 'application/javascript',
          //   },
          {
            key: "X-Content-Type-Options",
            value: "nosniff",
          },
          // No X-Frame-Options: it has no allowlist form, so it cannot admit the Safe origins
          // above while refusing everyone else. Browsers that understand `frame-ancestors`
          // ignore X-Frame-Options anyway, and the CSP carries the same DENY for every
          // origin not listed in safeAppOrigins.
          {
            key: "X-XSS-Protection",
            value: "1; mode=block",
          },
          {
            key: "Referrer-Policy",
            value: "strict-origin-when-cross-origin",
          },
          {
            key: "Permissions-Policy",
            value: "camera=(), microphone=(), geolocation=()",
          },
        ],
      },
      {
        source: "/:path*",
        has: [
          {
            type: "host",
            value: "kairosswap.com",
          },
        ],
        headers: [
          {
            key: "Strict-Transport-Security",
            value: "max-age=63072000; includeSubDomains; preload",
          },
        ],
      },
      {
        // /api/public/* and /api/mcp are open to any origin (below); every other API keeps the kairosswap.com
        // CORS origin.
        source: "/api/:path((?!public/|mcp$).*)",
        headers: [
          {
            key: "Content-Type",
            value: "application/json",
          },
          {
            key: "Access-Control-Allow-Origin",
            value: allowedOrigin(process.env.NEXT_PUBLIC_ENV),
          },
          {
            key: "Access-Control-Allow-Methods",
            value: "GET, POST, PUT, DELETE, OPTIONS",
          },
          {
            key: "Access-Control-Allow-Headers",
            value: "Content-Type, Authorization",
          },
        ],
      },
      {
        source: "/api/public/:path*",
        headers: [
          {
            key: "Content-Type",
            value: "application/json",
          },
          {
            key: "Access-Control-Allow-Origin",
            value: "*",
          },
          {
            key: "Access-Control-Allow-Methods",
            value: "GET, OPTIONS",
          },
        ],
      },
      {
        // Hosted MCP server (app/api/mcp): any origin, so browser-based MCP clients can connect.
        source: "/api/mcp",
        headers: [
          {
            key: "Access-Control-Allow-Origin",
            value: "*",
          },
          {
            key: "Access-Control-Allow-Methods",
            value: "GET, POST, DELETE, OPTIONS",
          },
          {
            key: "Access-Control-Allow-Headers",
            value: "Content-Type, Accept, Authorization, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID",
          },
          {
            key: "Access-Control-Expose-Headers",
            value: "Mcp-Session-Id",
          },
        ],
      },
    ];
  },
};

const isIpfs = process.env.NEXT_PUBLIC_IPFS_BUILD === "true";

if (isIpfs) {
  nextConfig.output = "export";
  nextConfig.trailingSlash = true;
  nextConfig.images = {
    unoptimized: true,
  };
}

module.exports = nextConfig;
