import { OrderBookGate } from "./_components/OrderBookGate";
import { ORDER_BOOK_ENABLED } from "~~/utils/orderBookFlag";
import { getMetadata } from "~~/utils/scaffold-eth/getMetadata";

export const metadata = getMetadata({
  title: "Rate Order Book",
  description: ORDER_BOOK_ENABLED
    ? "Pay or receive a fixed rate against Aave and Compound USDC borrow rates or Hyperliquid BTC funding, peer to peer on Base. Daily series, plus 7-day on Aave and Compound. Name your rate, or take the best quote."
    : "Peer-to-peer fixed vs floating swaps on lending rates and perp funding. Testing build.",
});

const OrderBookLayout = ({ children }: { children: React.ReactNode }) => <OrderBookGate>{children}</OrderBookGate>;

export default OrderBookLayout;
