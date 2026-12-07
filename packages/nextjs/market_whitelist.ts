/**
 * Market allowlist — the markets the app is willing to SHOW, keyed by chain id.
 *
 * Prod builds (NEXT_PUBLIC_ENV="prod") enforce it unconditionally and fail closed: a chain
 * with no entries lists no markets. Every other build shows all markets unless the dev-only
 * "Prod Only" toggle is on. Read through `utils/marketWhitelist.ts`, never directly.
 *
 * Each createMarket call mints a pair — BUY_FIXED then BUY_FLOATING — so ids come in twos.
 * Params and oracle wiring per row live in `packages/hardhat/tasks/prodMarkets.config.ts`;
 * the LIVE block / tx for each pair is recorded above its config row.
 */
export const MARKET_WHITELIST: Readonly<Record<number, readonly `0x${string}`[]>> = {
  // ── Ethereum mainnet ─────────────────────────────────────────────────────────────────
  1: [
    // USDC-AAVE-V3-1D — Aave V3 USDC variable borrow, 1d term, 8x leverage, early exit OFF.
    // Recreated 2026-09-27 (block 26070526) on the same 24h-TWAR base-rate stack and 1d
    // signal-engine premium oracle; the earlier pairs it replaced are in RETIRED_MARKETS below.
    "0xa2642747404294d3a1fbde13d151c2462ee9a8adbc6dfa0b5e45c438af088743", // BUY_FIXED
    "0xf294505ae8b1a5c1da4a957e544c50a043d6d886d099e1368f3b075f916203f4", // BUY_FLOATING

    // USDT-AAVE-V3-1D — Aave V3 USDT variable borrow, 1d term, 8x leverage (2026-09-23, block
    // 26044142). USDC 1d params on the USDT 24h-TWAR stack, own 1d signal-engine premium oracle.
    "0x39731cdcee9683458e3379aafe1fbc7bba9e2fcadca796542d19d9c5bf46da33", // BUY_FIXED
    "0x7c5623cdbe5bdca847908018c03def30b1f0f61a85750672ca5382e50d7f7a8b", // BUY_FLOATING

    // USDC-AAVE-V3-30D — Aave V3 USDC variable borrow, 30d term, 2x leverage (2026-09-09).
    "0x97cfc9d38d152bb8b35b639d5481d30c9b70ab17f76f1fddb94055a237bf0587", // BUY_FIXED
    "0x9c30c90d3ea124db8143387644875426bdfa54fd595fcda987afe70141c60019", // BUY_FLOATING

    // USDT-AAVE-V3-30D — Aave V3 USDT variable borrow, 30d term, 2x leverage.
    "0x336f2237e0d0262eba42dc1c66764c5d0373540b02889428ad7c1fac284ff540", // BUY_FIXED
    "0x5e270d3286e5e62338fe88e1addef04a365306836637b86ab12a97853b16c11d", // BUY_FLOATING

    // 60d / 90d — recreated 2026-09-16 on the 24h-TWAR base-rate stacks (12h spacing). The
    // 2026-09-14 pairs on the 12h wrappers were never released and are intentionally NOT listed:
    //   USDC 60d 0x89cd70ff…de91ab / 0xd2838964…49e5b0   USDC 90d 0x909f2565…9922a7 / 0xb2afde87…d5719
    //   USDT 60d 0x7d52ade5…f064c5 / 0x8f9f55e6…cb38c93  USDT 90d 0x4f2fe2f5…235e476 / 0xe0190194…522398

    // USDC-AAVE-V3-60D — Aave V3 USDC variable borrow, 60d term, 2x leverage (2026-09-16, block 25991514).
    "0x9d9e88523713d7763355c54902849e01cf6f060b4192685da1c5702352681145", // BUY_FIXED
    "0xc7f028812d82af6187bd91b1d98bfa584c6c5e6fc67ef0c7113dec4b3568bf39", // BUY_FLOATING

    // USDC-AAVE-V3-90D — Aave V3 USDC variable borrow, 90d term, 1.75x leverage (2026-09-16, block 25991516).
    "0x4dc873d1f693e61f4eb2d0ac3ec07f09c0ff5a4085709972bee831b2b393a2b3", // BUY_FIXED
    "0xddd4b995e7822c2002c3b13b401886d0a4ad7f1f3f70cbecfefd7f09d9ba1c8d", // BUY_FLOATING

    // USDT-AAVE-V3-60D — Aave V3 USDT variable borrow, 60d term, 2x leverage (2026-09-16, block 25991518).
    "0x0089d09f47f5dfda286e2469abf2213d9c4c6a8673294919cc3d1d824752ae53", // BUY_FIXED
    "0x314a0a03d90f780be8d997299ce6dbc4ae76139a531285cb9a2c4eb93656a726", // BUY_FLOATING

    // USDT-AAVE-V3-90D — Aave V3 USDT variable borrow, 90d term, 1.75x leverage (2026-09-16, block 25991520).
    "0xd0dfd0821124235a0c0835e0ef5acbc0fb86186bc189a16b2c61954d0a63d34d", // BUY_FIXED
    "0xcb5bb01ab5987115d36deb1c3dec1008e4980455c0a9582e5e5ee295e8fe6669", // BUY_FLOATING

    // USDC-MORPHO-CBBTC-30D — Morpho Blue cbBTC/USDC variable borrow, 30d term, 2x leverage (2026-10-30, block 26307631).
    "0x82f2854839c5a55e025981a640433c467b2cef920f2757e592d7f5af7ec1930d", // BUY_FIXED
    "0x54e4761af410078e43f1348714401fad6d21d3cbf7b69025961a31d64ce097b7", // BUY_FLOATING

    // USDC-MORPHO-CBBTC-60D — Morpho Blue cbBTC/USDC variable borrow, 60d term, 2x leverage (2026-10-30, block 26307633).
    "0xb0b6f5d33abaccae8964e5d443218ca914f5d69b112907385587c82d0326493e", // BUY_FIXED
    "0xab353f71e9b7087ae0e55ce55120950f855ebdd30556992f03a2ad8356a5409b", // BUY_FLOATING

    // USDC-MORPHO-CBBTC-90D — Morpho Blue cbBTC/USDC variable borrow, 90d term, 1.75x leverage (2026-10-30, block 26307635).
    "0x6f703fa19e8aec3b5a260df6b56358a8fd24a53663f22de0bdeeb564e65188c0", // BUY_FIXED
    "0x96199a82b605060c175527b2408a68cc06f2c553d2e22acdee21663b0fd642d9", // BUY_FLOATING
  ],

  // ── Base ─────────────────────────────────────────────────────────────────────────────
  // Test markets only (kUSD / kETH / kBTC funny money) — nothing is allowlisted for prod.
  8453: [],

  // ── Sepolia ──────────────────────────────────────────────────────────────────────────
  // Test markets on mock oracles and kUSD / kETH / kBTC funny money (testnet.kairosswap.com).
  11155111: [
    // kUSD 1d
    "0x3600d16ee23d9a39e68762a0c57b6d4eacb4ddfcd00994d7f27c1389d030e624", // BUY_FIXED
    "0xdb6d6d974939635b1dc8c586a389fc12d5f469d8e18d055fa3201a4e81493b79", // BUY_FLOATING

    // kETH 1d
    "0x111d35ab100d7cff610e8b02e32c54d184366460350a7d5e5f4fe79206816f48", // BUY_FIXED
    "0xcf2fb0f84dd42f4ed5aff2fe5659f2d86b380c5c2a45c3735120c99ed7e2368a", // BUY_FLOATING

    // kBTC 1d
    "0x7f35dee45afc1cdc8096b9a34fa169010e88f5a7bd0cc2a801cbf763cbcc063e", // BUY_FIXED
    "0xe0952bae780ff6700085b30ddadf72a073166cc0e7c8d63003a2e14205795d46", // BUY_FLOATING

    // kUSD 90d
    "0xfb9203da2340640a073f2669b2dcc1b1a2e29a41efb5154ae6bfd4d934f24ef8", // BUY_FIXED
    "0x17afafa8bb4be0d48ba5ff0bcca529356f4256aeb86355cd37a8aa3ec1481c27", // BUY_FLOATING
  ],

  // ── Local hardhat ────────────────────────────────────────────────────────────────────
  31337: [],
};

/**
 * Retired markets — no longer shown, but their history still counts toward protocol totals.
 *
 * `MARKET_WHITELIST` answers "may the app show this market?"; this answers "did this market
 * happen?". A market that traded and was later replaced has to leave the first list — nobody
 * should land on a terminated market — while staying in the second, because its volume was
 * real. Aggregates union the two (`utils/marketWhitelist.ts`, `getStatsMarketIds`); every
 * discovery surface keeps reading the allowlist alone.
 *
 * Only markets that were live to users belong here. One created but never released has no
 * history to preserve, and its seed liquidity is not user-posted collateral — leave it out
 * of both lists.
 */
export const RETIRED_MARKETS: Readonly<Record<number, readonly `0x${string}`[]>> = {
  // ── Ethereum mainnet ─────────────────────────────────────────────────────────────────
  1: [
    // USDC-AAVE-V3-1D on the 24h-TWAR stack with early exit ON (2026-09-18, block 26005711).
    // Replaced 2026-09-27 by the early-exit-OFF pair, the first pair in MARKET_WHITELIST[1].
    "0x2fb8249bef1b72a134162130da561e8352ddaafee2796552752dbd2fdf5310fb", // BUY_FIXED
    "0x22d627676f76362b1a5f2f80f5bca9048200f313f754a48bad118a60f903b2ff", // BUY_FLOATING

    // USDC-AAVE-V3-1D on the 12h base-rate wrappers (2026-09-08, block 25935037). Terminated
    // by the market owner and recreated 2026-09-18 on the 24h-TWAR stack (above). Traded 18 swaps / ~$22.4M before termination.
    "0xa93f757d586807163d031037c7c06e6cd51db79b6a53f54401bbd8b18a3c754b", // BUY_FIXED
    "0x7ddac6a32218c79cd249ac0e168e3971c1e9a16d0746e920fcd876adbcf2cdfd", // BUY_FLOATING
  ],

  // ── Base ─────────────────────────────────────────────────────────────────────────────
  8453: [],

  // ── Sepolia ──────────────────────────────────────────────────────────────────────────
  // Test markets on mock oracles and kUSD / kETH / kBTC funny money (testnet.kairosswap.com).
  11155111: [
    // kUSD 1d
    "0x3600d16ee23d9a39e68762a0c57b6d4eacb4ddfcd00994d7f27c1389d030e624", // BUY_FIXED
    "0xdb6d6d974939635b1dc8c586a389fc12d5f469d8e18d055fa3201a4e81493b79", // BUY_FLOATING

    // kETH 1d
    "0x111d35ab100d7cff610e8b02e32c54d184366460350a7d5e5f4fe79206816f48", // BUY_FIXED
    "0xcf2fb0f84dd42f4ed5aff2fe5659f2d86b380c5c2a45c3735120c99ed7e2368a", // BUY_FLOATING

    // kBTC 1d
    "0x7f35dee45afc1cdc8096b9a34fa169010e88f5a7bd0cc2a801cbf763cbcc063e", // BUY_FIXED
    "0xe0952bae780ff6700085b30ddadf72a073166cc0e7c8d63003a2e14205795d46", // BUY_FLOATING

    // kUSD 90d
    "0xfb9203da2340640a073f2669b2dcc1b1a2e29a41efb5154ae6bfd4d934f24ef8", // BUY_FIXED
    "0x17afafa8bb4be0d48ba5ff0bcca529356f4256aeb86355cd37a8aa3ec1481c27", // BUY_FLOATING
  ],

  // ── Local hardhat ────────────────────────────────────────────────────────────────────
  31337: [],
};

/**
 * The pair a whitelisted market belongs to, as its BUY_FIXED id (lowercased): ids come in BUY_FIXED, BUY_FLOATING twos,
 * so a market's two sides share a key and different rates (Aave, Morpho) or terms never do. Undefined off the list.
 */
export const marketPairKey = (chainId: number, marketId: string): string | undefined => {
  const ids = MARKET_WHITELIST[chainId] ?? [];
  const i = ids.findIndex(id => id.toLowerCase() === marketId.toLowerCase());
  return i < 0 ? undefined : ids[i - (i % 2)].toLowerCase();
};
