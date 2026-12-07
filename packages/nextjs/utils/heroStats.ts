// Live protocol metrics live in `hooks/useProtocolHeroStats.ts` — Blueprint and KairosV1Hero
// consume that hook directly. Static branding constants remain below.

/** Investors / backers shown in hero sections.
 *  logoFill: "dark" = SVG is dark/black (invert in dark mode),
 *            "light" = SVG is white (invert in light mode),
 *            "current" = uses currentColor (inherits text color, no inversion needed) */
export const BACKERS = [
  {
    name: "Alliance",
    logo: "/alliance.svg",
    url: "https://alliance.xyz/companies/kairos",
    logoSize: "lg" as const,
    logoFill: "dark" as const,
  },
  { name: "6MV", logo: "/6mv.svg", url: "https://6thman.ventures/", logoFill: "light" as const },
  {
    name: "Lattice",
    logo: "/lattice.svg",
    url: "https://www.lattice.fund/writing-and-press/investing-in-kairos",
    logoFill: "dark" as const,
  },
] as const;

/** Oracle providers powering the protocol — hidden for now (see RATE_FEEDS). */
export const ORACLES = ["Pyth", "Chainlink"] as const;

/** Rate feeds powering the protocol's markets */
export const RATE_FEEDS = ["Aave"] as const;

/** Ecosystem memberships */
export const MEMBERSHIPS = [
  { name: "Circle Alliance", url: "https://partners.circle.com/partner/kairos" },
  { name: "Alliance DAO", url: "https://alliance.xyz/companies/kairos" },
] as const;

/** Alliance "Backed by" badge */
export const ALLIANCE_BADGE = {
  url: "https://alliance.xyz/companies/kairos",
  darkSrc: "https://alliance.xyz/share/backed-by.png",
  lightSrc: "https://alliance.xyz/share/backed-by.png?mode=light",
} as const;

/** Security audit information */
export const AUDITS = {
  firms: ["Guardian", "Octane"] as const,
  reportUrl: "https://docs.kairosswap.com/dev-docs/audit-reports",
  /** Each firm's own report (the homepage hero links them). */
  reports: {
    Guardian: "https://docs.kairosswap.com/dev-docs/audit-reports/guardian",
    Octane: "https://docs.kairosswap.com/dev-docs/audit-reports/octane",
  },
} as const;
