import { INTERNAL_API_KEY_ENV } from "./util/internalAuth";
import { getSecrets } from "./util/secretsManager";
import { RPC_URL_ENV_VARS } from "./util/termsAttestation";

const SECRET_NAME = process.env.SECRET_NAME || "kairos/api/dev";

// Database credentials — populated from Secrets Manager at runtime
export let DB_HOST = process.env.DATABASE_HOST || "";
export let DB_USER = process.env.DATABASE_USER || "";
export let DB_PASSWORD = process.env.DATABASE_PASS || "";
export let DB_DATABASE = process.env.DATABASE_DB || "";

// Secrets read from process.env by the code that uses them: the RPC endpoints for ERC-1271
// (contract wallet / Safe) terms attestations (util/termsAttestation) and the shared key for
// /internal/* routes (util/internalAuth).
const PROCESS_ENV_SECRETS: readonly string[] = [...RPC_URL_ENV_VARS, INTERNAL_API_KEY_ENV];

/**
 * Initializes DB credentials, RPC endpoints and the internal API key from Secrets Manager.
 * Call once at server startup. Env vars win; the secret fills whatever they leave unset, so
 * Secrets Manager is only consulted when something is missing. Falls back to env vars if
 * Secrets Manager is unavailable.
 */
export async function initializeSecrets(): Promise<void> {
  const dbFromEnv = !!(DB_HOST && DB_USER && DB_PASSWORD && DB_DATABASE);
  const missingEnv = PROCESS_ENV_SECRETS.filter(name => !process.env[name]);
  if (dbFromEnv && missingEnv.length === 0) {
    console.log("DB credentials, RPC endpoints and the internal API key loaded from environment variables");
    return;
  }

  try {
    const secrets = await getSecrets(SECRET_NAME);

    if (!dbFromEnv) {
      DB_HOST = secrets.DATABASE_HOST || DB_HOST;
      DB_USER = secrets.DATABASE_USER || DB_USER;
      DB_PASSWORD = secrets.DATABASE_PASS || DB_PASSWORD;
      DB_DATABASE = secrets.DATABASE_DB || DB_DATABASE;
    }
    for (const name of missingEnv) {
      if (secrets[name]) process.env[name] = secrets[name];
    }

    console.log("Secrets initialized from AWS Secrets Manager");
  } catch (error) {
    console.warn("Failed to fetch secrets from AWS Secrets Manager, using env vars:", error);
  }
}
