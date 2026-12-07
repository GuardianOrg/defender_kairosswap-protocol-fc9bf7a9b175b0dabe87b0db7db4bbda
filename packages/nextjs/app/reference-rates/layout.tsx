import { getMetadata } from "~~/utils/scaffold-eth/getMetadata";

export const metadata = getMetadata({
  title: "Reference Rates",
  description:
    "Every Kairos rate by tenor: the fixed rate each market quotes for its term, charted against the floating reference rate it settles on. Read from onchain oracles.",
});

const ReferenceRatesLayout = ({ children }: { children: React.ReactNode }) => <>{children}</>;

export default ReferenceRatesLayout;
