import { redirect } from "next/navigation";
import { PredictBooksPage } from "./_components/PredictBooks";
import { ORDER_BOOK_ENABLED } from "~~/utils/orderBookFlag";

/** Predict lives at /predict once the order book is on; until then it is previewed here (OrderBookGate). */
export default async function OrderBookPredict({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  if (ORDER_BOOK_ENABLED) {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(await searchParams))
      for (const v of Array.isArray(value) ? value : value === undefined ? [] : [value]) query.append(key, v);
    redirect(query.size > 0 ? `/predict?${query}` : "/predict");
  }
  return <PredictBooksPage />;
}
