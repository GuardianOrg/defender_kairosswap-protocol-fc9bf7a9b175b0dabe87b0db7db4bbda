import { useQuery } from "@tanstack/react-query";
import type { CarryOpportunity } from "~~/utils/carryTrades";

export type CarryYields = { updatedAt: number; opportunities: CarryOpportunity[]; failedSources: string[] };

const fetchCarryYields = async (): Promise<CarryYields> => {
  const response = await fetch("/api/carry-yields", { cache: "no-store" });
  if (!response.ok) throw new Error(`Carry yields failed: ${response.status}`);
  return (await response.json()) as CarryYields;
};

/** Live yield legs for /carry (DefiLlama, Pendle, Hyperliquid — see app/api/carry-yields). */
export function useCarryYields() {
  return useQuery({
    queryKey: ["carryYields"],
    queryFn: fetchCarryYields,
    staleTime: 5 * 60_000,
    refetchInterval: 10 * 60_000,
  });
}
