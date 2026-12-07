import { getMetadata } from "~~/utils/scaffold-eth/getMetadata";

export const metadata = getMetadata({
  title: "Portfolio",
  description:
    "Manage your KairosSwap interest rate swap positions. Track open and settled swaps, P&L, collateral balances, and Krystals earned.",
});

const PortfolioLayout = ({ children }: { children: React.ReactNode }) => {
  return <>{children}</>;
};

export default PortfolioLayout;
