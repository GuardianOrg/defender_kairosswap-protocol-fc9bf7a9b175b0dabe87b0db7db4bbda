import { getMetadata } from "~~/utils/scaffold-eth/getMetadata";

export const metadata = getMetadata({
  title: "Markets",
  description:
    "Browse KairosSwap interest rate swap markets. Trade fixed and floating rates on Aave, Compound, Morpho, and SOFR with leverage on Ethereum.",
});

const MarketLayout = ({ children }: { children: React.ReactNode }) => {
  return <>{children}</>;
};

export default MarketLayout;
