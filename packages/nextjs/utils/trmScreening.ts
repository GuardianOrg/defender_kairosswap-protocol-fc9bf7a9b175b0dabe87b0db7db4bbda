/**
 * TRM Labs wallet screening, shared by the app's gate (`app/api/compliance`) and the public agent API
 * (`app/api/public/quote`), so both apply the same blocking rules. Server-only: reads TRM_API_KEY.
 */

/**
 * TRM Labs API Types
 */
export interface RiskIndicators {
  category: string;
  categoryId: string;
  categoryRiskScoreLevel: number;
  categoryRiskScoreLevelLabel: string;
  incomingVolumeUsd: string;
  outgoingVolumeUsd: string;
  riskType: string; // "COUNTERPARTY" | "INDIRECT" | "OWNERSHIP"
  totalVolumeUsd: string;
}

export interface Entity {
  category: string;
  categoryId: string;
  entity: string | null;
  riskScoreLevel: number;
  riskScoreLevelLabel: string;
  confidenceScoreLabel: string;
  trmAppUrl: string;
  trmUrn: string;
}

export interface TrmResponse {
  accountExternalId: string | null;
  address: string;
  addressIncomingVolumeUsd?: string;
  addressOutgoingVolumeUsd?: string;
  addressTotalVolumeUsd?: string;
  addressRiskIndicators: RiskIndicators[];
  addressSubmitted: string;
  chain: string;
  entities: Entity[];
  externalId: string | null;
  trmAppUrl: string;
}

export interface WaterfallResponse {
  isCompliant: boolean;
  note: string;
  rule?: number;
  categoryId?: string;
  riskType?: string;
  riskScoreLevel?: number;
  volumePercentage?: number;
}

/**
 * TRM Category IDs - Complete Reference
 *
 * Currently only blocking on OWNERSHIP risk types.
 * All categories are listed here for future reference and easy modification.
 */

// Category IDs for counterparty risk (available for future use)
// const counterpartyHighRiskCategoryIds: Record<number, string> = {
//   69: "Sanctions",
//   36: "Human Trafficking",
//   37: "Sexual Exploitation",
//   38: "Child Sexual Abuse Material (CSAM) - Vendor",
//   628: "Child Sexual Abuse Material (CSAM) - Scam",
//   39: "Child Sexual Abuse Material (CSAM) - Consumer",
//   40: "Child Sexual Abuse Material (CSAM)",
//   41: "Terrorist Financing",
//   633: "Special Measures",
//   44: "Carding / PII Shop",
//   45: "Cybercrime Services",
//   47: "Banned or Controlled Substances",
//   48: "Counterfeit Goods",
//   49: "Piracy",
//   50: "Illicit Goods or Services",
//   34: "Hacked or Exploited Funds",
//   35: "Known Hacker Group",
//   42: "Violent Extremism",
//   58: "Ransomware",
//   62: "Extortion / Blackmail",
//   66: "Mixer",
// };

// Category IDs to block on COUNTERPARTY risk (CURRENTLY BLOCKING THESE)
const counterpartyBlockCategoryIds: Record<number, string> = {
  69: "Sanctions",
  36: "Human Trafficking",
  37: "Sexual Exploitation",
  38: "Child Sexual Abuse Material (CSAM) - Vendor",
  628: "Child Sexual Abuse Material (CSAM) - Scam",
  39: "Child Sexual Abuse Material (CSAM) - Consumer",
  40: "Child Sexual Abuse Material (CSAM)",
  41: "Terrorist Financing",
  633: "Special Measures",
};

// Category IDs for ownership risk (CURRENTLY BLOCKING THESE)
const ownershipHighRiskCategoryIds: Record<number, string> = {
  ...counterpartyBlockCategoryIds,
  10: "High-Risk Exchange",
  34: "Hacked or Exploited Funds",
  35: "Known Hacker Group",
  42: "Violent Extremism",
  44: "Carding / PII Shop",
  45: "Cybercrime Services",
  46: "Darknet Market",
  47: "Banned or Controlled Substances",
  48: "Counterfeit Goods",
  49: "Piracy",
  50: "Illicit Goods or Services",
  57: "Malware",
  58: "Ransomware",
  60: "Imposter Site or Service",
  61: "Scam",
  62: "Extortion / Blackmail",
  64: "ICO Scam",
  629: "Investment Fraud",
  630: "Decentralized Investment Fraud",
  636: "Blocklisted",
};

// Volume-based category IDs (not currently used, but available for future implementation)
// const volumeBasedCategoryIds: Record<number, string> = {
//   10: "High-Risk Exchange",
//   629: "Investment Fraud",
//   630: "Decentralized Investment Fraud",
//   636: "Blocklisted",
// };

// Entity risk score levels (not currently used, but available for future implementation)
const entitiesHighRiskScoreLevels: Record<number, string> = {
  // 10: "High",
  15: "Severe",
};

/**
 * TRM screens an address against its activity on the chain named in the request, so an address is
 * screened on every chain we serve markets on. It is blocked if any chain's result fails.
 */
const SCREENED_CHAINS = ["ethereum", "base"] as const;

/**
 * TRM Risk Screening Waterfall Logic (applied to one chain's result)
 *
 * Current implementation:
 * - Blocks on OWNERSHIP risk with high-risk category IDs
 * - Blocks on COUNTERPARTY risk for severe categories (Sanctions, Human Trafficking, CSAM, etc.)
 * - Blocks on entities with High or Severe risk score levels
 */
export const trmWaterfall = (response: TrmResponse): WaterfallResponse => {
  const { addressRiskIndicators, entities } = response;

  // Rule 1: Block if entity has Severe risk score level
  if (entities && entities.length > 0) {
    for (const entity of entities) {
      if (entitiesHighRiskScoreLevels.hasOwnProperty(entity.riskScoreLevel)) {
        return {
          isCompliant: false,
          note: `Blocked via rule 1: Entity with "${entitiesHighRiskScoreLevels[entity.riskScoreLevel]}" risk score detected (${entity.category})`,
          rule: 1,
          riskType: "ENTITY",
          riskScoreLevel: entity.riskScoreLevel,
        };
      }
    }
  }

  if (!addressRiskIndicators || addressRiskIndicators.length === 0) {
    return {
      isCompliant: true,
      note: "No risk indicators found",
    };
  }

  // Rule 2: Block if OWNERSHIP risk with severe risk category
  for (const indicator of addressRiskIndicators) {
    if (ownershipHighRiskCategoryIds.hasOwnProperty(indicator.categoryId) && indicator.riskType === "OWNERSHIP") {
      return {
        isCompliant: false,
        note: `Blocked via rule 2: OWNERSHIP risk detected for category "${ownershipHighRiskCategoryIds[Number(indicator.categoryId)]}" (ID: ${indicator.categoryId})`,
        rule: 2,
        categoryId: indicator.categoryId,
        riskType: indicator.riskType,
      };
    }
  }

  // Rule 3: Block if COUNTERPARTY risk with severe categories
  for (const indicator of addressRiskIndicators) {
    if (counterpartyBlockCategoryIds.hasOwnProperty(indicator.categoryId) && indicator.riskType === "COUNTERPARTY") {
      return {
        isCompliant: false,
        note: `Blocked via rule 3: COUNTERPARTY risk detected for category "${counterpartyBlockCategoryIds[Number(indicator.categoryId)]}" (ID: ${indicator.categoryId})`,
        rule: 3,
        categoryId: indicator.categoryId,
        riskType: indicator.riskType,
      };
    }
  }

  // Future rules can be added here:
  // - Rule 4: Block if volume from risky categories exceeds threshold

  return {
    isCompliant: true,
    note: "Address passed all compliance checks",
  };
};

export type ScreeningResult =
  | { status: "compliant" }
  | { status: "blocked"; chain: string; note: string; rule?: number; categoryId?: string; riskType?: string }
  | { status: "unavailable"; error: string };

/**
 * Screen `address` on every chain in SCREENED_CHAINS. Fails closed: a missing key, an upstream error, a
 * timeout or a malformed response is "unavailable", never "compliant". The caller validates the address.
 */
export const screenAddress = async (address: string): Promise<ScreeningResult> => {
  const TRM_API_KEY = process.env.TRM_API_KEY;
  if (!TRM_API_KEY) {
    console.error("TRM_API_KEY not configured");
    return { status: "unavailable", error: "Screening not configured" };
  }

  try {
    // Call TRM Labs API to screen the address
    // https://docs.trmlabs.com/reference/screenaddress
    // TRM uses Basic Auth - encode the API key as "API_KEY:API_KEY" (key twice)
    const base64ApiKey = Buffer.from(`${TRM_API_KEY}:${TRM_API_KEY}`).toString("base64");

    const trmController = new AbortController();
    const trmTimeoutId = setTimeout(() => trmController.abort(), 10_000);

    const response = await fetch(`https://api.trmlabs.com/public/v2/screening/addresses`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Basic ${base64ApiKey}`,
      },
      body: JSON.stringify(SCREENED_CHAINS.map(chain => ({ address, chain }))),
      signal: trmController.signal,
    });
    clearTimeout(trmTimeoutId);

    if (!response.ok) {
      console.error("TRM API error:", response.status, await response.text());
      return { status: "unavailable", error: "Screening service unavailable" };
    }

    const data: TrmResponse[] = await response.json();

    // TRM returns one screening result per requested chain; a missing result fails closed
    if (!data || !Array.isArray(data) || data.length !== SCREENED_CHAINS.length) {
      return { status: "unavailable", error: "Invalid response from screening service" };
    }

    // Run waterfall risk assessment on each chain's result; the first failure blocks
    const result = data.map(r => ({ chain: r.chain, ...trmWaterfall(r) })).find(r => !r.isCompliant);
    if (!result) return { status: "compliant" };

    console.warn("Address blocked:", {
      address,
      chain: result.chain,
      rule: result.rule,
      categoryId: result.categoryId,
      riskType: result.riskType,
      note: result.note,
    });
    const { chain, note, rule, categoryId, riskType } = result;
    return { status: "blocked", chain, note, rule, categoryId, riskType };
  } catch (error) {
    console.error("Compliance check error:", error);
    return { status: "unavailable", error: "Screening service unavailable" };
  }
};
