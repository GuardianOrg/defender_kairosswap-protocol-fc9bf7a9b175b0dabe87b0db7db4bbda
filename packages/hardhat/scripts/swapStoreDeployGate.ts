/**
 * Deploy-time gate for the SwapStoreGovernor + SwapStore stack.
 *
 * The SwapStore holds ALL protocol state and funds, so on any given network it must be
 * bootstrapped exactly once. The git-tracked hardhat-deploy record
 * (deployments/<network>/SwapStoreGovernor.json) is the committed proof of that event:
 * when it exists for the target chain, the run targets that stack and a lingering
 * SWAP_STORE_ALLOW_NEW_DEPLOY=true in .env is a hard error — that combination once
 * produced a second empty store recorded as "SwapCore" while user funds stayed in the
 * original. Deliberately abandoning a live stack requires SWAP_STORE_FORCE_REDEPLOY=true.
 */
export type SwapStoreDeployPlan = { action: "use-existing"; governor: string } | { action: "bootstrap" };

export interface SwapStoreDeployEnv {
  chainId: number;
  isLocal: boolean;
  /** SWAP_STORE_GOVERNOR — explicit pointer at the live governor */
  envGovernor: string | undefined;
  /** SWAP_STORE_ALLOW_NEW_DEPLOY=true — first-ever bootstrap on a chain with no deployment record */
  allowNewDeploy: boolean;
  /** SWAP_STORE_FORCE_REDEPLOY=true — intentional full redeploy that abandons the recorded stack */
  forceRedeploy: boolean;
  /** address from the committed deployments/<network>/SwapStoreGovernor.json, if any */
  recordedGovernor: string | undefined;
}

export function planSwapStoreDeploy(env: SwapStoreDeployEnv): SwapStoreDeployPlan {
  const { chainId, isLocal, envGovernor, allowNewDeploy, forceRedeploy, recordedGovernor } = env;

  if (isLocal) {
    return { action: "bootstrap" };
  }

  if (forceRedeploy) {
    if (envGovernor) {
      throw new Error(
        "Conflicting config: SWAP_STORE_FORCE_REDEPLOY=true abandons the existing stack, but " +
          `SWAP_STORE_GOVERNOR=${envGovernor} targets it. Unset one of them.`,
      );
    }
    return { action: "bootstrap" };
  }

  if (recordedGovernor) {
    if (allowNewDeploy) {
      throw new Error(
        `SWAP_STORE_ALLOW_NEW_DEPLOY is set, but chain ${chainId} already has a recorded ` +
          `SwapStoreGovernor (${recordedGovernor}) in deployments/ — bootstrap is a one-time event ` +
          "per network, and rerunning it would create a second EMPTY store while funds remain in " +
          "the live one. Unset SWAP_STORE_ALLOW_NEW_DEPLOY to target the recorded stack, or set " +
          "SWAP_STORE_FORCE_REDEPLOY=true for an intentional full redeploy.",
      );
    }
    if (envGovernor && envGovernor.toLowerCase() !== recordedGovernor.toLowerCase()) {
      throw new Error(
        `SWAP_STORE_GOVERNOR=${envGovernor} does not match the recorded governor ${recordedGovernor} ` +
          "(deployments/<network>/SwapStoreGovernor.json). Fix whichever of the two is stale.",
      );
    }
    return { action: "use-existing", governor: recordedGovernor };
  }

  if (envGovernor) {
    return { action: "use-existing", governor: envGovernor };
  }
  if (allowNewDeploy) {
    return { action: "bootstrap" };
  }
  throw new Error(
    "Refusing to deploy a NEW SwapStoreGovernor+SwapStore on a live network without explicit " +
      "config. Set SWAP_STORE_GOVERNOR=<live governor address> to target the existing protocol, " +
      "or SWAP_STORE_ALLOW_NEW_DEPLOY=true for a first-ever bootstrap on this network (then " +
      "commit the deployments/<network>/ records so later runs find the stack).",
  );
}
