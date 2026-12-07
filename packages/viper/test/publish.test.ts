/**
 * Publish-snapshot tests — the static export that feeds the hosted board.
 * Offline, filesystem-only: `pnpm test` → `tsx --test`.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";

import { publishSnapshot } from "../src/ui/publish";
import { setTriage } from "../src/ui/triage";

function fixture(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "viper-pub-"));
  fs.mkdirSync(path.join(dir, "reports"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "findings.json"),
    JSON.stringify([
      {
        id: "VIP-abc123",
        target: "SwapCore@kairos",
        block: "latest",
        class: "vest-cap-bypass",
        severity: "high",
        status: "open",
        title: "NAV sandwich via mid-vest anchor ratchet",
        description: "Deposit, poke NAV up, withdraw inflated value before vest.",
        poc: "contract P {}",
        profitDelta: "500000000",
        honestPriced: true,
        modelsFoundBy: ["claude-code-fable"],
        firstFound: "2026-07-20T00:00:00Z",
      },
    ]),
  );
  const tob = {
    model: "claude-code-fable",
    target: "SwapCore@kairos",
    at: "2026-07-20T00:00:00Z",
    markdown: "# ToB\n\nNarrative.",
    findings: [{ title: "Unchecked admin setter", class: "centralization", severity: "medium", pocable: false }],
  };
  fs.writeFileSync(path.join(dir, "reports", "tob-x.json"), JSON.stringify(tob));
  fs.writeFileSync(path.join(dir, "reports", "tob-x.md"), tob.markdown);
  return dir;
}

test("publishSnapshot emits the expected file set and issue shape", () => {
  const data = fixture();
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "viper-out-")), "published");
  const summary = publishSnapshot(data, out, data, "2026-07-22T00:00:00Z");

  assert.equal(summary.issues, 2); // one validated finding + one ToB lead
  assert.equal(summary.reports, 1);

  const files = fs.readdirSync(out).sort();
  assert.deepEqual(files, ["clusters.json", "issues.json", "manifest.json", "prompts.json", "reports", "reports.json"]);

  const issues = JSON.parse(fs.readFileSync(path.join(out, "issues.json"), "utf8")).issues as Array<Record<string, unknown>>;
  assert.ok(issues.every(i => i.triage === "open"), "every issue exports as open");
  assert.ok(!issues.some(i => "triageNote" in i && i.triageNote), "no triage note baked into the snapshot");

  const prompts = JSON.parse(fs.readFileSync(path.join(out, "prompts.json"), "utf8")).prompts as Record<string, string>;
  assert.deepEqual(Object.keys(prompts).sort(), issues.map(i => i.id as string).sort());
  assert.ok(Object.values(prompts)[0].includes("NAV sandwich"), "prompt embeds the finding title");

  assert.equal(fs.readFileSync(path.join(out, "reports", "tob-x.md"), "utf8"), "# ToB\n\nNarrative.");

  const manifest = JSON.parse(fs.readFileSync(path.join(out, "manifest.json"), "utf8"));
  assert.deepEqual(manifest.counts, { issues: 2, reports: 1 });
  assert.equal(manifest.publishedAt, "2026-07-22T00:00:00Z");
});

test("publishSnapshot ignores local triage.json (hosted board owns triage)", () => {
  const data = fixture();
  setTriage(data, "VIP-abc123", "resolved", "2026-07-21T00:00:00Z", "fixed locally");
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "viper-out-")), "published");
  publishSnapshot(data, out, data, "2026-07-22T00:00:00Z");

  const issues = JSON.parse(fs.readFileSync(path.join(out, "issues.json"), "utf8")).issues as Array<Record<string, unknown>>;
  const resolved = issues.find(i => i.id === "VIP-abc123");
  assert.equal(resolved?.triage, "open", "local triage state is not exported");
});

test("publishSnapshot throws on an empty data dir", () => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "viper-empty-"));
  assert.throws(() => publishSnapshot(empty, path.join(empty, "out"), empty, "2026-07-22T00:00:00Z"), /no findings or reports/);
});
