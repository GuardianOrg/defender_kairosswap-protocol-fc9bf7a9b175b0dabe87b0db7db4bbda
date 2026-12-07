import { getMetadata } from "~~/utils/scaffold-eth/getMetadata";

export const metadata = getMetadata({
  title: "Leaderboard",
  description:
    "KairosSwap Krystals leaderboard. Traders ranked by Krystals claimed, with positions, volume, collateral, hold time and earning rate across swaps on Ethereum and Predict trades on Base.",
});

const LeaderboardLayout = ({ children }: { children: React.ReactNode }) => {
  return <>{children}</>;
};

export default LeaderboardLayout;
