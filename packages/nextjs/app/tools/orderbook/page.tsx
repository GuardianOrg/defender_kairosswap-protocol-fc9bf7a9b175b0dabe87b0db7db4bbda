"use client";

import { Suspense, useEffect } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { LoadingState } from "~~/components/ui/LoadingState";
import { ORDER_BOOK_PATH } from "~~/utils/orderBookFlag";

/** The order book moved to /orderbook; old links keep their ?market= and ?book=. */
const LegacyOrderBookRedirect = () => {
  const router = useRouter();
  const params = useSearchParams();
  useEffect(() => {
    const query = params.toString();
    router.replace(query ? `${ORDER_BOOK_PATH}?${query}` : ORDER_BOOK_PATH);
  }, [router, params]);
  return <LoadingState />;
};

const LegacyOrderBook = () => (
  <Suspense fallback={<LoadingState />}>
    <LegacyOrderBookRedirect />
  </Suspense>
);

export default LegacyOrderBook;
