import { ethers } from "ethers";
import PythAbi from "@pythnetwork/pyth-sdk-solidity/abis/IPyth.json";

async function debugPyth() {
  const PYTH_SEPOLIA = "0xDd24F84d36BF92C65F92307595335bdFab5Bbd21";
  const PYTH_FEED_SOFR = "0x0f5fd558019a7cad9eaa012cd7228c65f2b7ed31db3f66ec557087a769df0f67";

  const rpcUrl = process.env.ETH_NODE_URL_SEPOLIA || "https://eth-sepolia.g.alchemy.com/v2/demo";
  console.log(`Testing Pyth contract on Sepolia...`);
  console.log(`RPC URL: ${rpcUrl}`);
  console.log(`Pyth Contract: ${PYTH_SEPOLIA}`);
  console.log(`Feed ID: ${PYTH_FEED_SOFR}`);

  try {
    const provider = new ethers.JsonRpcProvider(rpcUrl);
    console.log(`Provider network: ${JSON.stringify(provider._network)}`);

    // Test basic connectivity
    const blockNumber = await provider.getBlockNumber();
    console.log(`✅ RPC is working. Latest block: ${blockNumber}`);

    // Test Pyth contract
    const pythContract = new ethers.Contract(PYTH_SEPOLIA, PythAbi, provider);
    console.log(`✅ Pyth contract created successfully`);

    // Test getPriceUnsafe
    console.log(`Calling getPriceUnsafe...`);
    const response = await pythContract.getPriceUnsafe(PYTH_FEED_SOFR);
    console.log(`✅ getPriceUnsafe response:`, response);
  } catch (error: any) {
    console.error(`❌ Error:`, error.message);
    console.error(`Error code:`, error.code);
    console.error(`Error data:`, error.data);
  }
}

debugPyth().catch(console.error);
