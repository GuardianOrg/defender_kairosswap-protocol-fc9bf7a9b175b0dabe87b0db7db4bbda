import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deflateRawSync } from "zlib";
import { parseCsv, parseSheet, parseTabs, sheetXlsxUrl } from "../src/sheet";
import { unzip, xlsxTabs } from "../src/xlsx";

/** A zip of `files` as Google's export writes them: deflated entries, a central directory (CRCs unchecked). */
function zip(files: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = deflateRawSync(Buffer.from(text, "utf8"));
    const nameBuf = Buffer.from(name, "utf8");
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(Buffer.byteLength(text), 22);
    local.writeUInt16LE(nameBuf.length, 26);
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0);
    dir.writeUInt16LE(8, 10);
    dir.writeUInt32LE(data.length, 20);
    dir.writeUInt32LE(Buffer.byteLength(text), 24);
    dir.writeUInt16LE(nameBuf.length, 28);
    dir.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, data);
    central.push(dir, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const dirSize = central.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(dirSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...central, end]);
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * An .xlsx of `tabs` (name → CSV text), cells typed as Sheets types them: TRUE/FALSE booleans, numbers as numbers,
 * the rest shared strings.
 */
function xlsx(tabs: Record<string, string>): Buffer {
  const shared: string[] = [];
  const files: Record<string, string> = {};
  const names = Object.keys(tabs);
  names.forEach((name, i) => {
    const rows = parseCsv(tabs[name]).map((row, r) => {
      const cells = row.map((v, c) => {
        const ref = `${String.fromCharCode(65 + c)}${r + 1}`;
        if (v === "") return "";
        if (v === "TRUE" || v === "FALSE") return `<c r="${ref}" t="b"><v>${v === "TRUE" ? 1 : 0}</v></c>`;
        if (v.trim() !== "" && Number.isFinite(Number(v))) return `<c r="${ref}" s="1"><v>${v}</v></c>`;
        shared.push(v);
        return `<c r="${ref}" t="s"><v>${shared.length - 1}</v></c>`;
      });
      return `<row r="${r + 1}">${cells.join("")}</row>`;
    });
    files[`xl/worksheets/sheet${i + 1}.xml`] = `<worksheet><sheetData>${rows.join("")}</sheetData></worksheet>`;
  });
  files["xl/workbook.xml"] =
    `<workbook><sheets>${names.map((n, i) => `<sheet state="visible" name="${esc(n)}" sheetId="${i + 1}" r:id="rId${i + 3}"/>`).join("")}</sheets></workbook>`;
  files["xl/_rels/workbook.xml.rels"] =
    `<Relationships>${names.map((_, i) => `<Relationship Id="rId${i + 3}" Type="worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}</Relationships>`;
  files["xl/sharedStrings.xml"] =
    `<sst count="${shared.length}">${shared.map(s => `<si><t xml:space="preserve">${esc(s)}</t></si>`).join("")}</sst>`;
  return zip(files);
}

/** A one-tab ("default") workbook from raw <sheetData> XML and shared strings (null: an empty <si/>). */
function raw(sheetData: string, shared: (string | null)[]): Buffer {
  return zip({
    "xl/workbook.xml": '<workbook><sheets><sheet name="default" sheetId="1" r:id="rId1"/></sheets></workbook>',
    "xl/_rels/workbook.xml.rels":
      '<Relationships><Relationship Id="rId1" Target="/xl/worksheets/sheet1.xml"/></Relationships>',
    "xl/sharedStrings.xml": `<sst>${shared.map(t => (t === null ? "<si/>" : `<si><t>${esc(t)}</t></si>`)).join("")}</sst>`,
    "xl/worksheets/sheet1.xml": `<worksheet><sheetData>${sheetData}</sheetData></worksheet>`,
  });
}

const tab = (...rows: string[]) => ["setting,value,notes", ...rows].join("\n");

/** Tabs as parseTabs takes them, from name → CSV text. */
const tabsOf = (csv: Record<string, string>) => new Map(Object.entries(csv).map(([k, v]) => [k, parseCsv(v)]));

/** Every market tab with a FALSE halt row, plus overrides. */
const markets = (extra: Partial<Record<string, string[]>> = {}) => {
  const out: Record<string, string> = {};
  for (const name of ["default", "aave", "compound", "aave7d", "compound7d", "funding", "ethfunding"])
    out[name] = tab("halt,FALSE,", ...(extra[name] ?? []));
  return out;
};

describe("xlsxTabs", () => {
  it("reads every tab by name, with booleans, numbers, shared strings and gaps as the CSV export has them", () => {
    const book = xlsx({ first: "a,b,c\nTRUE,0.1,x & <y>\n,,z", "two words": "only" });
    const tabs = xlsxTabs(book);
    assert.deepEqual([...tabs.keys()], ["first", "two words"]);
    assert.deepEqual(tabs.get("first"), [
      ["a", "b", "c"],
      ["TRUE", "0.1", "x & <y>"],
      ["", "", "z"],
    ]);
    assert.deepEqual(tabs.get("two words"), [["only"]]);
  });

  it("never loses a TRUE to XML shapes Sheets may write", () => {
    // An empty shared string (<si/>) doesn't shift the ones after it.
    const shared = raw('<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>2</v></c></row>', [
      "halt",
      null,
      "TRUE",
    ]);
    assert.deepEqual(xlsxTabs(shared).get("default"), [["halt", "TRUE"]]);
    // A self-closing row doesn't swallow the next one.
    const rows = raw('<row r="1"/><row r="2"><c r="A2" t="s"><v>0</v></c><c r="B2" t="b"><v>1</v></c></row>', ["halt"]);
    assert.deepEqual(xlsxTabs(rows).get("default"), [[], ["halt", "TRUE"]]);
    // A row with no row number, or one twice, is refused, never placed by guess.
    const noRef = raw('<row spans="1:2"><c r="A2" t="s"><v>0</v></c><c r="B2" t="b"><v>1</v></c></row>', ["halt"]);
    assert.throws(() => xlsxTabs(noRef), /without a row number/);
    const twice = raw('<row r="2"><c r="A2" t="b"><v>0</v></c></row><row r="2"><c r="A2" t="b"><v>1</v></c></row>', []);
    assert.throws(() => xlsxTabs(twice), /row 2 twice/);
    // A formula's cached result, and text that says TRUE, read as TRUE.
    const formula = raw(
      '<row r="1"><c r="A1" t="b"><f>1=1</f><v>1</v></c><c r="B1" t="str"><f>"TRUE"</f><v>TRUE</v></c></row>',
      [],
    );
    assert.deepEqual(xlsxTabs(formula).get("default"), [["TRUE", "TRUE"]]);
  });

  it("refuses what isn't a spreadsheet", () => {
    assert.throws(() => unzip(Buffer.from("<!doctype html><html>sign in</html>")), /not a zip/);
    assert.throws(() => xlsxTabs(zip({ "a.txt": "hi" })), /not a spreadsheet/);
  });
});

describe("parseTabs", () => {
  it("reads a tab per entry exactly as the one-tab sheet with the same settings", () => {
    const v1 = parseSheet(
      [
        "book,setting,value",
        "default,halt,FALSE",
        "default,staleMinutes,7",
        "default,sigma.6,11.9",
        "default,sigma.24,16.3",
        "aave,halt,FALSE",
        "aave,collateralBudget,400",
        "compound,halt,TRUE",
        "compound,sigma.6,65",
        "compound,sigma.24,78.2",
        "aave7d,halt,TRUE",
        "compound7d,halt,TRUE",
        "funding,halt,FALSE",
        "funding,forecast.twar24h,1",
      ].join("\n"),
    );
    const tabs = parseTabs(
      xlsxTabs(
        xlsx({
          v1deprecated: "anything,at,all\nnot,read,here",
          default: tab("halt,FALSE,", "staleMinutes,7,", "sigma.6,11.9,", "sigma.24,16.3,"),
          // The v1 layout on a tab, its book column the tab's name.
          aave: "book,setting,value,notes\naave,halt,FALSE,\naave,collateralBudget,400,",
          compound: tab("halt,TRUE,", "sigma.6,65,", "sigma.24,78.2,"),
          aave7d: tab("halt,TRUE,"),
          compound7d: tab("halt,TRUE,"),
          funding: tab("halt,FALSE,", "forecast.twar24h,1,"),
        }),
      ),
    );
    assert.deepEqual(tabs, v1);
  });

  it("halts a book whose tab doesn't read, alone", () => {
    const c = parseTabs(tabsOf(markets({ aave7d: ["collateralBudget,lots,"], compound: ["halt,maybe,"] })));
    assert.match(c.tabErrors.get("aave7d")!, /aave7d tab row 3 \(collateralBudget\): "lots" is not a number/);
    assert.match(c.tabErrors.get("compound")!, /halt must be TRUE or FALSE/);
    assert.deepEqual([...c.halted].sort(), ["aave7d", "compound"]);
    assert.deepEqual([...c.unlisted], [], "a broken tab is halted for that, not for a missing row");
  });

  it("halts every book at once on a default tab that doesn't read, which every book takes", () => {
    // e.g. a halt typed in a hurry: the bot stops, it doesn't keep the last good read.
    for (const bad of ["requoteTicks,many,", "halt,STOP,", "Halt,TRUE,"]) {
      const c = parseTabs(tabsOf(markets({ default: [bad] })));
      assert.ok(c.tabErrors.has("default"), bad);
      assert.equal(c.halted.has("default"), true, `${bad}: default halted, so every book`);
    }
    assert.match(
      parseTabs(tabsOf(markets({ default: ["requoteTicks,many,"] }))).tabErrors.get("default")!,
      /default tab row 3/,
    );
  });

  it("halts a book with no tab, a blank halt, or a tab naming another book", () => {
    const { aave: _, ...noAave } = markets();
    assert.equal(parseTabs(tabsOf(noAave)).unlisted.has("aave"), true);
    const blank = parseTabs(tabsOf({ ...markets(), funding: tab("halt,,") }));
    assert.match(blank.tabErrors.get("funding")!, /halt must be TRUE or FALSE, got ""/);
    const wrong = parseTabs(tabsOf({ ...markets(), aave: "book,setting,value\ncompound,halt,FALSE" }));
    assert.match(wrong.tabErrors.get("aave")!, /names book compound, on the aave tab/);
  });

  it("halts every book without a default halt row, the global switch", () => {
    const noRow = parseTabs(tabsOf({ ...markets(), default: tab("staleMinutes,10,") }));
    assert.equal(noRow.tabErrors.get("default"), "no halt row on the default tab");
    assert.equal(noRow.halted.has("default"), true);
    const { default: _, ...rest } = markets();
    assert.equal(parseTabs(tabsOf(rest)).tabErrors.get("default"), "no default tab");
  });

  it("refuses a workbook with no market tabs, and halts an entry with two tabs", () => {
    assert.throws(() => parseTabs(new Map([["Sheet1", [["a"]]]])), /no market tabs/);
    const twice = tabsOf(markets());
    twice.set("Aave ", parseCsv(tab("halt,FALSE,")));
    const c = parseTabs(twice);
    assert.match(c.tabErrors.get("aave")!, /two tabs are named aave/);
    assert.equal(c.halted.has("aave"), true);
    assert.equal(c.halted.has("compound"), false, "the other books carry on");
    const defaults = tabsOf(markets());
    defaults.set("DEFAULT", parseCsv(tab("halt,FALSE,")));
    assert.equal(parseTabs(defaults).halted.has("default"), true, "two default tabs halt every book");
  });
});

describe("sheetXlsxUrl", () => {
  it("reads a Google Sheets link's workbook, and any other URL as one CSV", () => {
    assert.equal(
      sheetXlsxUrl("https://docs.google.com/spreadsheets/d/abc-1_2/edit#gid=5"),
      "https://docs.google.com/spreadsheets/d/abc-1_2/export?format=xlsx",
    );
    assert.equal(sheetXlsxUrl("https://docs.google.com/spreadsheets/d/e/2PACX/pub?output=csv"), undefined);
    assert.equal(sheetXlsxUrl("http://127.0.0.1:8765/sheet.csv"), undefined);
  });
});
