import { getMetadata } from "~~/utils/scaffold-eth/getMetadata";

export const metadata = getMetadata({
  title: "Earn",
  description:
    "Supply liquidity to KairosSwap interest rate swap markets and earn yield from utilization fees, risk premiums, and rate-movement P&L.",
});

const EarnLayout = ({ children }: { children: React.ReactNode }) => {
  return <>{children}</>;
};

export default EarnLayout;
