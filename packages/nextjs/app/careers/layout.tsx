import { getMetadata } from "~~/utils/scaffold-eth/getMetadata";

export const metadata = getMetadata({
  title: "Careers",
  description: "Join the KairosSwap team. View open positions building the future of on-chain interest rate swaps.",
});

const CareersLayout = ({ children }: { children: React.ReactNode }) => {
  return <>{children}</>;
};

export default CareersLayout;
