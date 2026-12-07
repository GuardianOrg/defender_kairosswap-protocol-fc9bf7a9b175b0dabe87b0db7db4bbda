import { Contract, type Provider, getAddress } from "ethers";

/**
 * The protocol multisig: Admin.PROTOCOL_MULTISIG() on mainnet, the same Safe (1.4.1, 2-of-2, same owners)
 * deployed on Base. The legacy Base Admin points PROTOCOL_MULTISIG at the deployer, so it is not read from
 * there.
 */
export const PROTOCOL_MULTISIG = "0x8880Ac6F40BAB525570c266d3A3EFB4ba6823606";

/**
 * The market owner: the Safe (1.4.1, 2-of-2) that owns Kairos' SwapCore markets on mainnet, deployed at the same
 * address on Base.
 */
export const MARKET_OWNER_SAFE = "0xF8d58c9700d52E3a22E993Cd1CFE0D2a4dEAcE54";

/**
 * Owner and fee treasury shared by every order book deploy (deploy/rateorderbook): RATE_ORDER_BOOK_OWNER, falling
 * back to the market owner Safe (`deployer` names the deploying key), and RATE_ORDER_BOOK_TREASURY, falling back to
 * the protocol multisig. The owner can hand over later (Ownable2Step) and move the treasury with setTreasury.
 */
export function rateOrderBookRoles(deployer: string): {
  owner: string;
  treasury: string;
  ownerIsSafe: boolean;
  treasuryIsMultisig: boolean;
} {
  const owner =
    process.env.RATE_ORDER_BOOK_OWNER?.trim().toLowerCase() === "deployer"
      ? getAddress(deployer)
      : roleAddress("RATE_ORDER_BOOK_OWNER", MARKET_OWNER_SAFE);
  const treasury = roleAddress("RATE_ORDER_BOOK_TREASURY", PROTOCOL_MULTISIG);
  return {
    owner,
    treasury,
    ownerIsSafe: owner === getAddress(MARKET_OWNER_SAFE),
    treasuryIsMultisig: treasury === getAddress(PROTOCOL_MULTISIG),
  };
}

function roleAddress(name: string, fallback: string): string {
  const value = process.env[name]?.trim();
  if (!value) return getAddress(fallback);
  try {
    return getAddress(value);
  } catch {
    throw new Error(`${name} is not an address: ${value}`);
  }
}

/**
 * Refuses a deploy whose default owner or treasury is not its Safe on this network (a chain where it is not
 * deployed, or a different contract there), so a book is never owned by, or pays fees to, an address nobody controls.
 */
export async function requireSafeRoles(
  provider: Provider,
  roles: { owner: string; treasury: string; ownerIsSafe: boolean; treasuryIsMultisig: boolean },
) {
  const checks = [
    { on: roles.ownerIsSafe, address: roles.owner, label: "market owner Safe", env: "RATE_ORDER_BOOK_OWNER" },
    {
      on: roles.treasuryIsMultisig,
      address: roles.treasury,
      label: "protocol multisig",
      env: "RATE_ORDER_BOOK_TREASURY",
    },
  ];
  for (const { on, address, label, env } of checks) {
    if (!on) continue;
    const safe = new Contract(address, ["function getThreshold() view returns (uint256)"], provider);
    const threshold = await safe.getThreshold().catch(() => undefined);
    if (threshold === undefined) throw new Error(`The ${label} ${address} is not a Safe on this network: set ${env}`);
  }
}
