import { getMetadata } from "~~/utils/scaffold-eth/getMetadata";

export const metadata = getMetadata({
  title: "Blog",
  description: "Latest news, insights, and updates from the KairosSwap team on DeFi interest rate swaps.",
});

const BlogLayout = ({ children }: { children: React.ReactNode }) => {
  return <>{children}</>;
};

export default BlogLayout;
