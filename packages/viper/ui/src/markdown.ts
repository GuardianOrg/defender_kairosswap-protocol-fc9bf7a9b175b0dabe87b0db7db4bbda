/**
 * Minimal, SAFE markdown -> HTML renderer.
 *
 * The report content is model-generated, so we escape ALL HTML first and only ever
 * emit a known set of tags (no raw HTML pass-through, hrefs restricted to
 * http(s)/anchor/relative). Handles the subset the ToB reports use: fenced code,
 * headings, lists, GitHub pipe tables, blockquotes, rules, and inline
 * bold/italic/code/links. Not a spec-complete renderer — safety over completeness.
 */

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// Private-use sentinels to shield inline code from the other inline transforms.
// (Explicit unicode escapes — never a raw control char — and PUA never appears in
// report markdown.)
const C0 = String.fromCharCode(0xe000);
const C1 = String.fromCharCode(0xe001);

// Inline formatting on an ALREADY-escaped string.
function inline(s: string): string {
  const codes: string[] = [];
  s = s.replace(/`([^`]+)`/g, (_, c) => `${C0}${codes.push(c) - 1}${C1}`);
  s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/(^|[^*])\*([^*]+)\*/g, "$1<em>$2</em>");
  // Underscore italic, but not inside snake_case identifiers.
  s = s.replace(/(^|[^_\w])_([^_]+)_(?![_\w])/g, "$1<em>$2</em>");
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, t, u) => {
    const safe = /^(https?:|\/|#)/.test(u) ? u : "#";
    return `<a href="${safe}" target="_blank" rel="noopener noreferrer">${t}</a>`;
  });
  s = s.replace(new RegExp(`${C0}(\\d+)${C1}`, "g"), (_, i) => `<code>${codes[Number(i)]}</code>`);
  return s;
}

function tableRow(line: string): string[] {
  return line.replace(/^\||\|$/g, "").split("|").map(c => c.trim());
}

export function renderMarkdown(md: string): string {
  // Drop HTML comments (e.g. the report's provenance header) — they're meant to be
  // invisible, and we never emit raw HTML anyway.
  const lines = md.replace(/\r\n/g, "\n").replace(/<!--[\s\S]*?-->/g, "").split("\n");
  const out: string[] = [];
  let para: string[] = [];
  const flush = () => {
    if (para.length) {
      out.push(`<p>${inline(esc(para.join(" ")))}</p>`);
      para = [];
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Fenced code block.
    const fence = line.match(/^```(\w*)/);
    if (fence) {
      flush();
      const buf: string[] = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i])) buf.push(lines[i++]);
      out.push(`<pre><code>${esc(buf.join("\n"))}</code></pre>`);
      continue;
    }

    // Horizontal rule.
    if (/^(---|\*\*\*|___)\s*$/.test(line)) {
      flush();
      out.push("<hr />");
      continue;
    }

    // Heading.
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) {
      flush();
      const level = h[1].length;
      out.push(`<h${level}>${inline(esc(h[2]))}</h${level}>`);
      continue;
    }

    // GitHub pipe table: header row, delimiter row, then body rows.
    if (/^\s*\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1])) {
      flush();
      const header = tableRow(line);
      i += 2; // skip delimiter
      const body: string[][] = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) body.push(tableRow(lines[i++]));
      i--;
      const th = header.map(c => `<th>${inline(esc(c))}</th>`).join("");
      const rows = body.map(r => `<tr>${r.map(c => `<td>${inline(esc(c))}</td>`).join("")}</tr>`).join("");
      out.push(`<div class="tbl"><table><thead><tr>${th}</tr></thead><tbody>${rows}</tbody></table></div>`);
      continue;
    }

    // Blockquote.
    if (/^>\s?/.test(line)) {
      flush();
      out.push(`<blockquote>${inline(esc(line.replace(/^>\s?/, "")))}</blockquote>`);
      continue;
    }

    // Lists (grouped runs).
    const ul = line.match(/^\s*[-*+]\s+(.*)$/);
    const ol = line.match(/^\s*\d+\.\s+(.*)$/);
    if (ul || ol) {
      flush();
      const tag = ol ? "ol" : "ul";
      const items: string[] = [];
      while (i < lines.length) {
        const m = lines[i].match(ol ? /^\s*\d+\.\s+(.*)$/ : /^\s*[-*+]\s+(.*)$/);
        if (!m) break;
        items.push(`<li>${inline(esc(m[1]))}</li>`);
        i++;
      }
      i--;
      out.push(`<${tag}>${items.join("")}</${tag}>`);
      continue;
    }

    // Blank line ends a paragraph.
    if (/^\s*$/.test(line)) {
      flush();
      continue;
    }

    para.push(line.trim());
  }
  flush();
  return out.join("\n");
}
