import { getMetadata } from "~~/utils/scaffold-eth/getMetadata";

export const metadata = getMetadata({
  title: "Fixed-Rate Aave Loans",
  description:
    "Borrow USDC or USDT on Aave V3 at a fixed rate. One transaction supplies your collateral, opens the loan and locks the rate with a Kairos swap.",
});

const BorrowLayout = ({ children }: { children: React.ReactNode }) => <>{children}</>;

export default BorrowLayout;
