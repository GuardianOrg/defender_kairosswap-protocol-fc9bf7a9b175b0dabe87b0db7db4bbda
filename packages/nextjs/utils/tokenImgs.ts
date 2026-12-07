/**
 * Token symbol → icon path, keyed by lowercased symbol. Drop official token
 * SVGs into public/images/tokens/ and map them here (same pattern as
 * MARKET_IMAGES). Consumers fall back to a monogram badge when a symbol has
 * no entry, so missing icons degrade gracefully.
 */
const TOKEN_IMAGES: Record<string, string> = {
  usdc: "/images/tokens/usdc.svg",
  usdt: "/images/tokens/usdt.svg",
  // eth: "/images/tokens/eth.svg",
  // weth: "/images/tokens/eth.svg",
  // cbbtc: "/images/tokens/cbbtc.svg",
  // wbtc: "/images/tokens/wbtc.svg",
};

export default TOKEN_IMAGES;
