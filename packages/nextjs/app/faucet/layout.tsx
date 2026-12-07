import { notFound } from "next/navigation";
import { getMetadata } from "~~/utils/scaffold-eth/getMetadata";

export const metadata = getMetadata({
  title: "Faucet",
  description: "Mint test tokens to try KairosSwap interest rate swaps on testnet.",
});

// Test tokens only: production has none to mint, so the page doesn't exist there.
const FaucetLayout = ({ children }: { children: React.ReactNode }) => {
  if (process.env.NEXT_PUBLIC_ENV === "prod") notFound();
  return <>{children}</>;
};

export default FaucetLayout;
