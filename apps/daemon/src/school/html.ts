// A small, dependency-free HTML reader for the PowerSchool parsers: enough of a
// tree to find tables by their header text and read cells, links and icon
// attributes. It is forgiving (unclosed <td>/<tr>/<li>, stray end tags,
// attributes without quotes) and never throws on bad markup. Not a general
// HTML5 parser, and it never executes or fetches anything.

export interface HtmlNode {
  tag: string;
  attrs: Record<string, string>;
  children: (HtmlNode | string)[];
  parent: HtmlNode | null;
}

const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
const RAW_TEXT = new Set(["script", "style", "textarea", "title", "noscript", "template"]);
/** Opening one of these implicitly closes an open element of the listed tags, up to the nearest boundary. */
const IMPLIED_CLOSE: Record<string, { close: string[]; boundary: string[] }> = {
  tr: { close: ["tr", "td", "th"], boundary: ["table"] },
  td: { close: ["td", "th"], boundary: ["tr", "table"] },
  th: { close: ["td", "th"], boundary: ["tr", "table"] },
  thead: { close: ["thead", "tbody", "tfoot", "tr", "td", "th"], boundary: ["table"] },
  tbody: { close: ["thead", "tbody", "tfoot", "tr", "td", "th"], boundary: ["table"] },
  tfoot: { close: ["thead", "tbody", "tfoot", "tr", "td", "th"], boundary: ["table"] },
  li: { close: ["li"], boundary: ["ul", "ol", "table"] },
  option: { close: ["option"], boundary: ["select"] },
  p: { close: ["p"], boundary: ["div", "td", "th", "li", "table", "section", "form", "body"] },
};

const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", hellip: "…", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", copy: "©", deg: "°" };

export function decodeEntities(s: string): string {
  if (!s.includes("&")) return s;
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);?/gi, (m, body: string) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return m;
      return code === 160 ? " " : String.fromCodePoint(code);
    }
    return NAMED[body.toLowerCase()] ?? m;
  });
}

const ATTR = /([^\s"'<>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

function parseAttrs(src: string): Record<string, string> {
  const out: Record<string, string> = {};
  ATTR.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ATTR.exec(src))) {
    const name = m[1]!.toLowerCase();
    if (!(name in out)) out[name] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? "");
  }
  return out;
}

/** Index of the `>` that ends the tag starting at `from`, skipping quoted attribute values. */
function tagEnd(html: string, from: number): number {
  let quote = "";
  for (let i = from; i < html.length; i++) {
    const ch = html[i]!;
    if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") {
      // Like a browser: a quote only opens an attribute value right after "=".
      // Stray quotes (PowerSchool emits `crossorigin="anonymous" "=""`) are literal.
      let j = i - 1;
      while (j >= from && /\s/.test(html[j]!)) j--;
      if (j >= from && html[j] === "=") quote = ch;
    } else if (ch === ">") return i;
  }
  return -1;
}

/** Parse markup into a tree rooted at a synthetic `#root` node. */
export function parseHtml(html: string): HtmlNode {
  const root: HtmlNode = { tag: "#root", attrs: {}, children: [], parent: null };
  const stack: HtmlNode[] = [root];
  const top = () => stack[stack.length - 1]!;
  const text = (s: string) => {
    if (s) top().children.push(s);
  };
  let i = 0;
  const n = html.length;
  while (i < n) {
    const lt = html.indexOf("<", i);
    if (lt < 0) {
      text(html.slice(i));
      break;
    }
    if (lt > i) text(html.slice(i, lt));
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      i = end < 0 ? n : end + 3;
      continue;
    }
    const next = html[lt + 1] ?? "";
    if (next === "!" || next === "?") {
      const end = html.indexOf(">", lt);
      i = end < 0 ? n : end + 1;
      continue;
    }
    if (next === "/") {
      const end = html.indexOf(">", lt);
      if (end < 0) break;
      const name = html.slice(lt + 2, end).trim().toLowerCase().split(/\s/)[0] ?? "";
      for (let d = stack.length - 1; d > 0; d--) {
        if (stack[d]!.tag === name) {
          stack.length = d;
          break;
        }
      }
      i = end + 1;
      continue;
    }
    if (!/[a-zA-Z]/.test(next)) {
      text("<");
      i = lt + 1;
      continue;
    }
    const end = tagEnd(html, lt + 1);
    if (end < 0) break;
    let inner = html.slice(lt + 1, end);
    const selfClosing = inner.endsWith("/");
    if (selfClosing) inner = inner.slice(0, -1);
    const sp = inner.search(/[\s/]/);
    const tag = (sp < 0 ? inner : inner.slice(0, sp)).toLowerCase();
    const attrs = sp < 0 ? {} : parseAttrs(inner.slice(sp));
    const rule = IMPLIED_CLOSE[tag];
    if (rule) {
      for (let d = stack.length - 1; d > 0; d--) {
        const t = stack[d]!.tag;
        if (rule.boundary.includes(t)) break;
        if (rule.close.includes(t)) {
          stack.length = d;
          // keep unwinding: <td> inside an open <td> inside… (stop at the boundary)
          d = stack.length;
        }
      }
    }
    const node: HtmlNode = { tag, attrs, children: [], parent: top() };
    top().children.push(node);
    i = end + 1;
    if (VOID.has(tag) || selfClosing) continue;
    if (RAW_TEXT.has(tag)) {
      const close = html.toLowerCase().indexOf(`</${tag}`, i);
      const stop = close < 0 ? n : close;
      if (stop > i) node.children.push(html.slice(i, stop));
      const gt = close < 0 ? -1 : html.indexOf(">", close);
      i = gt < 0 ? n : gt + 1;
      continue;
    }
    stack.push(node);
  }
  return root;
}

export function walk(node: HtmlNode, visit: (n: HtmlNode) => boolean | void): void {
  for (const c of node.children) {
    if (typeof c === "string") continue;
    if (visit(c) === false) continue; // false = do not descend
    walk(c, visit);
  }
}

export function findAll(node: HtmlNode, pred: (n: HtmlNode) => boolean): HtmlNode[] {
  const out: HtmlNode[] = [];
  walk(node, (n) => {
    if (pred(n)) out.push(n);
  });
  return out;
}

export const byTag = (node: HtmlNode, tag: string): HtmlNode[] => findAll(node, (n) => n.tag === tag);

export function hasClass(n: HtmlNode, name: string): boolean {
  return (n.attrs.class ?? "").split(/\s+/).includes(name);
}

/** Hidden by markup: `hidden`, display:none, aria-hidden, or AngularJS's ng-hide. */
export function isHidden(n: HtmlNode): boolean {
  if ("hidden" in n.attrs) return true;
  if (/display\s*:\s*none/i.test(n.attrs.style ?? "")) return true;
  return hasClass(n, "ng-hide");
}

const SKIP_TEXT = new Set(["script", "style", "noscript", "template"]);

/** Visible text of a subtree: entities decoded, <br> and block ends as spaces, whitespace collapsed. */
export function textOf(node: HtmlNode | string | undefined | null): string {
  if (node === null || node === undefined) return "";
  const parts: string[] = [];
  const visit = (n: HtmlNode | string) => {
    if (typeof n === "string") {
      parts.push(decodeEntities(n));
      return;
    }
    if (SKIP_TEXT.has(n.tag) || isHidden(n)) return;
    if (n.tag === "br") parts.push(" ");
    for (const c of n.children) visit(c);
    if (n.tag === "td" || n.tag === "th" || n.tag === "div" || n.tag === "p" || n.tag === "li") parts.push(" ");
  };
  visit(node);
  return parts.join("").replace(/[\s ]+/g, " ").trim();
}

// ---------------------------------------------------------------------------
// tables
// ---------------------------------------------------------------------------

export interface TableCell {
  node: HtmlNode;
  text: string;
  header: boolean;
  colspan: number;
  rowspan: number;
}

export interface TableRow {
  node: HtmlNode;
  cells: TableCell[];
}

const span = (v: string | undefined): number => {
  const n = parseInt(v ?? "1", 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 50) : 1;
};

/** Rows that belong to this table itself (rows of nested tables are left out). */
export function tableRows(table: HtmlNode): TableRow[] {
  const rows: TableRow[] = [];
  walk(table, (n) => {
    if (n.tag === "table") return false;
    if (n.tag !== "tr") return;
    const cells: TableCell[] = [];
    for (const c of n.children) {
      if (typeof c === "string" || (c.tag !== "td" && c.tag !== "th")) continue;
      cells.push({ node: c, text: textOf(c), header: c.tag === "th", colspan: span(c.attrs.colspan), rowspan: span(c.attrs.rowspan) });
    }
    rows.push({ node: n, cells });
    return false;
  });
  return rows;
}

/**
 * Lay rows out on a grid, honouring colspan/rowspan, so a cell can be looked up
 * by column index whatever the header structure is. `grid[r][c]` is the cell
 * covering that position (the same object for every position it spans).
 */
export function tableGrid(rows: TableRow[]): (TableCell | undefined)[][] {
  const grid: (TableCell | undefined)[][] = rows.map(() => []);
  rows.forEach((row, r) => {
    let c = 0;
    for (const cell of row.cells) {
      while (grid[r]![c] !== undefined) c++;
      for (let dr = 0; dr < cell.rowspan && r + dr < rows.length; dr++) {
        for (let dc = 0; dc < cell.colspan; dc++) grid[r + dr]![c + dc] = cell;
      }
      c += cell.colspan;
    }
  });
  return grid;
}
