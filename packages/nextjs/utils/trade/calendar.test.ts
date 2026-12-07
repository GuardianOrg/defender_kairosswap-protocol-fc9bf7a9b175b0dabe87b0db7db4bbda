/**
 * Run: pnpm test:trade (or tsx utils/trade/calendar.test.ts)
 */
import { buildClaimIcs, claimIcsFileName, foldLine, icsDate, icsDateTime, icsText } from "./calendar";

let failures = 0;
const eq = (name: string, got: unknown, want: unknown) => {
  const a = JSON.stringify(got);
  const b = JSON.stringify(want);
  const ok = a === b;
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: got ${a}, want ${b}`);
};
const ok = (name: string, cond: boolean) => {
  if (!cond) failures++;
  console.log(`${cond ? "PASS" : "FAIL"} ${name}`);
};

// Tue 13 Oct 2026 14:02:09 UTC, and 30 days later: Thu 12 Nov 2026 14:02:09 UTC.
const OPENED = Date.UTC(2026, 9, 13, 14, 2, 9) / 1000;
const ENDS = OPENED + 30 * 86_400;
const NOW = Date.UTC(2026, 9, 13, 14, 5, 0) / 1000;

// ── Dates are the UTC day, as the success screen names them ──
eq("icsDate", icsDate(ENDS), "20261112");
eq("icsDateTime", icsDateTime(OPENED), "20261013T140209Z");
eq("icsDate late in the UTC day stays on that day", icsDate(Date.UTC(2026, 10, 12, 23, 59, 59) / 1000), "20261112");
eq("file name", claimIcsFileName(ENDS), "kairos-claim-2026-11-12.ics");

// ── Text escaping (RFC 5545 §3.3.11) ──
eq("escapes", icsText("a,b;c\\d\ne"), "a\\,b\\;c\\\\d\\ne");

// ── Folding (RFC 5545 §3.1): ≤ 75 octets per line, continuations start with a space ──
const long = `DESCRIPTION:${"x".repeat(200)}`;
const folded = foldLine(long);
const parts = folded.split("\r\n");
ok("folds a long line", parts.length > 1);
ok(
  "every folded line is ≤ 75 octets",
  parts.every(p => new TextEncoder().encode(p).length <= 75),
);
ok(
  "continuations start with one space",
  parts.slice(1).every(p => p.startsWith(" ") && !p.startsWith("  ")),
);
eq("unfolding gives the line back", parts.map((p, i) => (i === 0 ? p : p.slice(1))).join(""), long);
const multi = `SUMMARY:${"é".repeat(60)}`;
const multiParts = foldLine(multi).split("\r\n");
ok(
  "multi-byte text folds on code points within 75 octets",
  multiParts.every(p => new TextEncoder().encode(p).length <= 75) &&
    multiParts.map((p, i) => (i === 0 ? p : p.slice(1))).join("") === multi,
);
eq("a short line is untouched", foldLine("VERSION:2.0"), "VERSION:2.0");

// ── The event ──
const ics = buildClaimIcs({ endsAtSec: ENDS, url: "https://kairosswap.com/portfolio", nowSec: NOW });
const lines = ics.split("\r\n");
ok("CRLF line endings, ending in CRLF", ics.endsWith("\r\n") && !/[^\r]\n/.test(ics));
eq("begins as a calendar", lines.slice(0, 2), ["BEGIN:VCALENDAR", "VERSION:2.0"]);
ok("has one event", ics.split("BEGIN:VEVENT").length === 2 && ics.includes("END:VEVENT"));
ok("timed start at the end", lines.includes("DTSTART:20261112T140209Z"));
ok("ends 15 minutes later", lines.includes("DTEND:20261112T141709Z"));
ok("no all-day dates", !ics.includes("VALUE=DATE"));
ok("summary", lines.includes("SUMMARY:Claim your Kairos position"));
ok("stamp is the given now", lines.includes("DTSTAMP:20261013T140500Z"));
ok("url is Portfolio", lines.includes("URL:https://kairosswap.com/portfolio"));
const unfolded = ics.replace(/\r\n /g, "");
ok("description gives the end time in UTC", unfolded.includes("ends at 14:02 UTC"));
ok("description says how to claim", unfolded.includes("Claim it in Portfolio (a keeper may do it for you)."));
ok("no address in the file", !/0x[0-9a-f]{6,}/i.test(ics));
ok("no amount in the file", !/\$|USDC|USDT/.test(ics));
ok(
  "every line is ≤ 75 octets",
  lines.every(l => new TextEncoder().encode(l).length <= 75),
);
ok(
  "the same input gives the same file",
  buildClaimIcs({ endsAtSec: ENDS, url: "https://kairosswap.com/portfolio", nowSec: NOW }) === ics,
);
ok(
  "a different end day gives a different UID",
  !buildClaimIcs({ endsAtSec: ENDS + 86_400, url: "u", nowSec: NOW }).includes(`UID:kairos-claim-${ENDS}@`),
);

if (failures > 0) {
  console.error(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log("\nAll calendar tests passed.");
