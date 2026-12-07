import { xlsxTabs } from "./xlsx";
import { BOOK_STRATEGY, type ForecastInput, type Strategy, TWAR_WINDOWS } from "./strategy";

/**
 * The market maker's live controls from a Google Sheet (orderbook-make --sheet), re-read every pass: its
 * strategy overrides and a halt switch. Share the sheet as "Anyone with the link can view" and pass its
 * URL. The bot reads the whole workbook as .xlsx (xlsx.ts), which serves the sheet as it is now (unlike "Publish to
 * web", which Google refreshes about every 5 minutes), so an edit applies on the next pass.
 *
 * One tab per entry, named `default` or a book (aave, compound, aave7d, compound7d, funding, ethfunding); other tabs
 * are ignored. Each has a `setting, value` header; further columns (notes) are ignored, as are blank rows (template:
 * sheet-template/):
 *
 *   tab default:  setting           value
 *                 halt              FALSE      every book: TRUE cancels the bot's quotes and stops it
 *                 staleMinutes      10         halt when the sheet cannot be read for this long
 *                 maxDailyLoss      10         any Strategy number (strategy.ts)
 *                 ladder.0          1          ladder weight, by edge in σ
 *   tab compound: halt              TRUE       this book
 *                 sigma.6           65         σ in bp per year, by hours left
 *   tab aave:     forecast.twar1h   0.5        forecast weights, by input
 *
 * Any other URL (a local file server, tests) is read as one CSV tab of all entries, `book, setting, value`.
 *
 * Every book needs its own halt row, and trades only while it is FALSE (and default's, if there is one, is FALSE too):
 * a book with no halt row, or a blank one, is halted, so a book added to the bot doesn't quote until the sheet turns
 * it on. TRUE in any of an entry's halt rows halts it.
 *
 * A book's settings win over default's, as in a --strategy file. Rows of a forecast, sigma or ladder replace that
 * whole list for the entry; a book with its own forecast or sigma in strategy.ts (compound's and the 7-day books'
 * sigma, the funding books' both) needs its own rows wherever default sets them, or its settings don't validate. A
 * book whose tab doesn't parse, or whose settings don't validate, is halted on its own (maker.ts halted()); the other
 * books carry on. A default tab that doesn't parse halts every book at once. A halted bot keeps reading the sheet and
 * resumes when halt is cleared. A sheet that can't be read is treated as unread: the last good read applies until
 * staleMinutes, then the bot halts.
 */

export type SheetControls = {
  /** Strategy overrides by entry (default or a book), as a --strategy file holds them. */
  overrides: Record<string, Partial<Strategy>>;
  /** Entries halted: default halts every book. Includes every book in `unlisted`. */
  halted: Set<string>;
  /** Books with no halt row of their own: halted, since a book trades only once its row says FALSE. */
  unlisted: Set<string>;
  /** Books whose tab doesn't parse, with why (parseTabs): halted. Empty for a one-tab sheet. */
  tabErrors: Map<string, string>;
  staleMinutes: number;
};

export const DEFAULT_STALE_MINUTES = 10;
const FETCH_TIMEOUT_MS = 10_000;

const NUMBER_SETTINGS = [
  "collateralBudget",
  "depositBuffer",
  "maxPosition",
  "lean",
  "maxDailyLoss",
  "requoteTicks",
  "requoteMinutes",
  "quoteLifetimeMinutes",
] as const satisfies readonly (keyof Strategy)[];

/**
 * The CSV URL to read: a Google Sheets link (…/spreadsheets/d/<id>/edit#gid=<tab>) becomes its CSV export
 * of that tab; any other URL is read as it is.
 */
export function sheetCsvUrl(url: string): string {
  const sheet = url.match(/^https:\/\/docs\.google\.com\/spreadsheets\/d\/([\w-]+)/);
  if (!sheet || sheet[1] === "e") return url; // "/d/e/…" is a published copy: read as given
  const gid = url.match(/[#&?]gid=(\d+)/)?.[1] ?? "0";
  return `https://docs.google.com/spreadsheets/d/${sheet[1]}/export?format=csv&gid=${gid}`;
}

/**
 * The whole workbook as .xlsx, for a Google Sheets link (…/spreadsheets/d/<id>/…), whose tabs parseTabs reads by
 * name; undefined for any other URL, read as one CSV tab.
 */
export function sheetXlsxUrl(url: string): string | undefined {
  const sheet = url.match(/^https:\/\/docs\.google\.com\/spreadsheets\/d\/([\w-]+)/);
  if (!sheet || sheet[1] === "e") return undefined; // "/d/e/…" is a published copy
  return `https://docs.google.com/spreadsheets/d/${sheet[1]}/export?format=xlsx`;
}

/**
 * Reads and parses the sheet, past any cache: a fresh query string and no-cache headers on every read. A Google
 * Sheets link reads its tabs (parseTabs); any other URL one CSV tab (parseSheet).
 */
export async function fetchSheet(url: string): Promise<SheetControls> {
  const xlsxUrl = sheetXlsxUrl(url);
  const target = xlsxUrl ?? sheetCsvUrl(url);
  const busted = `${target}${target.includes("?") ? "&" : "?"}_=${Date.now()}`;
  const response = await fetch(busted, {
    headers: { "cache-control": "no-cache", pragma: "no-cache" },
    redirect: "follow",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const body = Buffer.from(await response.arrayBuffer());
  // A sheet that is not shared by link redirects to Google's sign-in page.
  if (/^\s*<(!doctype|html)/i.test(body.subarray(0, 64).toString("utf8")))
    throw new Error("got a web page, not the sheet: share it by link");
  return xlsxUrl ? parseTabs(xlsxTabs(body)) : parseSheet(body.toString("utf8"));
}

/** The entries a sheet can set: default, then every book. */
const ENTRIES = () => ["default", ...Object.keys(BOOK_STRATEGY)];

/** One setting, wherever it came from: `at` says where, for errors. */
type Row = { entry: string; setting: string; raw: string; at: string };

/** One tab, `book,setting,value` (v1): every book's settings, the layout a non-Google URL is read in. */
export function parseSheet(csv: string): SheetControls {
  const rows = parseCsv(csv).filter(r => r.some(c => c.trim() !== ""));
  const header = (rows.shift() ?? []).slice(0, 3).map(c => c.trim().toLowerCase());
  if (header.join(",") !== "book,setting,value")
    throw new Error(`the first row must be book, setting, value; got ${header.join(", ")}`);
  return parseRows(
    rows.map((row, i) => {
      const [entry, setting, raw] = [0, 1, 2].map(c => (row[c] ?? "").trim());
      return { entry, setting, raw, at: `row ${i + 2} (${entry} ${setting})` };
    }),
  );
}

/**
 * A workbook with a tab per entry, named `default` or a book (aave, compound, aave7d, compound7d, funding,
 * ethfunding), each `setting,value[,notes]`; a `book,setting,value` tab is read too when its book column is the tab's
 * name or blank. Other tabs (an old single-tab sheet, scratch work) are ignored. A tab that doesn't parse, or shares
 * its name with another, halts what it sets (`tabErrors`): its book alone, or every book for the default tab.
 */
export function parseTabs(tabs: Map<string, string[][]>): SheetControls {
  const entries = ENTRIES();
  const named = new Map<string, string[][]>();
  const tabErrors = new Map<string, string>();
  for (const [name, grid] of tabs) {
    const key = name.trim().toLowerCase();
    if (!entries.includes(key)) continue;
    // Two tabs for one entry: which one the operator means is unknown, so that entry halts.
    if (named.has(key)) tabErrors.set(key, `two tabs are named ${key}`);
    named.set(key, grid);
  }
  if (named.size === 0) throw new Error(`no market tabs: name them ${entries.join(", ")}`);

  const rows: Row[] = [];
  for (const entry of entries) {
    const grid = named.get(entry);
    if (!grid || tabErrors.has(entry)) continue;
    try {
      const tab = tabRows(entry, grid);
      parseRows(tab); // this tab on its own: an error is its own
      rows.push(...tab);
    } catch (error) {
      tabErrors.set(entry, (error as Error).message);
    }
  }
  // The default tab's halt is every book's switch: without one (no default tab, or no halt row on it) nothing says
  // the bot may trade, so it doesn't.
  if (!tabErrors.has("default") && !rows.some(r => r.entry === "default" && r.setting === "halt"))
    tabErrors.set("default", named.has("default") ? "no halt row on the default tab" : "no default tab");
  const controls = parseRows(rows);
  // A tab that doesn't read halts what it sets, for that reason (not "no halt row"): its book, or every book for
  // default's. An edit to the default tab that doesn't parse (a typo made halting in a hurry) stops the bot at once.
  for (const entry of tabErrors.keys()) {
    controls.halted.add(entry);
    controls.unlisted.delete(entry);
  }
  return { ...controls, tabErrors };
}

/** One tab's settings as rows, from its header: `setting,value` or `book,setting,value`. */
function tabRows(entry: string, grid: string[][]): Row[] {
  const rows = grid.filter(r => r.some(c => (c ?? "").trim() !== ""));
  const header = (rows.shift() ?? []).map(c => (c ?? "").trim().toLowerCase());
  const withBook = header.slice(0, 3).join(",") === "book,setting,value";
  if (!withBook && header.slice(0, 2).join(",") !== "setting,value")
    throw new Error(`${entry} tab: the first row must be setting, value; got ${header.slice(0, 3).join(", ")}`);
  return rows.map((row, i) => {
    const cell = (c: number) => (row[c] ?? "").trim();
    const [setting, raw] = withBook ? [cell(1), cell(2)] : [cell(0), cell(1)];
    const at = `${entry} tab row ${i + 2} (${setting})`;
    if (withBook && cell(0) !== "" && cell(0).toLowerCase() !== entry)
      throw new Error(`${at}: names book ${cell(0)}, on the ${entry} tab`);
    return { entry, setting, raw, at };
  });
}

function parseRows(rows: Row[]): SheetControls {
  const entries = ENTRIES();
  const overrides: Record<string, Partial<Strategy>> = {};
  const lists: Record<string, { forecast?: Strategy["forecast"]; sigma?: number[][]; ladder?: number[][] }> = {};
  const halted = new Set<string>();
  const haltRows = new Set<string>();
  let staleMinutes = DEFAULT_STALE_MINUTES;

  rows.forEach(({ entry, setting, raw, at }) => {
    if (!entries.includes(entry)) throw new Error(`${at}: book must be one of ${entries.join(", ")}`);
    if (!setting) throw new Error(`${at}: no setting`);
    const number = () => {
      const n = Number(raw);
      if (raw === "" || !Number.isFinite(n)) throw new Error(`${at}: "${raw}" is not a number`);
      return n;
    };
    const keyNumber = (key: string) => {
      const n = Number(key);
      if (key === "" || !Number.isFinite(n)) throw new Error(`${at}: "${key}" is not a number`);
      return n;
    };
    const list = (lists[entry] ??= {});
    const [head, ...rest] = setting.split(".");
    const key = rest.join(".");

    if (setting === "halt") {
      haltRows.add(entry);
      if (parseBool(raw, at)) halted.add(entry);
    } else if (setting === "staleMinutes") {
      if (entry !== "default") throw new Error(`${at}: staleMinutes is for default only`);
      staleMinutes = number();
      if (!(staleMinutes > 0)) throw new Error(`${at}: staleMinutes must be positive`);
    } else if ((NUMBER_SETTINGS as readonly string[]).includes(setting)) {
      (overrides[entry] ??= {})[setting as (typeof NUMBER_SETTINGS)[number]] = number();
    } else if (head === "forecast") {
      if (key !== "spot" && !(key in TWAR_WINDOWS))
        throw new Error(`${at}: forecast input must be spot or ${Object.keys(TWAR_WINDOWS).join(", ")}`);
      (list.forecast ??= {})[key as ForecastInput] = number();
    } else if (head === "sigma") {
      (list.sigma ??= []).push([keyNumber(key), number()]);
    } else if (head === "ladder") {
      (list.ladder ??= []).push([keyNumber(key), number()]);
    } else {
      throw new Error(`${at}: unknown setting`);
    }
  });

  for (const [entry, list] of Object.entries(lists)) {
    const o = (overrides[entry] ??= {});
    if (list.forecast) o.forecast = list.forecast;
    if (list.sigma) o.sigma = list.sigma.sort((a, b) => a[0] - b[0]).map(([hoursLeft, bp]) => ({ hoursLeft, bp }));
    if (list.ladder) o.ladder = list.ladder.sort((a, b) => a[0] - b[0]).map(([sigma, weight]) => ({ sigma, weight }));
  }
  for (const entry of Object.keys(overrides)) if (Object.keys(overrides[entry]).length === 0) delete overrides[entry];
  // Fail closed: a book trades only once the sheet says so. One added to the bot before its row (a new book) stays put.
  const unlisted = new Set(Object.keys(BOOK_STRATEGY).filter(book => !haltRows.has(book)));
  for (const book of unlisted) halted.add(book);
  return { overrides, halted, unlisted, staleMinutes, tabErrors: new Map() };
}

function parseBool(raw: string, at: string): boolean {
  const v = raw.toLowerCase();
  if (["true", "1", "yes", "y"].includes(v)) return true;
  // A blank is not FALSE: a halt the sheet doesn't state never lets a book trade.
  if (["false", "0", "no", "n"].includes(v)) return false;
  throw new Error(`${at}: halt must be TRUE or FALSE, got "${raw}"`);
}

/** RFC 4180 rows: quoted fields may hold commas, newlines and doubled quotes. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += c;
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}
