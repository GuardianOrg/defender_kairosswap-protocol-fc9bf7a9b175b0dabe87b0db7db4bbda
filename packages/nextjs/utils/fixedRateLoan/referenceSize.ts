/**
 * Notional, in whole tokens, that terms are priced at before the user enters an amount. Kept in its own module,
 * free of wagmi and the scaffold-eth hooks, so marketing pages can print it without loading the contract bundle.
 */
export const REFERENCE_LOAN_TOKENS = 10_000n;
