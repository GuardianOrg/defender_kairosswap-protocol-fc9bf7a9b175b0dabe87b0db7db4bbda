import { inflateRawSync } from "zlib";

/**
 * Just enough of .xlsx to read a Google Sheets export: every tab's cells as text, by tab name. Google's CSV export
 * reads one tab per request and needs its gid, and its by-name endpoint (gviz) guesses each column's type and
 * blanks the cells that don't fit (a TRUE among numbers), so the bot reads the workbook instead. No dependency:
 * a zip's central directory, deflate (zlib) and a few XML shapes.
 */
export function xlsxTabs(file: Buffer): Map<string, string[][]> {
  const zip = unzip(file);
  const text = (name: string) => {
    const entry = zip.get(name);
    if (!entry) throw new Error(`not a spreadsheet: no ${name}`);
    return entry.toString("utf8");
  };
  const shared = zip.has("xl/sharedStrings.xml")
    ? [...text("xl/sharedStrings.xml").matchAll(/<si\b[^>]*?(?:\/>|>([\s\S]*?)<\/si>)/g)].map(m => runText(m[1] ?? ""))
    : [];
  const targets = new Map(
    [...text("xl/_rels/workbook.xml.rels").matchAll(/<Relationship\b[^>]*>/g)].map(m => {
      const a = attributes(m[0]);
      return [a.Id, a.Target] as const;
    }),
  );
  const tabs = new Map<string, string[][]>();
  for (const m of text("xl/workbook.xml").matchAll(/<sheet\b[^>]*>/g)) {
    const a = attributes(m[0]);
    const target = targets.get(a["r:id"]);
    if (!target) throw new Error(`tab ${a.name}: no worksheet`);
    const path = target.startsWith("/") ? target.slice(1) : `xl/${target}`;
    tabs.set(decode(a.name), cells(text(path), shared));
  }
  return tabs;
}

/** The rows of one worksheet, each cell as the text its CSV export would hold (booleans as TRUE / FALSE). */
function cells(xml: string, shared: string[]): string[][] {
  const rows: string[][] = [];
  for (const row of xml.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    const ref = attributes(`<row ${row[1]}>`).r;
    // Never guess a row's place: a halt row dropped or moved could read as no halt at all.
    if (!/^[1-9]\d*$/.test(ref ?? "")) throw new Error(`a row without a row number (${ref})`);
    const r = Number(ref) - 1;
    if (rows[r] !== undefined) throw new Error(`row ${ref} twice`);
    const out: string[] = [];
    for (const c of (row[2] ?? "").matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const a = attributes(`<c ${c[1]}>`);
      const col = columnIndex(a.r);
      const body = c[2] ?? "";
      const v = body.match(/<v>([\s\S]*?)<\/v>/)?.[1];
      let value = "";
      if (a.t === "s") value = v === undefined ? "" : (shared[Number(v)] ?? "");
      else if (a.t === "b") value = v === "1" ? "TRUE" : v === "0" ? "FALSE" : "";
      else if (a.t === "inlineStr") value = runText(body);
      else value = v === undefined ? "" : decode(v);
      while (out.length < col) out.push("");
      out[col] = value;
    }
    while (rows.length < r) rows.push(undefined as unknown as string[]);
    rows[r] = out;
  }
  return rows.map(row => row ?? []);
}

/** A cell reference's 0-based column: "C7" is 2. */
function columnIndex(ref: string | undefined): number {
  const letters = ref?.match(/^[A-Z]+/)?.[0];
  if (!letters) throw new Error(`a cell without a reference (${ref})`);
  return [...letters].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
}

/** The text of a shared or inline string: its <t> runs, joined. */
const runText = (xml: string) => [...xml.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map(m => decode(m[1])).join("");

function attributes(tag: string): Record<string, string> {
  return Object.fromEntries([...tag.matchAll(/([\w:]+)="([^"]*)"/g)].map(m => [m[1], m[2]]));
}

function decode(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e: string) => {
    const k = e.toLowerCase();
    if (k[0] === "#") return String.fromCodePoint(k[1] === "x" ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10));
    return { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }[k]!;
  });
}

/** A zip's files by name, from its central directory (no zip64: a spreadsheet export is small). */
export function unzip(file: Buffer): Map<string, Buffer> {
  let end = -1;
  for (let i = file.length - 22; i >= Math.max(0, file.length - 22 - 65_535); i--)
    if (file.readUInt32LE(i) === 0x06054b50) {
      end = i;
      break;
    }
  if (end < 0) throw new Error("not a zip file");
  const count = file.readUInt16LE(end + 10);
  let at = file.readUInt32LE(end + 16);
  const files = new Map<string, Buffer>();
  for (let n = 0; n < count; n++) {
    if (file.readUInt32LE(at) !== 0x02014b50) throw new Error("a broken zip directory");
    const method = file.readUInt16LE(at + 10);
    const size = file.readUInt32LE(at + 20);
    const nameLength = file.readUInt16LE(at + 28);
    const skip = nameLength + file.readUInt16LE(at + 30) + file.readUInt16LE(at + 32);
    const local = file.readUInt32LE(at + 42);
    const name = file.toString("utf8", at + 46, at + 46 + nameLength);
    at += 46 + skip;
    if (file.readUInt32LE(local) !== 0x04034b50) throw new Error(`${name}: a broken zip entry`);
    const start = local + 30 + file.readUInt16LE(local + 26) + file.readUInt16LE(local + 28);
    const data = file.subarray(start, start + size);
    if (method === 0) files.set(name, data);
    else if (method === 8) files.set(name, inflateRawSync(data));
    else throw new Error(`${name}: zip method ${method}`);
  }
  return files;
}
