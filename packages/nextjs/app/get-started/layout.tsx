// sort-imports-ignore: styles/trade.css (the tokens and the shared primitives) loads before the four package
// stylesheets that build on it; the import sorter would put it last ("trade-" sorts before "trade.").
import "~~/styles/trade.css";
import "~~/styles/trade-glass.css";
import "~~/styles/trade-intro.css";
import "~~/styles/trade-review.css";
import "~~/styles/trade-steps.css";
import { getMetadata } from "~~/utils/scaffold-eth/getMetadata";

export const metadata = getMetadata({
  title: "Get started: your first rate trade",
  description:
    "New to Kairos? Make your first trade on a live DeFi borrow rate in five short steps. See your break-even and the most you can lose before you sign.",
});

const GetStartedLayout = ({ children }: { children: React.ReactNode }) => {
  return children;
};

export default GetStartedLayout;
