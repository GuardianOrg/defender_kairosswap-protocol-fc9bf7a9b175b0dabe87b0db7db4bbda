"use client";

import React from "react";

type TokenSymbolCache = Record<string, string>; // key: `${chainId}:${address}` -> symbol

type TokenSymbolContextType = {
  getSymbol: (key: string) => string | undefined;
  setSymbol: (key: string, symbol: string) => void;
};

const TokenSymbolContext = React.createContext<TokenSymbolContextType | null>(null);

export const useTokenSymbolCache = () => {
  const ctx = React.useContext(TokenSymbolContext);
  return ctx;
};

export const TokenSymbolProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [cache, setCache] = React.useState<TokenSymbolCache>({});

  const getSymbol = React.useCallback((key: string) => cache[key], [cache]);

  const setSymbol = React.useCallback((key: string, symbol: string) => {
    setCache(prev => (prev[key] === symbol ? prev : { ...prev, [key]: symbol }));
  }, []);

  const value = React.useMemo(() => ({ getSymbol, setSymbol }), [getSymbol, setSymbol]);

  return <TokenSymbolContext.Provider value={value}>{children}</TokenSymbolContext.Provider>;
};
