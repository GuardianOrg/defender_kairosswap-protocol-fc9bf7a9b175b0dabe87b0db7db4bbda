import { getMetadata } from "~~/utils/scaffold-eth/getMetadata";

export const metadata = getMetadata({
  title: "Fix Your Loan's Rate",
  description:
    "Fix the rate on your existing Aave V3 USDC or USDT loan on Ethereum, with no refinancing or migration. One fixed rate for the term, within a protected range.",
});

const FixRateLayout = ({ children }: { children: React.ReactNode }) => {
  return <>{children}</>;
};

export default FixRateLayout;
