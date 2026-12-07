import { asBigInt } from "../probes";
import { MAINNET } from "../tokens";
import type { PositionProbe, PositionSourceAdapter, ProbeDiscovery, ProbeResult, ReadCall } from "../types";
import type { Abi, Address } from "viem";

/**
 * Aave V4 — hub-and-spoke. Users hold positions on a *Spoke*, per reserve id, and the Spoke reports
 * them in underlying units (`getUserTotalDebt`, `getUserSuppliedAssets`). Reserve ids are not
 * published in any address book, so the reserve table is *discovered*: one user-independent read
 * round (`getReserveCount` + `getReserve(i)` for i < MAX_RESERVES_PER_SPOKE, cached for the
 * session) yields the (reserveId → underlying) map that the per-user probes are built from.
 *
 * Spoke addresses: bgd-labs/aave-address-book `AaveV4Ethereum.SPOKES` (2026-09). Interface:
 * aave/aave-v4 `src/spoke/interfaces/ISpoke.sol` (ReserveFlags is a `uint8` user-defined type).
 */
const SPOKE_ABI = [
  { type: "function", name: "getReserveCount", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  {
    type: "function",
    name: "getReserve",
    stateMutability: "view",
    inputs: [{ name: "reserveId", type: "uint256" }],
    outputs: [
      {
        type: "tuple",
        components: [
          { name: "underlying", type: "address" },
          { name: "hub", type: "address" },
          { name: "assetId", type: "uint16" },
          { name: "decimals", type: "uint8" },
          { name: "collateralRisk", type: "uint24" },
          { name: "flags", type: "uint8" },
          { name: "dynamicConfigKey", type: "uint32" },
        ],
      },
    ],
  },
  {
    type: "function",
    name: "getUserTotalDebt",
    stateMutability: "view",
    inputs: [
      { name: "reserveId", type: "uint256" },
      { name: "user", type: "address" },
    ],
    outputs: [{ type: "uint256" }],
  },
  {
    type: "function",
    name: "getUserSuppliedAssets",
    stateMutability: "view",
    inputs: [
      { name: "reserveId", type: "uint256" },
      { name: "user", type: "address" },
    ],
    outputs: [{ type: "uint256" }],
  },
] as const satisfies Abi;

export interface AaveV4Spoke {
  /** Slug used in probe keys, e.g. "main". */
  slug: string;
  /** Shown in option labels, e.g. "Main Spoke". */
  name: string;
  address: Address;
}

/** Spokes where borrowing / supplying general-purpose assets happens. Treasury / tokenization spokes are not user venues. */
export const AAVE_V4_MAINNET_SPOKES: AaveV4Spoke[] = [
  { slug: "main", name: "Main Spoke", address: "0x94e7A5dCbE816e498b89aB752661904E2F56c485" },
  { slug: "bluechip", name: "Bluechip Spoke", address: "0x973a023A77420ba610f06b3858aD991Df6d85A08" },
  { slug: "lido", name: "Lido eSpoke", address: "0xe1900480ac69f0B296841Cd01cC37546d92F35Cd" },
  { slug: "etherfi", name: "EtherFi eSpoke", address: "0xbF10BDfE177dE0336aFD7fcCF80A904E15386219" },
  { slug: "kelp", name: "Kelp eSpoke", address: "0x3131FE68C4722e726fe6B2819ED68e514395B9a4" },
  { slug: "ethena-correlated", name: "Ethena Correlated Spoke", address: "0x58131E79531caB1d52301228d1f7b842F26B9649" },
  { slug: "ethena-ecosystem", name: "Ethena Ecosystem Spoke", address: "0xba1B3D55D249692b669A164024A838309B7508AF" },
  { slug: "lombard-btc", name: "Lombard BTC Spoke", address: "0x7EC68b5695e803e98a21a9A05d744F28b0a7753D" },
];

/** Reserve ids scanned per spoke (0-based; the count read caps what is actually used). */
export const MAX_RESERVES_PER_SPOKE = 24;

const ZERO = "0x0000000000000000000000000000000000000000";

/** getReserve() decodes as a named object (viem) or a positional tuple; accept both. */
const reserveUnderlying = (r: ProbeResult): Address | null => {
  if (!r) return null;
  const v = Array.isArray(r) ? r[0] : (r as { underlying?: unknown }).underlying;
  return typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v) && v.toLowerCase() !== ZERO ? (v as Address) : null;
};

/** Discovery calls for one spoke: [count, getReserve(0), …, getReserve(MAX-1)]. */
export const spokeDiscoveryCalls = (spoke: AaveV4Spoke): ReadCall[] => [
  { address: spoke.address, abi: SPOKE_ABI, functionName: "getReserveCount" },
  ...Array.from({ length: MAX_RESERVES_PER_SPOKE }, (_, i) => ({
    address: spoke.address,
    abi: SPOKE_ABI,
    functionName: "getReserve",
    args: [BigInt(i)],
  })),
];

/** The debt + supply probes for one listed reserve. */
export const spokeReserveProbes = (spoke: AaveV4Spoke, reserveId: number, underlying: Address): PositionProbe[] => {
  const common = { asset: underlying, source: spoke.address, venueContext: spoke.name };
  const args = (user: Address) => [BigInt(reserveId), user] as const;
  return [
    {
      ...common,
      key: `${spoke.slug}-r${reserveId}-debt`,
      side: "debt",
      calls: user => [{ address: spoke.address, abi: SPOKE_ABI, functionName: "getUserTotalDebt", args: args(user) }],
      decode: r => asBigInt(r[0]),
    },
    {
      ...common,
      key: `${spoke.slug}-r${reserveId}-yield`,
      side: "yield",
      calls: user => [
        { address: spoke.address, abi: SPOKE_ABI, functionName: "getUserSuppliedAssets", args: args(user) },
      ],
      decode: r => asBigInt(r[0]),
    },
  ];
};

/** Build discovery for a set of spokes: results are laid out spoke by spoke, count first. */
export const aaveV4Discovery = (spokes: AaveV4Spoke[]): ProbeDiscovery => ({
  calls: spokes.flatMap(spokeDiscoveryCalls),
  build: results => {
    const probes: PositionProbe[] = [];
    const stride = 1 + MAX_RESERVES_PER_SPOKE;
    spokes.forEach((spoke, s) => {
      const base = s * stride;
      const count = asBigInt(results[base]);
      // A failed count read means the spoke itself didn't answer — skip it rather than trust
      // whatever getReserve returned.
      if (count === null) return;
      const limit = Math.min(Number(count), MAX_RESERVES_PER_SPOKE);
      for (let i = 0; i < limit; i++) {
        const underlying = reserveUnderlying(results[base + 1 + i]);
        if (underlying) probes.push(...spokeReserveProbes(spoke, i, underlying));
      }
    });
    return probes;
  },
});

export const aaveV4: PositionSourceAdapter = {
  id: "aave-v4",
  name: "Aave V4",
  venueMatch: /aave\s*v4/i,
  probes: {},
  discovery: {
    [MAINNET]: aaveV4Discovery(AAVE_V4_MAINNET_SPOKES),
  },
};
