"use client";

import React from "react";
import dynamic from "next/dynamic";
import { usePathname } from "next/navigation";

const AuroraPageDecorations = dynamic(
  () =>
    import("~~/components/pageDecorations/AuroraPageDecorations").then(m => ({
      default: m.AuroraPageDecorations,
    })),
  { ssr: false },
);

const PageDecorations: React.FC = () => {
  const pathname = usePathname();
  // The landing page paints its own opaque background and hero orbs over the whole viewport, so the Aurora
  // decorations would sit hidden behind it. Hidden or not, their full-viewport fixed layer is painted
  // under <main>, and WebKit then gives every positioned element painted after it a composited layer
  // of its own: enough memory on an iPhone for Safari to kill the tab while scrolling.
  if (pathname === "/") return null;
  return <AuroraPageDecorations />;
};

export default PageDecorations;
