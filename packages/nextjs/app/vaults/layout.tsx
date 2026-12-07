import { getMetadata } from "~~/utils/scaffold-eth/getMetadata";

export const metadata = getMetadata({
  title: "Vaults",
  description:
    "Earn yield on KairosSwap by depositing into managed LP vaults. Provide liquidity to interest rate swap markets and earn returns from trading fees.",
});

const EarnLayout = ({ children }: { children: React.ReactNode }) => {
  return <>{children}</>;
};

export default EarnLayout;
