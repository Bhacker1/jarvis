import { describe, expect, test } from "bun:test";
import { makeTestCtx, resultText } from "../../_util/sys-test-ctx";
import { productivityConnectors } from "..";
import { blocksToMarkdown, markdownToBlocks, normalizeNotionId, pageTitle, propertyToText, richTextToMarkdown } from "../notion";
import { shapeIssue as shapeLinear, renderIssues as renderLinear } from "../linear";
import { shapeTask, renderTasks, priorityLabel } from "../todoist";
import { shapeCard } from "../trello";
import { adfToText, textToAdf, shapeIssue as shapeJira } from "../jira";

describe("productivity connector contract", () => {
  test("every connector reports needs_setup naming the missing keys when nothing is configured", async () => {
    const { connectorCtx } = makeTestCtx();
    for (const c of productivityConnectors) {
      const s = await c.status(connectorCtx);
      expect(`${c.id}:${s.state}`).toBe(`${c.id}:needs_setup`);
      expect(s.missing?.length).toBeGreaterThan(0);
      for (const k of s.missing!) expect(s.detail).toContain(k);
      expect(c.category).toBe("productivity");
      for (const t of c.tools(connectorCtx)) {
        expect(t.name.startsWith(`${c.id}_`)).toBe(true);
        expect(t.description.length).toBeGreaterThan(40);
        expect(["read", "write", "send"]).toContain(t.risk);
      }
    }
  });
  test("tools fail with an actionable missing-credential message instead of throwing", async () => {
    const { connectorCtx, toolCtx } = makeTestCtx();
    const notion = productivityConnectors.find((c) => c.id === "notion")!;
    const search = notion.tools(connectorCtx).find((t) => t.name === "notion_search")!;
    const r = await search.run(toolCtx, { query: "x" });
    expect(r.isError).toBe(true);
    expect(resultText(r)).toContain("notion.token");
    const jira = productivityConnectors.find((c) => c.id === "jira")!;
    const r2 = await jira.tools(connectorCtx).find((t) => t.name === "jira_search")!.run(toolCtx, {});
    expect(r2.isError).toBe(true);
    expect(resultText(r2)).toMatch(/jira\.baseUrl/);
  });
  test("status is ready once credentials are present (no network in status)", async () => {
    const { connectorCtx } = makeTestCtx({ secrets: { "jira.email": "a@b.c", "jira.apiToken": "t" }, settings: { "jira.baseUrl": "https://x.atlassian.net" } });
    const jira = productivityConnectors.find((c) => c.id === "jira")!;
    expect((await jira.status(connectorCtx)).state).toBe("ready");
  });
  test("risk levels match the spec", () => {
    const { connectorCtx } = makeTestCtx();
    const risk = (id: string, tool: string) => productivityConnectors.find((c) => c.id === id)!.tools(connectorCtx).find((t) => t.name === tool)!.risk;
    expect(risk("notion", "notion_create_page")).toBe("write");
    expect(risk("notion", "notion_append_blocks")).toBe("write");
    expect(risk("linear", "linear_create_issue")).toBe("write");
    expect(risk("linear", "linear_update_state")).toBe("write");
    expect(risk("todoist", "todoist_add_task")).toBe("write");
    expect(risk("todoist", "todoist_complete_task")).toBe("write");
    expect(risk("trello", "trello_create_card")).toBe("write");
    expect(risk("jira", "jira_create_issue")).toBe("write");
    expect(risk("jira", "jira_add_comment")).toBe("send");
    expect(risk("jira", "jira_search")).toBe("read");
  });
});

describe("notion pure helpers", () => {
  test("id normalisation accepts URLs, dashed and bare ids", () => {
    const dashed = "12345678-90ab-cdef-1234-567890abcdef";
    expect(normalizeNotionId(dashed)).toBe(dashed);
    expect(normalizeNotionId("1234567890abcdef1234567890abcdef")).toBe(dashed);
    expect(normalizeNotionId("https://www.notion.so/acme/My-Page-1234567890abcdef1234567890abcdef?v=1")).toBe(dashed);
    expect(() => normalizeNotionId("nope")).toThrow();
  });
  test("blocks → markdown covers headings, lists, to-dos, code, nested children", () => {
    const rt = (s: string, extra: Record<string, unknown> = {}) => [{ plain_text: s, annotations: {}, ...extra }];
    const md = blocksToMarkdown([
      { type: "heading_1", heading_1: { rich_text: rt("Title") } },
      { type: "paragraph", paragraph: { rich_text: [{ plain_text: "bold", annotations: { bold: true } }, { plain_text: " link", annotations: {}, href: "https://x.y" }] } },
      { type: "bulleted_list_item", bulleted_list_item: { rich_text: rt("one") }, _children: [{ type: "bulleted_list_item", bulleted_list_item: { rich_text: rt("nested") } }] },
      { type: "numbered_list_item", numbered_list_item: { rich_text: rt("a") } },
      { type: "numbered_list_item", numbered_list_item: { rich_text: rt("b") } },
      { type: "to_do", to_do: { rich_text: rt("done"), checked: true } },
      { type: "code", code: { rich_text: rt("x = 1"), language: "python" } },
      { type: "divider", divider: {} },
      { type: "child_page", id: "abc", child_page: { title: "Sub" } },
    ]);
    expect(md).toBe("# Title\n**bold**[ link](https://x.y)\n- one\n  - nested\n1. a\n2. b\n- [x] done\n```python\nx = 1\n```\n---\n📄 Sub (page abc)");
  });
  test("markdown → blocks round-trips the common constructs and splits >2000-char text", () => {
    const blocks = markdownToBlocks("# H1\n\nPara line 1\nline 2\n\n- bullet\n- [ ] todo\n1. num\n> quote\n```js\nlet a\n```\n---\n" + "x".repeat(4500));
    expect(blocks.map((b) => b.type)).toEqual(["heading_1", "paragraph", "bulleted_list_item", "to_do", "numbered_list_item", "quote", "code", "divider", "paragraph"]);
    const para = blocks[1] as { paragraph: { rich_text: { text: { content: string } }[] } };
    expect(para.paragraph.rich_text[0]!.text.content).toBe("Para line 1\nline 2");
    const long = blocks[8] as { paragraph: { rich_text: unknown[] } };
    expect(long.paragraph.rich_text.length).toBe(3);
    expect(blocksToMarkdown(markdownToBlocks("- a\n- b").map((b) => ({ ...b, bulleted_list_item: { rich_text: [{ plain_text: (b as { bulleted_list_item: { rich_text: { text: { content: string } }[] } }).bulleted_list_item.rich_text[0]!.text.content }] } })))).toBe("- a\n- b");
  });
  test("page title + property rendering", () => {
    expect(pageTitle({ properties: { Name: { type: "title", title: [{ plain_text: "Roadmap" }] }, Status: { type: "status", status: { name: "Done" } } } })).toBe("Roadmap");
    expect(pageTitle({ title: [{ plain_text: "DB" }] })).toBe("DB");
    expect(pageTitle({})).toBe("(untitled)");
    expect(propertyToText({ type: "status", status: { name: "Done" } })).toBe("Done");
    expect(propertyToText({ type: "date", date: { start: "2026-10-01", end: "2026-10-02" } })).toBe("2026-10-01 → 2026-10-02");
    expect(propertyToText({ type: "multi_select", multi_select: [{ name: "a" }, { name: "b" }] })).toBe("a, b");
    expect(propertyToText({ type: "checkbox", checkbox: true })).toBe("✓");
    expect(richTextToMarkdown([{ plain_text: "c", annotations: { code: true } }])).toBe("`c`");
  });
});

describe("linear / todoist / trello / jira shaping", () => {
  test("linear issue shaping and rendering", () => {
    const i = shapeLinear({ identifier: "ENG-1", title: "Fix", priority: 1, priorityLabel: "Urgent", state: { name: "Todo", type: "unstarted" }, assignee: { displayName: "beni" }, team: { key: "ENG" }, labels: { nodes: [{ name: "bug" }] }, url: "https://l/1", dueDate: "2026-10-03", updatedAt: "2026-10-01T00:00:00Z" });
    expect(i).toMatchObject({ identifier: "ENG-1", state: "Todo", priority: "Urgent", assignee: "beni", team: "ENG", labels: ["bug"], due: "2026-10-03", updatedAt: "2026-10-01" });
    expect(renderLinear([i])).toContain("ENG-1 Fix — Todo, Urgent, @beni, due 2026-10-03, #bug");
    expect(renderLinear([])).toBe("No issues.");
  });
  test("todoist task shaping, priority label, render", () => {
    const t = shapeTask({ id: "9", content: "Call", due: { date: "2026-10-02", string: "tomorrow" }, priority: 4, project_id: "p1", labels: ["phone"], url: "u" });
    expect(t.due).toBe("2026-10-02");
    expect(priorityLabel(4)).toBe("p1");
    expect(priorityLabel(1)).toBe("");
    expect(renderTasks([t], new Map([["p1", "Work"]]))).toBe("• Call (id 9) — due tomorrow, p1, #Work, @phone");
  });
  test("trello card shaping", () => {
    expect(shapeCard({ id: "c", name: "N", idList: "l", labels: [{ name: "", color: "red" }], shortUrl: "s", due: null })).toMatchObject({ id: "c", listId: "l", labels: ["red"], url: "s", due: null, closed: false });
  });
  test("ADF ↔ text", () => {
    const adf = { type: "doc", version: 1, content: [{ type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "H" }] }, { type: "paragraph", content: [{ type: "text", text: "bold", marks: [{ type: "strong" }] }, { type: "text", text: " plain" }] }, { type: "bulletList", content: [{ type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "a" }] }] }] }, { type: "codeBlock", attrs: { language: "ts" }, content: [{ type: "text", text: "x" }] }] };
    expect(adfToText(adf).trim()).toBe("## H\n**bold** plain\n- a\n```ts\nx\n```");
    const back = textToAdf("## H\nline\n\n- a\n- b\n1. one\n```ts\nx\n```");
    expect((back.content as { type: string }[]).map((c) => c.type)).toEqual(["heading", "paragraph", "bulletList", "orderedList", "codeBlock"]);
    expect(adfToText(back)).toContain("- a\n- b");
  });
  test("jira issue shaping", () => {
    const i = shapeJira({ key: "P-1", fields: { summary: "S", status: { name: "To Do" }, issuetype: { name: "Bug" }, priority: { name: "High" }, assignee: null, project: { key: "P" }, updated: "2026-10-01T10:00:00.000+0000", labels: ["x"] } }, "https://a.atlassian.net");
    expect(i).toMatchObject({ key: "P-1", status: "To Do", type: "Bug", priority: "High", assignee: null, project: "P", updated: "2026-10-01", url: "https://a.atlassian.net/browse/P-1" });
  });
});
