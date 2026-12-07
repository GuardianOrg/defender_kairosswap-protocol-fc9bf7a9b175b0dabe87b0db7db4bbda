import LearnPage from "~~/components/learn/LearnPage";
import { getMetadata } from "~~/utils/scaffold-eth/getMetadata";

export const metadata = getMetadata({
  title: "Swaps 101: how Kairos works",
  description:
    "How Kairos fixes an Aave borrow rate within a protected range, what a carry trade locks and what it doesn't, how Up and Down pay out, and what can go wrong.",
});

export default function LearnRoute() {
  return <LearnPage />;
}
