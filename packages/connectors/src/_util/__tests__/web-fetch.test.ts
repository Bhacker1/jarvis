import { describe, expect, test } from "bun:test";
import { clipText, decodeEntities, errorFrom, extractTitle, fmtNum, htmlToText, isHttpUrl, normalizeUrl, WebFetchError } from "../web-fetch";

describe("htmlToText", () => {
  test("strips scripts, styles, comments and tags; keeps structure", () => {
    const html = `<!doctype html><html><head><title>T</title><style>body{color:red}</style><script>var x = "<p>nope</p>";</script></head>
<body><!-- comment --><nav><a href="/">Home</a></nav>
<h1>Hello &amp; welcome</h1><p>First   paragraph<br>with a break.</p>
<ul><li>one</li><li>two &gt; three</li></ul>
<table><tr><td>a</td><td>b</td></tr></table>
<p>&#169; 2026 &mdash; &nbsp;done</p></body></html>`;
    const text = htmlToText(html);
    expect(text).not.toContain("color:red");
    expect(text).not.toContain("nope");
    expect(text).not.toContain("comment");
    expect(text).toContain("# Hello & welcome");
    expect(text).toContain("First paragraph\nwith a break.");
    expect(text).toContain("- one\n- two > three");
    expect(text).toContain("| a | b");
    expect(text).toContain("© 2026 — done");
    expect(text).toMatch(/^Home/);
  });

  test("prefers <main> when substantial", () => {
    const filler = "Lorem ipsum dolor sit amet ".repeat(30);
    const html = `<html><body><header>Site header boilerplate</header><main><h2>Article</h2><p>${filler}</p></main><footer>Footer stuff</footer></body></html>`;
    const text = htmlToText(html);
    expect(text).toContain("## Article");
    expect(text).not.toContain("Site header boilerplate");
    expect(text).not.toContain("Footer stuff");
    // Small <main> is not trusted on its own
    const small = htmlToText("<body><header>Header</header><main><p>tiny</p></main></body>");
    expect(small).toContain("Header");
  });

  test("keeps link targets when asked", () => {
    const text = htmlToText('<p>See <a href="https://x.test/a">the docs</a> and <a href="#top">top</a>.</p>', { links: true, mainContent: false });
    expect(text).toContain("the docs (https://x.test/a)");
    expect(text).toContain("top.");
    expect(text).not.toContain("#top");
  });

  test("caps output with a marker", () => {
    const text = htmlToText(`<p>${"x".repeat(5000)}</p>`, { maxChars: 1000 });
    expect(text.length).toBeLessThanOrEqual(1000);
    expect(text.endsWith("…[text clipped]")).toBe(true);
  });

  test("collapses runs of blank lines", () => {
    const text = htmlToText("<div>a</div><div></div><div></div><div></div><div>b</div>");
    expect(text).toBe("a\n\nb");
  });

  test("empty / non-string input", () => {
    expect(htmlToText("")).toBe("");
    expect(htmlToText(undefined as unknown as string)).toBe("");
  });
});

describe("decodeEntities", () => {
  test("named, decimal and hex", () => {
    expect(decodeEntities("&lt;b&gt; &quot;q&quot; &#39;s&#39; &#x41;&#66; &euro;5 &unknown; &amp;amp;")).toBe("<b> \"q\" 's' AB €5 &unknown; &amp;");
  });
  test("passes through text without ampersands", () => {
    expect(decodeEntities("plain")).toBe("plain");
  });
});

describe("extractTitle", () => {
  test("title tag, trimmed and decoded", () => {
    expect(extractTitle("<html><head><title>\n  Foo &amp;   Bar </title></head></html>")).toBe("Foo & Bar");
  });
  test("og:title fallback", () => {
    expect(extractTitle('<meta property="og:title" content="OG Title">')).toBe("OG Title");
    expect(extractTitle('<meta content="OG2" property="og:title">')).toBe("OG2");
  });
  test("none", () => {
    expect(extractTitle("<p>x</p>")).toBe("");
  });
});

describe("url helpers", () => {
  test("normalizeUrl adds https", () => {
    expect(normalizeUrl("example.com/a?b=1")).toBe("https://example.com/a?b=1");
    expect(normalizeUrl("http://x.test")).toBe("http://x.test");
    expect(normalizeUrl("  ftp://x.test ")).toBe("ftp://x.test");
  });
  test("isHttpUrl", () => {
    expect(isHttpUrl("https://a.b")).toBe(true);
    expect(isHttpUrl("ftp://a.b")).toBe(false);
    expect(isHttpUrl("not a url")).toBe(false);
    expect(isHttpUrl("javascript:alert(1)")).toBe(false);
  });
});

describe("result helpers", () => {
  test("errorFrom wraps WebFetchError and generic errors", () => {
    const r1 = errorFrom(new WebFetchError("timeout", "Request to x timed out after 15 s"), "ctx");
    expect(r1.isError).toBe(true);
    expect(r1.content[0]).toEqual({ type: "text", text: "ctx: Request to x timed out after 15 s" });
    const r2 = errorFrom("boom");
    expect(r2.content[0]).toEqual({ type: "text", text: "boom" });
  });
  test("clipText and fmtNum", () => {
    expect(clipText("abc", 10)).toBe("abc");
    expect(clipText("x".repeat(100), 50).endsWith("…[text clipped]")).toBe(true);
    expect(fmtNum(1234567)).toBe("1.23M");
    expect(fmtNum(2.5e9)).toBe("2.50B");
    expect(fmtNum("12345")).toBe("12.3K");
    expect(fmtNum(0.1234)).toBe("0.123");
    expect(fmtNum(null)).toBe("n/a");
  });
});
