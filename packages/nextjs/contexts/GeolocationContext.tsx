"use client";

import React, { ReactNode, createContext, useContext, useEffect, useState } from "react";
import { evaluateGeoGate } from "~~/utils/geoRestrictions";

export type { GeoGateStatus } from "~~/utils/geoRestrictions";

interface GeolocationContextType {
  location: string | null;
  /** True when the resolved location is a sanctioned jurisdiction (decided server-side). */
  restricted: boolean;
  /** True when the IP was flagged as a VPN/proxy/Tor (decided server-side). See route.ts. */
  proxyBlocked: boolean;
  /** Dev override: localStorage `isDev` AND a build-permitted env (never client-only). Bypasses US/unknown, not sanctions. */
  bypassGeoGate: boolean;
  isLoading: boolean;
  error: string | null;
}

const GeolocationContext = createContext<GeolocationContextType | undefined>(undefined);

// The dev geo-bypass is honored ONLY when the build permits it: a non-production build (local
// `next dev`), or an explicit NEXT_PUBLIC_ALLOW_GEO_BYPASS=true baked into a preview build. Both are
// build/server-controlled. The per-user localStorage `isDev` toggle is therefore inert in production,
// so a prod user can't disable the geo gate by setting it. Set the env var only on preview deploys.
const GEO_BYPASS_ENABLED = process.env.NODE_ENV !== "production" || process.env.NEXT_PUBLIC_ALLOW_GEO_BYPASS === "true";

interface GeolocationProviderProps {
  children: ReactNode;
}

export const GeolocationProvider = ({ children }: GeolocationProviderProps) => {
  const [location, setLocation] = useState<string | null>(null);
  const [restricted, setRestricted] = useState(false);
  const [proxyBlocked, setProxyBlocked] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [isDev, setIsDev] = useState(false);

  useEffect(() => {
    const fetchLocation = async () => {
      try {
        setIsLoading(true);
        setError(null);
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 8_000);

        const response = await fetch("/api/geolocation", { signal: controller.signal });
        clearTimeout(timeoutId);

        if (!response.ok) {
          throw new Error(`HTTP error! status: ${response.status}`);
        }

        const data = await response.json();
        setLocation(data.country);
        setRestricted(Boolean(data.restricted));
        setProxyBlocked(Boolean(data.proxyBlocked));
      } catch (err) {
        console.error("Failed to fetch location:", err);
        setError(err instanceof Error ? err.message : "Failed to fetch location");
      } finally {
        setIsLoading(false);
      }
    };

    // Check for dev mode from localStorage
    try {
      const devMode = localStorage.getItem("isDev") === "true";
      setIsDev(devMode);
    } catch (err) {
      // localStorage not available (SSR or private browsing)
      console.warn("localStorage not available:", err);
      setIsDev(false);
    }

    fetchLocation();
  }, []);

  const value = {
    location,
    restricted,
    proxyBlocked,
    bypassGeoGate: isDev && GEO_BYPASS_ENABLED,
    isLoading,
    error,
  };

  return <GeolocationContext.Provider value={value}>{children}</GeolocationContext.Provider>;
};

export const useGeolocation = () => {
  const context = useContext(GeolocationContext);
  if (context === undefined) {
    throw new Error("useGeolocation must be used within a GeolocationProvider");
  }
  return context;
};

/**
 * Fail-closed trading gate consumed by every action button (connect, buy, lock). Derivation lives in
 * `utils/geoRestrictions.ts` so it's shared with the server route and unit-tested in isolation.
 */
export const useGeoGate = () => {
  const { location, restricted, proxyBlocked, isLoading, bypassGeoGate } = useGeolocation();
  return {
    location,
    restricted,
    proxyBlocked,
    ...evaluateGeoGate(location, restricted, isLoading, bypassGeoGate, proxyBlocked),
  };
};
