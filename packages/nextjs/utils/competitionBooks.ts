import type { CompetitionBook } from "./competition";
import { deployedBookAddresses } from "./orderBooks";

/**
 * Order books the competition scores on a chain: Predict's, the real-USDC books the app lists there (retired ones
 * included: their trades before retirement were real), lowercased with their kind. kUSD books never count.
 *
 * Its own module, not competitionData.ts: that one is imported by the krystals lambda, whose build has no `~~` paths
 * for orderBooks.ts and no use for deployedContracts.
 */
export const competitionBooks = (chainId: number): { book: string; kind: CompetitionBook["kind"] }[] =>
  deployedBookAddresses(chainId, true)
    .filter(b => b.usdc)
    .map(b => ({ book: b.book, kind: b.profile.kind }));
