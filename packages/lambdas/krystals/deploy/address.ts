/** Prints the Ethereum address of a KMS key: AWS_PROFILE=kairos npx tsx deploy/address.ts alias/kairos-krystals-prod. */
import { KmsSigner } from "../kms_signer";

const keyId = process.argv[2];
if (!keyId) throw new Error("usage: address.ts <key id or alias/...>");
new KmsSigner(keyId).init().then(address => console.log(address));
