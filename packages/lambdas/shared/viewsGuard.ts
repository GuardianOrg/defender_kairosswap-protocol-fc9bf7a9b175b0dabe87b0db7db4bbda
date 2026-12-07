/**
 * Views/SwapCore binding guard.
 *
 * The Views contract holds an immutable pointer to the SwapCore it reads from
 * (exposed on-chain as `Views.core()`). Every lambda that reads oracle/market
 * state from Views ALSO holds a separate SwapCore address it acts on (the keeper
 * submits `updateMarketRateIndex` there; get_swap_market_data reads pool state
 * from it). Those two addresses live in each lambda's `constants.ts` and must
 * always describe the SAME deployment.
 *
 * When they drift, reads and writes target different contracts and fail silently:
 * this is exactly what the Base redeploy (#927) caused — the SwapCore address was
 * re-pointed but the Views address was left on the orphaned old deployment, whose
 * `lastUpdate` never advanced again. The keeper read a permanently-stale index and
 * "fixed" it every 15 minutes, forever.
 *
 * `Views.core()` is the on-chain source of truth for the binding, so we assert it
 * at runtime rather than trusting two hand-edited addresses to stay in sync. On
 * mismatch we throw — callers surface it as an error-level alert instead of quietly
 * acting on frozen data.
 */
export function assertViewsBoundToCore(network: string, expectedCore: string, boundCore: string): void {
  if (expectedCore.toLowerCase() !== boundCore.toLowerCase()) {
    throw new Error(
      `[${network}] Views/SwapCore mismatch: the configured Views contract is bound to core ` +
        `${boundCore}, but this lambda targets SwapCore ${expectedCore}. The Views address in ` +
        `constants.ts is stale — a redeploy re-pointed SwapCore but not Views. Refusing to run to ` +
        `avoid acting on frozen oracle data. Fix VIEWS_CONTRACTS[${network}] to the Views deployed ` +
        `alongside SwapCore ${expectedCore}.`,
    );
  }
}
