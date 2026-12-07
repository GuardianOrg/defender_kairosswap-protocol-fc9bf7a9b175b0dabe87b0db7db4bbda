import { ethers } from "ethers";

// Type for the validator response
export type AddressValidationResult = {
  valid: boolean;
  compliant: boolean;
  address?: string;
  error?: string;
  riskLevel?: string;
  /**
   * Why the address did not clear, so the caller can tell the user: "blocked" is a real screening
   * verdict; "rate_limited" and "unavailable" mean screening could not run (fail closed).
   */
  reason?: "invalid" | "blocked" | "rate_limited" | "unavailable";
  /** HTTP status of /api/compliance, when it answered. */
  status?: number;
};

/**
 * Validate ETH address and check compliance
 *
 * This function:
 * 1. Validates the Ethereum address format
 * 2. Checks the address against compliance/sanctions lists via internal API
 * 3. Returns validation result with compliance status
 *
 * @param address - The Ethereum address to validate
 * @returns Promise<AddressValidationResult>
 */
export const addressValidator = async (address: string): Promise<AddressValidationResult> => {
  // Validate Ethereum address format
  try {
    if (!address || !ethers.isAddress(address)) {
      return {
        valid: false,
        compliant: false,
        error: "Invalid Ethereum address format",
        reason: "invalid",
      };
    }
  } catch {
    return {
      valid: false,
      compliant: false,
      error: "Invalid Ethereum address format",
    };
  }

  // Get checksummed address
  const validAddress = ethers.getAddress(address);

  try {
    // Call internal API route that proxies to TRM
    const response = await fetch("/api/compliance", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ address: validAddress }),
    });

    const data = await response.json().catch(() => ({}));

    // A screening verdict carries `compliant: false`; the route's origin check also answers 403
    // (`{ error: "Forbidden" }`), which is a broken request, not a flagged wallet.
    if (response.status === 403 && data.compliant === false) {
      // Address is flagged as non-compliant
      return {
        valid: true,
        compliant: false,
        address: validAddress,
        error: data.reason || "Address failed compliance screening",
        riskLevel: data.riskLevel,
        reason: "blocked",
        status: 403,
      };
    }

    // Clear only on an explicit affirmative verdict: a 200 whose body is empty, malformed or cut off
    // (json() fell back to {}) carries no verdict and falls through to the fail-closed branch below.
    if (response.status === 200 && data.compliant === true) {
      // Address passed compliance check
      return {
        valid: true,
        compliant: true,
        address: validAddress,
        // riskLevel: data.riskLevel,
      };
    }

    // Unexpected status — fail closed
    return {
      valid: true,
      compliant: false,
      address: validAddress,
      error: data.error || "Compliance check unavailable",
      reason: response.status === 429 ? "rate_limited" : "unavailable",
      status: response.status,
    };
  } catch (error) {
    console.error(error);
    // Fail closed — block connection when screening is unavailable
    return {
      valid: true,
      compliant: false,
      address: validAddress,
      error: "Compliance check failed",
      reason: "unavailable",
    };
  }
};

export default addressValidator;
