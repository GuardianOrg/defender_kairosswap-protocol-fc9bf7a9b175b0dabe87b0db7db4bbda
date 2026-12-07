"use client";

import { type ReactNode, useEffect, useState } from "react";
import { notFound } from "next/navigation";
import { LoadingState } from "~~/components/ui/LoadingState";
import { ORDER_BOOK_PREVIEW_HOSTS } from "~~/utils/orderBookFlag";

/**
 * Not found except on a preview host (local development, dev.kairosswap.com): for pages kept for testing that
 * production no longer links to. The host is read in the browser, so the server and the first client render
 * show the loading state and the decision follows on mount.
 */
export const PreviewHostGate = ({ children }: { children: ReactNode }) => {
  const open = usePreviewHost();
  if (open === undefined) return <LoadingState />;
  if (!open) notFound();
  return <>{children}</>;
};

/** Whether this is a preview host; undefined until mounted (the host is read in the browser). */
export const usePreviewHost = () => {
  const [preview, setPreview] = useState<boolean>();
  useEffect(() => setPreview(ORDER_BOOK_PREVIEW_HOSTS.includes(window.location.hostname.toLowerCase())), []);
  return preview;
};
