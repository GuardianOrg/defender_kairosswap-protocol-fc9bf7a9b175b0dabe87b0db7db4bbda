import { getMetadata } from "~~/utils/scaffold-eth/getMetadata";

export const metadata = getMetadata({
  title: "Carry Trades",
  description:
    "Borrow at a fixed rate, earn a higher one. Live carry trades across DeFi yield assets, priced against today's Kairos fixed rate — only the profitable ones shown.",
});

const CarryLayout = ({ children }: { children: React.ReactNode }) => {
  return <>{children}</>;
};

export default CarryLayout;
