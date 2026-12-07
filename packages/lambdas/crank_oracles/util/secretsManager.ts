import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";

const client = new SecretsManagerClient({ region: "us-east-1" });

let cachedSecrets: Record<string, string> | null = null;
let cachedSecretName: string | null = null;

/**
 * Fetches secrets from AWS Secrets Manager with caching.
 * The cache persists across warm Lambda invocations.
 */
export async function getSecrets(secretName: string): Promise<Record<string, string>> {
  if (cachedSecrets && cachedSecretName === secretName) {
    return cachedSecrets;
  }

  const command = new GetSecretValueCommand({ SecretId: secretName });
  const response = await client.send(command);

  if (!response.SecretString) {
    throw new Error(`Secret ${secretName} has no string value`);
  }

  cachedSecrets = JSON.parse(response.SecretString);
  cachedSecretName = secretName;
  return cachedSecrets!;
}

/**
 * Clears the cached secrets (useful for testing or forced refresh).
 */
export function clearSecretsCache(): void {
  cachedSecrets = null;
  cachedSecretName = null;
}
