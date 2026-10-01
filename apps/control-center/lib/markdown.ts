// A tiny, safe Markdown → block/inline tree parser. No HTML passthrough, no
// dangerouslySetInnerHTML: the renderer (components/Markdown.tsx) walks this
// tree and emits React elements, so arbitrary model output can never inject
// markup. Supports what JARVIS actually writes for the web channel ("light"
// markdown): paragraphs, headings, bullet/numbered lists, fenced + inline code,
// blockquotes, bold/italic/strikethrough, links, horizontal rules.

export type Inline =
  | { type: "text"; text: string }
  | { type: "code"; text: string }
  | { type: "strong"; children: Inline[] }
  | { type: "em"; children: Inline[] }
  | { type: "del"; children: Inline[] }
  | { type: "link"; href: string; children: Inline[] }
  | { type: "br" };

export type Block =
  | { type: "paragraph"; children: Inline[] }
  | { type: "heading"; level: 1 | 2 | 3 | 4 | 5 | 6; children: Inline[] }
  | { type: "code"; lang: string | null; text: string }
  | { type: "list"; ordered: boolean; start: number; items: Inline[][] }
  | { type: "quote"; children: Block[] }
  | { type: "hr" };

const SAFE_PROTOCOLS = /^(https?:|mailto:|tel:|\/|#)/i;

/** Only allow http(s)/mailto/tel/relative/anchor links; everything else is text. */
export function safeHref(href: string): string | null {
  const h = href.trim();
  if (!h) return null;
  if (!SAFE_PROTOCOLS.test(h)) return null;
  return h;
}

// --------------------------------------------------------------------------
// Inline parsing
// --------------------------------------------------------------------------

export function parseInline(src: string): Inline[] {
  const out: Inline[] = [];
  let buf = "";
  const flush = () => {
    if (buf) {
      out.push({ type: "text", text: buf });
      buf = "";
    }
  };
  let i = 0;
  while (i < src.length) {
    const ch = src[i];

    // escaped character
    if (ch === "\\" && i + 1 < src.length && /[\\`*_~\[\]()#>\-!]/.test(src[i + 1])) {
      buf += src[i + 1];
      i += 2;
      continue;
    }

    // inline code: `...` (longest matching backtick run)
    if (ch === "`") {
      let run = 0;
      while (src[i + run] === "`") run++;
      const fence = "`".repeat(run);
      const end = src.indexOf(fence, i + run);
      if (end !== -1) {
        flush();
        out.push({ type: "code", text: src.slice(i + run, end).replace(/^ (.*) $/, "$1") });
        i = end + run;
        continue;
      }
      buf += fence;
      i += run;
      continue;
    }

    // links: [text](href)
    if (ch === "[") {
      const close = findClosingBracket(src, i);
      if (close !== -1 && src[close + 1] === "(") {
        const endParen = findClosingParen(src, close + 1);
        if (endParen !== -1) {
          const rawHref = src.slice(close + 2, endParen).split(/\s+/)[0] ?? "";
          const href = safeHref(rawHref);
          const inner = src.slice(i + 1, close);
          flush();
          if (href) out.push({ type: "link", href, children: parseInline(inner) });
          else out.push(...parseInline(inner));
          i = endParen + 1;
          continue;
        }
      }
    }

    // bare URLs
    if (ch === "h" && /^https?:\/\//.test(src.slice(i, i + 8))) {
      const m = /^https?:\/\/[^\s<>()\[\]]+/.exec(src.slice(i));
      if (m) {
        let url = m[0];
        // trailing punctuation is not part of the URL
        const trimmed = url.replace(/[.,;:!?'"]+$/, "");
        url = trimmed;
        flush();
        out.push({ type: "link", href: url, children: [{ type: "text", text: url }] });
        i += url.length;
        continue;
      }
    }

    // strong / em / del
    if (ch === "*" || ch === "_" || ch === "~") {
      const dbl = src.slice(i, i + 2);
      if (dbl === "**" || dbl === "__" || dbl === "~~") {
        const end = findDelimiter(src, dbl, i + 2);
        if (end !== -1 && end > i + 2) {
          flush();
          const inner = parseInline(src.slice(i + 2, end));
          out.push(dbl === "~~" ? { type: "del", children: inner } : { type: "strong", children: inner });
          i = end + 2;
          continue;
        }
      }
      if (ch === "*" || ch === "_") {
        // single emphasis; for "_" require word boundary so snake_case survives
        const prev = i > 0 ? src[i - 1] : " ";
        const next = src[i + 1] ?? " ";
        const boundaryOk = ch === "*" || !/\w/.test(prev);
        if (boundaryOk && next !== " " && next !== ch) {
          const end = findDelimiter(src, ch, i + 1, ch === "_");
          if (end !== -1 && end > i + 1 && src[end - 1] !== " ") {
            flush();
            out.push({ type: "em", children: parseInline(src.slice(i + 1, end)) });
            i = end + 1;
            continue;
          }
        }
      }
    }

    // hard line breaks inside a paragraph
    if (ch === "\n") {
      flush();
      out.push({ type: "br" });
      i++;
      continue;
    }

    buf += ch;
    i++;
  }
  flush();
  return mergeText(out);
}

function findClosingBracket(src: string, open: number): number {
  let depth = 0;
  for (let j = open; j < src.length; j++) {
    if (src[j] === "\\") {
      j++;
      continue;
    }
    if (src[j] === "[") depth++;
    else if (src[j] === "]") {
      depth--;
      if (depth === 0) return j;
    }
  }
  return -1;
}

function findClosingParen(src: string, open: number): number {
  let depth = 0;
  for (let j = open; j < src.length; j++) {
    if (src[j] === "\\") {
      j++;
      continue;
    }
    if (src[j] === "(") depth++;
    else if (src[j] === ")") {
      depth--;
      if (depth === 0) return j;
    } else if (src[j] === "\n") return -1;
  }
  return -1;
}

function findDelimiter(src: string, delim: string, from: number, wordBoundary = false): number {
  let j = from;
  while (j < src.length) {
    if (src[j] === "\\") {
      j += 2;
      continue;
    }
    if (src[j] === "`") {
      // skip inline code
      const end = src.indexOf("`", j + 1);
      if (end === -1) return -1;
      j = end + 1;
      continue;
    }
    if (src.startsWith(delim, j)) {
      if (!wordBoundary) return j;
      const after = src[j + delim.length] ?? " ";
      if (!/\w/.test(after)) return j;
    }
    j++;
  }
  return -1;
}

function mergeText(nodes: Inline[]): Inline[] {
  const out: Inline[] = [];
  for (const n of nodes) {
    const last = out[out.length - 1];
    if (n.type === "text" && last && last.type === "text") last.text += n.text;
    else out.push(n);
  }
  return out;
}

// --------------------------------------------------------------------------
// Block parsing
// --------------------------------------------------------------------------

const FENCE = /^\s{0,3}(```|~~~)\s*([\w+#.-]*)\s*$/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const BULLET = /^\s{0,3}([-*+•])\s+(.*)$/;
const ORDERED = /^\s{0,3}(\d{1,3})[.)]\s+(.*)$/;
const QUOTE = /^\s{0,3}>\s?(.*)$/;
const HR = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const CONTINUATION = /^\s{2,}(\S.*)$/;

export function parseMarkdown(src: string): Block[] {
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (!line.trim()) {
      i++;
      continue;
    }

    // fenced code
    const f = FENCE.exec(line);
    if (f) {
      const fence = f[1];
      const lang = f[2] || null;
      const body: string[] = [];
      i++;
      while (i < lines.length && !new RegExp(`^\\s{0,3}${fence}\\s*$`).test(lines[i])) {
        body.push(lines[i]);
        i++;
      }
      i++; // closing fence (or EOF)
      blocks.push({ type: "code", lang, text: body.join("\n") });
      continue;
    }

    if (HR.test(line)) {
      blocks.push({ type: "hr" });
      i++;
      continue;
    }

    const h = HEADING.exec(line);
    if (h) {
      blocks.push({ type: "heading", level: Math.min(6, h[1].length) as 1 | 2 | 3 | 4 | 5 | 6, children: parseInline(h[2]) });
      i++;
      continue;
    }

    const q = QUOTE.exec(line);
    if (q) {
      const inner: string[] = [];
      while (i < lines.length) {
        const m = QUOTE.exec(lines[i]);
        if (m) inner.push(m[1]);
        else if (lines[i].trim() && inner.length) inner.push(lines[i]); // lazy continuation
        else break;
        i++;
      }
      blocks.push({ type: "quote", children: parseMarkdown(inner.join("\n")) });
      continue;
    }

    const b = BULLET.exec(line);
    const o = ORDERED.exec(line);
    if (b || o) {
      const ordered = !!o;
      const start = o ? parseInt(o[1], 10) : 1;
      const items: Inline[][] = [];
      while (i < lines.length) {
        const mb = BULLET.exec(lines[i]);
        const mo = ORDERED.exec(lines[i]);
        const m = ordered ? mo : mb;
        if (!m) break;
        let text = m[2];
        i++;
        // continuation lines (indented) belong to the item
        while (i < lines.length && CONTINUATION.test(lines[i]) && !BULLET.test(lines[i]) && !ORDERED.test(lines[i])) {
          text += "\n" + lines[i].trim();
          i++;
        }
        items.push(parseInline(text));
      }
      blocks.push({ type: "list", ordered, start: Number.isFinite(start) ? start : 1, items });
      continue;
    }

    // paragraph: gather until blank line or a block starter
    const para: string[] = [line];
    i++;
    while (
      i < lines.length &&
      lines[i].trim() &&
      !FENCE.test(lines[i]) &&
      !HEADING.test(lines[i]) &&
      !BULLET.test(lines[i]) &&
      !ORDERED.test(lines[i]) &&
      !QUOTE.test(lines[i]) &&
      !HR.test(lines[i])
    ) {
      para.push(lines[i]);
      i++;
    }
    blocks.push({ type: "paragraph", children: parseInline(para.join("\n")) });
  }

  return blocks;
}

/** Plain text of an inline run (for titles, aria labels, tests). */
export function inlineToText(nodes: Inline[]): string {
  return nodes
    .map((n) => {
      switch (n.type) {
        case "text":
        case "code":
          return n.text;
        case "br":
          return "\n";
        default:
          return inlineToText(n.children);
      }
    })
    .join("");
}
