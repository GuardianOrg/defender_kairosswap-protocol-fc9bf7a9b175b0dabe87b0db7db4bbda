import LandingPage from "~~/components/landing/LandingPage";
import { getMetadata } from "~~/utils/scaffold-eth/getMetadata";

// getMetadata (not a hand-built object) keeps og:image, the twitter image and the canonical URL. Its title
// template renders this as "Call where DeFi rates go next | Kairos".
export const metadata = getMetadata({
  title: "Call where DeFi rates go next",
  description:
    "Which way are rates going? Call Up or Down on DeFi rates and see the most you can lose before you trade. Fixed-rate loans and carry trades on Aave too.",
});

export default function HomePage() {
  return <LandingPage />;
}
