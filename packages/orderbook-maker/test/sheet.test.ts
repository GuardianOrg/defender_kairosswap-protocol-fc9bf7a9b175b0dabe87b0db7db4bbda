import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_STALE_MINUTES, parseCsv, parseSheet, parseTabs, sheetCsvUrl } from "../src/sheet";
import { loadStrategy, strategyFrom } from "../src/strategy";
import fs from "fs";
import path from "path";

const sheet = (...rows: string[]) => ["book,setting,value,notes", ...rows].join("\r\n");

describe("sheetCsvUrl", () => {
  it("turns a Sheets link into the live CSV export of its tab", () => {
    assert.equal(
      sheetCsvUrl("https://docs.google.com/spreadsheets/d/AbC-12_x/edit#gid=123"),
      "https://docs.google.com/spreadsheets/d/AbC-12_x/export?format=csv&gid=123",
    );
    assert.equal(
      sheetCsvUrl("https://docs.google.com/spreadsheets/d/AbC/edit?usp=sharing"),
      "https://docs.google.com/spreadsheets/d/AbC/export?format=csv&gid=0",
    );
  });

  it("reads other URLs, published copies included, as given", () => {
    const published = "https://docs.google.com/spreadsheets/d/e/2PACX-x/pub?output=csv";
    assert.equal(sheetCsvUrl(published), published);
    assert.equal(sheetCsvUrl("https://example.com/maker.csv"), "https://example.com/maker.csv");
  });
});

describe("parseCsv", () => {
  it("handles quoted commas, doubled quotes and CRLF", () => {
    assert.deepEqual(parseCsv('a,"b, c","say ""hi"""\r\nd,,e'), [
      ["a", "b, c", 'say "hi"'],
      ["d", "", "e"],
    ]);
  });
});

describe("parseSheet", () => {
  it("reads settings, lists and halts per entry, ignoring notes and blank rows", () => {
    const c = parseSheet(
      sheet(
        "default,halt,FALSE,",
        "compound,halt,TRUE,stop compound",
        ",,,",
        "default,staleMinutes,5,",
        "default,maxDailyLoss,10,",
        "aave,forecast.spot,0.25,",
        "aave,forecast.twar24h,0.75,",
        "compound,sigma.12,71.8,",
        "compound,sigma.6,60.8,",
        "default,ladder.0.1,2,",
        "default,ladder.0,1,",
      ),
    );
    // compound by its row; the books with no halt row of their own are halted too.
    assert.deepEqual([...c.halted].sort(), ["aave", "aave7d", "compound", "compound7d", "ethfunding", "funding"]);
    assert.deepEqual([...c.unlisted].sort(), ["aave", "aave7d", "compound7d", "ethfunding", "funding"]);
    assert.equal(c.staleMinutes, 5);
    assert.deepEqual(c.overrides, {
      default: {
        maxDailyLoss: 10,
        ladder: [
          { sigma: 0, weight: 1 },
          { sigma: 0.1, weight: 2 },
        ],
      },
      aave: { forecast: { spot: 0.25, twar24h: 0.75 } },
      compound: {
        sigma: [
          { hoursLeft: 6, bp: 60.8 },
          { hoursLeft: 12, bp: 71.8 },
        ],
      },
    });
    assert.equal(strategyFrom("aave", c.overrides).maxDailyLoss, 10);
    assert.equal(strategyFrom("compound", c.overrides).sigma[0].bp, 60.8);
  });

  it("halts every book when the sheet has no halt rows, with the default stale limit", () => {
    const c = parseSheet(sheet());
    assert.deepEqual([...c.halted].sort(), ["aave", "aave7d", "compound", "compound7d", "ethfunding", "funding"]);
    assert.equal(c.staleMinutes, DEFAULT_STALE_MINUTES);
    assert.deepEqual(c.overrides, {});
  });

  it("runs a book only once its own halt row says FALSE", () => {
    const c = parseSheet(sheet("aave,halt,FALSE,", "compound,halt,TRUE,"));
    assert.equal(c.halted.has("aave"), false);
    assert.equal(c.halted.has("compound"), true);
    assert.equal(c.unlisted.has("compound"), false, "a TRUE row is a halt, not a missing row");
    for (const book of ["aave7d", "compound7d", "funding", "ethfunding"]) {
      assert.equal(c.halted.has(book), true, `${book} has no row`);
      assert.equal(c.unlisted.has(book), true);
    }
    // default FALSE doesn't stand in for a book's own row.
    assert.equal(parseSheet(sheet("default,halt,FALSE,")).halted.has("aave"), true);
    // Any TRUE row halts, as before.
    assert.equal(parseSheet(sheet("aave,halt,FALSE,", "aave,halt,TRUE,")).halted.has("aave"), true);
  });

  it("rejects a sheet it would misread", () => {
    assert.throws(() => parseSheet("setting,value\nhalt,TRUE"), /first row/);
    assert.throws(() => parseSheet(sheet("bitcoin,halt,TRUE,")), /book must be/);
    assert.throws(() => parseSheet(sheet("default,maxDailyLos,10,")), /unknown setting/);
    assert.throws(() => parseSheet(sheet("default,maxDailyLoss,ten,")), /not a number/);
    assert.throws(() => parseSheet(sheet("default,halt,maybe,")), /TRUE or FALSE/);
    assert.throws(() => parseSheet(sheet("aave,staleMinutes,5,")), /default only/);
    assert.throws(() => parseSheet(sheet("aave,forecast.twar2h,1,")), /forecast input/);
  });

  it("leaves strategy validation to strategyFrom", () => {
    const c = parseSheet(sheet("default,quoteLifetimeMinutes,5,"));
    assert.throws(() => strategyFrom("aave", c.overrides), /quoteLifetimeMinutes/);
  });

  it("refuses a default forecast or sigma standing in for a book's own", () => {
    const aaveSigma = ["default,sigma.6,8.4,", "default,sigma.24,12,"];
    const fundingSigma = ["funding,sigma.6,468.2,", "funding,sigma.24,326.8,"];
    const c = parseSheet(sheet(...aaveSigma));
    assert.equal(strategyFrom("aave", c.overrides).sigma[0].bp, 8.4);
    assert.throws(() => strategyFrom("funding", c.overrides), /default sets sigma/);
    assert.throws(() => strategyFrom("compound", c.overrides), /default sets sigma/);
    const forecast = parseSheet(sheet("default,forecast.spot,1,", ...fundingSigma));
    assert.throws(() => strategyFrom("funding", forecast.overrides), /default sets forecast/);
    const own = parseSheet(sheet(...aaveSigma, ...fundingSigma));
    assert.equal(strategyFrom("funding", own.overrides).sigma[0].bp, 468.2);
  });

  it("ships a template that gives exactly the built-in strategy", () => {
    const dir = path.join(__dirname, "..", "sheet-template");
    const c = parseTabs(
      new Map(
        fs.readdirSync(dir).map(f => [path.basename(f, ".csv"), parseCsv(fs.readFileSync(path.join(dir, f), "utf8"))]),
      ),
    );
    for (const book of ["aave", "compound", "aave7d", "compound7d", "funding", "ethfunding"] as const)
      assert.deepEqual(strategyFrom(book, c.overrides), loadStrategy(book));
    assert.deepEqual([...c.halted], [], "the template has a FALSE halt row for every book");
    assert.equal(c.tabErrors.size, 0);
  });
});
