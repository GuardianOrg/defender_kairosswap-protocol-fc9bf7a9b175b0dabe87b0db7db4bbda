# Market Images

This directory contains SVG images for different market types that are displayed in the MarketsTable component.

## Image Mapping

The images are mapped based on the first word of the oracle description (case-insensitive):

- `COMPOUND` or `compound` → `/images/markets/compound.svg`
- `AAVE` or `aave` → `/images/markets/aave.svg`
- `MORPHO` or `morpho` → `/images/markets/morpho.svg`
- `CHAOS` or `chaos` → `/images/markets/chaos.svg`
- `RANDOM` or `random` → `/images/markets/random.svg`

## Adding New Images

To add support for a new market type:

1. Add the SVG file to this directory (e.g., `newmarket.svg`)
2. Update the `MARKET_IMAGES` mapping in `packages/nextjs/components/MarketsTable.tsx`
3. The SVG should have a 24x24px viewBox for optimal scaling

## Example Oracle Descriptions

- "COMPOUND USDC Borrow APR" → Shows compound.svg + "COMPOUND USDC Borrow APR"
- "AAVE USDC Borrow APR" → Shows aave.svg + "AAVE USDC Borrow APR"
- "CHAOS Random Rate" → Shows chaos.svg + "CHAOS Random Rate"

## Image Requirements

- Format: SVG (preferred for scalability and crisp rendering)
- Size: 24x24px viewBox (will scale perfectly at any size)
- Style: Should work well in both light and dark themes
- Fallback: Images will be hidden if they fail to load
- Colors: Use contrasting colors for visibility
