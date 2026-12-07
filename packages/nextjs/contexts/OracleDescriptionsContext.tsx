"use client";

import React, { ReactNode, createContext, useCallback, useContext, useState } from "react";

interface OracleDescription {
  description: string | null;
  isLoading: boolean;
}

interface OracleDescriptionsContextType {
  descriptions: Record<string, OracleDescription>;
  isLoading: boolean;
  fetchDescription: (oracleAddress: string, publicClient: any) => Promise<void>;
  clearDescriptions: () => void;
}

const OracleDescriptionsContext = createContext<OracleDescriptionsContextType | undefined>(undefined);

export const useOracleDescriptionsContext = () => {
  const context = useContext(OracleDescriptionsContext);
  if (!context) {
    throw new Error("useOracleDescriptionsContext must be used within an OracleDescriptionsProvider");
  }
  return context;
};

interface OracleDescriptionsProviderProps {
  children: ReactNode;
}

export const OracleDescriptionsProvider: React.FC<OracleDescriptionsProviderProps> = ({ children }) => {
  const [descriptions, setDescriptions] = useState<Record<string, OracleDescription>>({});
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const [isLoading, setIsLoading] = useState(false);

  const fetchDescription = useCallback(
    async (oracleAddress: string, publicClient: any) => {
      // If already cached and not loading, return early
      if (descriptions[oracleAddress] && !descriptions[oracleAddress].isLoading) {
        return;
      }

      // If already loading, return early
      if (descriptions[oracleAddress]?.isLoading) {
        return;
      }

      // Set loading state
      setDescriptions(prev => ({
        ...prev,
        [oracleAddress]: { description: null, isLoading: true },
      }));

      try {
        const oracleAbi = [
          {
            inputs: [],
            name: "description",
            outputs: [{ internalType: "string", name: "", type: "string" }],
            stateMutability: "view",
            type: "function",
          },
        ];

        const description = await publicClient.readContract({
          address: oracleAddress as `0x${string}`,
          abi: oracleAbi,
          functionName: "description",
          args: [],
        });

        setDescriptions(prev => ({
          ...prev,
          [oracleAddress]: { description: description as string, isLoading: false },
        }));
      } catch (error) {
        console.error(`Error fetching description for oracle ${oracleAddress}:`, error);
        setDescriptions(prev => ({
          ...prev,
          [oracleAddress]: {
            description: `Oracle ${oracleAddress.slice(0, 6)}...${oracleAddress.slice(-4)}`,
            isLoading: false,
          },
        }));
      }
    },
    [descriptions],
  );

  const clearDescriptions = useCallback(() => {
    setDescriptions({});
  }, []);

  const value: OracleDescriptionsContextType = {
    descriptions,
    isLoading,
    fetchDescription,
    clearDescriptions,
  };

  return <OracleDescriptionsContext.Provider value={value}>{children}</OracleDescriptionsContext.Provider>;
};
