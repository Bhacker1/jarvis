import { describe, expect, test } from "bun:test";
import { formatResults, parseDdgHtml, parseDdgLite, unwrapDdgUrl } from "../search";

const HTML_FIXTURE = `
<div class="results">
<div class="result results_links results_links_deep web-result ">
  <div class="links_main links_deep result__body">
    <h2 class="result__title">
      <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fopen%2Dmeteo.com%2F&amp;rut=abc">Open-Meteo: Free <b>Weather</b> API</a>
    </h2>
    <a class="result__snippet" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fopen%2Dmeteo.com%2F">Open-Meteo is an open-source weather API &amp; offers free access…</a>
  </div>
</div>
<div class="result results_links results_links_deep result--ad">
  <a rel="nofollow" class="result__a" href="https://duckduckgo.com/y.js?ad_domain=ads.example&amp;u3=x">Sponsored thing</a>
  <a class="result__snippet">buy now</a>
</div>
<div class="result results_links">
  <a class="result__a" rel="nofollow" href="https://docs.example.org/api">Docs — Example API</a>
  <div class="result__snippet">Second snippet</div>
</div>
</div>`;

const LITE_FIXTURE = `
<table>
<tr><td valign="top">1.&nbsp;</td><td><a rel="nofollow" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fa.test%2Fone&amp;rut=1" class='result-link'>First <b>hit</b></a></td></tr>
<tr><td></td><td class='result-snippet'>Snippet one &amp; more</td></tr>
<tr><td valign="top">2.&nbsp;</td><td><a rel="nofollow" href="https://b.test/two" class='result-link'>Second hit</a></td></tr>
<tr><td></td><td class='result-snippet'>Snippet two</td></tr>
</table>`;

describe("unwrapDdgUrl", () => {
  test("decodes uddg redirects, keeps direct urls", () => {
    expect(unwrapDdgUrl("//duckduckgo.com/l/?uddg=https%3A%2F%2Fopen%2Dmeteo.com%2F&amp;rut=abc")).toBe("https://open-meteo.com/");
    expect(unwrapDdgUrl("https://docs.example.org/api")).toBe("https://docs.example.org/api");
  });
});

describe("parseDdgHtml", () => {
  test("extracts title/url/snippet, skips ads, respects limit", () => {
    const r = parseDdgHtml(HTML_FIXTURE);
    expect(r).toHaveLength(2);
    expect(r[0]).toEqual({ title: "Open-Meteo: Free Weather API", url: "https://open-meteo.com/", snippet: "Open-Meteo is an open-source weather API & offers free access…" });
    expect(r[1]).toEqual({ title: "Docs — Example API", url: "https://docs.example.org/api", snippet: "Second snippet" });
    expect(parseDdgHtml(HTML_FIXTURE, 1)).toHaveLength(1);
    expect(parseDdgHtml("")).toEqual([]);
  });
});

describe("parseDdgLite", () => {
  test("pairs links with snippets", () => {
    const r = parseDdgLite(LITE_FIXTURE);
    expect(r).toEqual([
      { title: "First hit", url: "https://a.test/one", snippet: "Snippet one & more" },
      { title: "Second hit", url: "https://b.test/two", snippet: "Snippet two" },
    ]);
  });
});

describe("formatResults", () => {
  test("numbered list / empty", () => {
    expect(formatResults("q", [])).toBe('No results for "q".');
    const out = formatResults("q", [{ title: "T", url: "https://u", snippet: "S" }]);
    expect(out).toBe('Top 1 results for "q":\n1. T\n   https://u\n   S');
  });
});
