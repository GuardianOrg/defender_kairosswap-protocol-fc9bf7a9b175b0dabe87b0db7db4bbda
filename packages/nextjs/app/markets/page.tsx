// Internal-testing entry point. Renders the markets home view against the
// `deployedContracts.ts` of whichever branch is currently deployed (so on
// dev.kairosswap.com it points at the dev branch's latest addresses).
//
// Re-exports `/market/home` directly — clicking a market row sends users to
// the existing `/market/[marketId]` route, which uses the same address file,
// so the rest of the trading flow Just Works.
export { default } from "../market/home/page";
