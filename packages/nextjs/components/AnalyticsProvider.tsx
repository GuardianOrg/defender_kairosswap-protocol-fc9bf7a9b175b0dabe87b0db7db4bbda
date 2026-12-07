"use client";

import React, { FC } from "react";

// Formo analytics is disabled and the @formo/analytics package has been removed from
// package.json. To restore it, reinstall the package, uncomment the block below and
// re-wrap the app in <AnalyticsProvider> in app/layout.tsx.
//
// import { FormoAnalyticsProvider } from "@formo/analytics";
//
// export const AnalyticsProvider: FC<FormoAnalyticsProviderProps> = ({ writeKey, children }) => {
//   return <FormoAnalyticsProvider writeKey={writeKey}>{children}</FormoAnalyticsProvider>;
// };

type AnalyticsProviderProps = {
  writeKey?: string;
  children: React.ReactNode;
};

// Pass-through while analytics is disabled — renders children untouched.
export const AnalyticsProvider: FC<AnalyticsProviderProps> = ({ children }) => {
  return <>{children}</>;
};

export default AnalyticsProvider;
