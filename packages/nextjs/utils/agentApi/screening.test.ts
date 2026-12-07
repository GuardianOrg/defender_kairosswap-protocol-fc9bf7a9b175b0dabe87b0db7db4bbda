/**
 * Run: pnpm test:agent-api
 *
 * TRM screening as the public agent API uses it: the shared waterfall rules, fail-closed handling and the
 * per-address verdict cache. `fetch` is stubbed; no network.
 */
import { screenAgentAccount } from "./screening";
import { type TrmResponse, trmWaterfall } from "~~/utils/trmScreening";

let failures = 0;
const eq = (name: string, got: unknown, want: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failures++;
  console.log(
    `${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : `\n  got:  ${JSON.stringify(got)}\n  want: ${JSON.stringify(want)}`}`,
  );
};

const clean = (chain: string): TrmResponse =>
  ({ address: "0x", addressSubmitted: "0x", chain, addressRiskIndicators: [], entities: [] }) as unknown as TrmResponse;
const sanctioned = (chain: string): TrmResponse =>
  ({
    ...clean(chain),
    addressRiskIndicators: [{ categoryId: "69", category: "Sanctions", riskType: "OWNERSHIP" }],
  }) as unknown as TrmResponse;

// --- waterfall rules (unchanged by the extraction from app/api/compliance) ---
eq("clean address passes", trmWaterfall(clean("ethereum")).isCompliant, true);
eq("sanctions ownership blocks (rule 2)", trmWaterfall(sanctioned("ethereum")).rule, 2);
eq(
  "sanctions counterparty blocks (rule 3)",
  trmWaterfall({
    ...clean("ethereum"),
    addressRiskIndicators: [{ categoryId: "69", riskType: "COUNTERPARTY" }],
  } as unknown as TrmResponse).rule,
  3,
);
eq(
  "mixer counterparty does not block",
  trmWaterfall({
    ...clean("ethereum"),
    addressRiskIndicators: [{ categoryId: "66", riskType: "COUNTERPARTY" }],
  } as unknown as TrmResponse).isCompliant,
  true,
);
eq(
  "severe entity blocks (rule 1)",
  trmWaterfall({ ...clean("ethereum"), entities: [{ riskScoreLevel: 15, category: "x" }] } as unknown as TrmResponse)
    .rule,
  1,
);

// --- screenAgentAccount with a stubbed TRM ---
let calls = 0;
let reply: () => Response = () => new Response("[]");
globalThis.fetch = (async () => {
  calls++;
  return reply();
}) as typeof fetch;
const json = (body: unknown) => () => new Response(JSON.stringify(body), { status: 200 });

const run = async () => {
  // Silence the expected console.error/warn from fail-closed and blocked paths.
  console.error = () => {};
  console.warn = () => {};

  delete process.env.TRM_API_KEY;
  eq(
    "no key → unavailable",
    (await screenAgentAccount("0x0000000000000000000000000000000000000001")).status,
    "unavailable",
  );
  eq("no key → no TRM call", calls, 0);

  process.env.TRM_API_KEY = "test";
  reply = json([clean("ethereum"), clean("base")]);
  eq(
    "clean on both chains → compliant",
    (await screenAgentAccount("0x00000000000000000000000000000000000000Aa")).status,
    "compliant",
  );
  eq(
    "same address, other case → cached",
    (await screenAgentAccount("0x00000000000000000000000000000000000000aA")).status,
    "compliant",
  );
  eq("compliant verdict cached (one TRM call)", calls, 1);

  reply = json([clean("ethereum"), sanctioned("base")]);
  eq(
    "blocked on any chain → blocked",
    (await screenAgentAccount("0x00000000000000000000000000000000000000bb")).status,
    "blocked",
  );
  reply = json([clean("ethereum"), clean("base")]);
  eq(
    "blocked verdict cached",
    (await screenAgentAccount("0x00000000000000000000000000000000000000bb")).status,
    "blocked",
  );

  const before = calls;
  reply = () => new Response("boom", { status: 500 });
  eq(
    "TRM 500 → unavailable",
    (await screenAgentAccount("0x00000000000000000000000000000000000000cc")).status,
    "unavailable",
  );
  reply = json([clean("ethereum")]);
  eq(
    "missing chain result → unavailable",
    (await screenAgentAccount("0x00000000000000000000000000000000000000cc")).status,
    "unavailable",
  );
  eq("unavailable not cached (re-screened)", calls - before, 2);
  reply = json([clean("ethereum"), clean("base")]);
  eq(
    "recovers once TRM is back",
    (await screenAgentAccount("0x00000000000000000000000000000000000000cc")).status,
    "compliant",
  );

  if (failures > 0) {
    process.stdout.write(`\n${failures} failure(s)\n`);
    process.exit(1);
  }
  console.log("\nall screening tests passed");
};

run();
