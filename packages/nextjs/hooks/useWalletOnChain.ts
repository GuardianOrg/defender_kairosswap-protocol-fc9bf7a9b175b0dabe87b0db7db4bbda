import { useAccount, useSwitchChain } from "wagmi";
import { isSafeConnector, safeWrongNetworkMessage } from "~~/utils/safeWallet";
import { notification } from "~~/utils/scaffold-eth";

/**
 * Whether the connected wallet is on `chainId` (always true with no wallet or no `chainId`), the chain's
 * name, and `ensure`, which asks the wallet to switch there and resolves true once it has. A refusal,
 * or a Safe (whose connector cannot switch), is reported and resolves false rather than throwing.
 */
export const useWalletOnChain = (chainId: number | undefined) => {
  const { isConnected, chainId: walletChainId, chain, connector } = useAccount();
  const { switchChainAsync, chains, isPending } = useSwitchChain();
  const name = chains.find(c => c.id === chainId)?.name ?? `chain ${chainId}`;
  // `chainId` from useAccount, not `chain`: `chain` is undefined on a network the app doesn't configure.
  const onChain = chainId === undefined || !isConnected || walletChainId === chainId;

  const ensure = async () => {
    if (onChain) return true;
    if (isSafeConnector(connector)) {
      notification.error(safeWrongNetworkMessage(chain?.name, name));
      return false;
    }
    try {
      await switchChainAsync({ chainId });
      return true;
    } catch {
      notification.error(`Wallet is connected to the wrong network. Please switch to ${name} and retry.`);
      return false;
    }
  };

  return { onChain, name, ensure, switching: isPending };
};
