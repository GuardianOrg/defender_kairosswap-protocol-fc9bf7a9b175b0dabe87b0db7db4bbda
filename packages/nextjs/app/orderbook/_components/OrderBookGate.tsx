"use client";

import { type ReactNode, useEffect, useState } from "react";
import { notFound } from "next/navigation";
import { LoadingState } from "~~/components/ui/LoadingState";
import { orderBookOpenOn } from "~~/utils/orderBookFlag";

/**
 * The order book is not found until NEXT_PUBLIC_ORDER_BOOK_ENABLED is on, except on a preview host (local
 * development, dev.kairosswap.com). The host is read in the browser, so the server and the first client
 * render show the loading state and the decision follows on mount.
 */
export const OrderBookGate = ({ children }: { children: ReactNode }) => {
  const [open, setOpen] = useState<boolean>();
  useEffect(() => setOpen(orderBookOpenOn(window.location.hostname)), []);
  if (open === undefined) return <LoadingState />;
  if (!open) notFound();
  return <>{children}</>;
};
