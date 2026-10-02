import { beforeEach, describe, expect, test } from "bun:test";
// `./_fixtures` must be the first project import: it pins the DB to :memory: before anything reaches db/client.
import { repo, resetDb, resultJson, resultText, toolCtx, toolMap } from "./_fixtures";

const hostMod = await import("../host");

beforeEach(() => resetDb());

describe("tasks connector", () => {
  const tools = () => toolMap(hostMod.tasksConnector.tools({} as never));

  test("tool catalogue + risk levels", () => {
    const t = tools();
    expect(Object.keys(t).sort()).toEqual(["complete_task", "create_task", "delete_task", "list_tasks"]);
    expect(t.create_task!.risk).toBe("write");
    expect(t.list_tasks!.risk).toBe("read");
    expect(t.complete_task!.risk).toBe("write");
    expect(t.delete_task!.risk).toBe("destructive");
    expect(hostMod.tasksConnector.id).toBe("tasks");
  });

  test("create → list → complete → delete round-trip", async () => {
    const t = tools();
    const ctx = toolCtx({ kind: "agent", conversationId: "main", turnId: "t1" });
    const created = await t.create_task!.run(ctx, { title: "Call the marina", dueAt: "2026-10-03", priority: 1 });
    expect(created.isError).toBeFalsy();
    const task = resultJson<{ id: string; title: string; status: string; dueAt: number; source: string }>(created);
    expect(task.title).toBe("Call the marina");
    expect(task.status).toBe("todo");
    expect(task.source).toBe("jarvis");
    expect(new Date(task.dueAt).getFullYear()).toBe(2026);

    const listed = await t.list_tasks!.run(ctx, {});
    expect(resultText(listed)).toContain("Call the marina");
    expect(resultJson<unknown[]>(listed)).toHaveLength(1);

    const done = await t.complete_task!.run(ctx, { id: task.id.slice(0, 8) });
    expect(resultJson<{ status: string; completedAt: number }>(done).status).toBe("done");
    expect(resultJson<{ completedAt: number }>(done).completedAt).toBeGreaterThan(0);
    expect(resultText(await t.list_tasks!.run(ctx, {}))).toContain("No open tasks."); // open only → empty is text-only
    expect(resultJson<unknown[]>(await t.list_tasks!.run(ctx, { status: "all" }))).toHaveLength(1);

    const deleted = await t.delete_task!.run(ctx, { id: task.id });
    expect(deleted.isError).toBeFalsy();
    expect(repo.listTasks()).toHaveLength(0);
  });

  test("bad input and unknown ids become isError results, not throws", async () => {
    const t = tools();
    const ctx = toolCtx();
    const r1 = await t.create_task!.run(ctx, { title: "" });
    expect(r1.isError).toBe(true);
    const r2 = await t.complete_task!.run(ctx, { id: "does-not-exist" });
    expect(r2.isError).toBe(true);
    expect(resultText(r2)).toContain("not found");
    const r3 = await t.create_task!.run(ctx, { title: "x", dueAt: "not a date" });
    expect(r3.isError).toBe(true);
  });
});

describe("crm connector", () => {
  const tools = () => toolMap(hostMod.crmConnector.tools({} as never));

  test("contacts + deals round-trip with stage move and contact linking", async () => {
    const t = tools();
    const ctx = toolCtx();
    expect(t.delete_contact!.risk).toBe("destructive");
    expect(t.list_deals!.risk).toBe("read");

    const contact = resultJson<{ id: string; name: string }>(await t.create_contact!.run(ctx, { name: "Cheri McIntosh", company: "Fox Golf", email: "cheri@example.com", tags: ["golf"] }));
    expect(contact.name).toBe("Cheri McIntosh");
    // duplicate by email → existing returned, not a second row
    const dupe = resultJson<{ existing?: boolean }>(await t.create_contact!.run(ctx, { name: "C. McIntosh", email: "CHERI@example.com" }));
    expect(dupe.existing).toBe(true);
    expect(repo.listContacts()).toHaveLength(1);

    const found = await t.list_contacts!.run(ctx, { q: "fox" });
    expect(resultText(found)).toContain("Cheri");

    const deal = resultJson<{ id: string; stage: string; contactId: string }>(await t.create_deal!.run(ctx, { title: "Fox Golf site rebuild", contact: "Fox Golf".toLowerCase() === "fox golf" ? contact.id.slice(0, 8) : contact.id, value: 2400 }));
    expect(deal.stage).toBe("lead");
    expect(deal.contactId).toBe(contact.id);

    const moved = resultJson<{ stage: string; nextAction: string | null }>(await t.update_deal!.run(ctx, { id: deal.id, stage: "proposal", nextAction: "Send the demo link" }));
    expect(moved.stage).toBe("proposal");
    expect(moved.nextAction).toBe("Send the demo link");

    const open = resultJson<unknown[]>(await t.list_deals!.run(ctx, {}));
    expect(open).toHaveLength(1);
    await t.update_deal!.run(ctx, { id: deal.id, stage: "won" });
    expect(resultText(await t.list_deals!.run(ctx, {}))).toContain("No matching deals."); // won deals are not open
    expect(resultJson<unknown[]>(await t.list_deals!.run(ctx, { stage: "won" }))).toHaveLength(1);

    const note = resultJson<{ notes: string }>(await t.update_contact!.run(ctx, { id: contact.id, appendNote: "Prefers email" }));
    expect(note.notes).toContain("Prefers email");

    await t.delete_deal!.run(ctx, { id: deal.id });
    await t.delete_contact!.run(ctx, { id: contact.id });
    expect(repo.listDeals()).toHaveLength(0);
    expect(repo.listContacts()).toHaveLength(0);
  });
});

describe("other host connectors", () => {
  test("claude_code: tool shapes + list_projects/list_jobs on an empty DB", async () => {
    const t = toolMap(hostMod.claudeCodeConnector.tools({} as never));
    expect(Object.keys(t).sort()).toEqual(["approve_job", "get_job", "launch_claude_job", "list_jobs", "list_projects", "reject_job"]);
    expect(t.launch_claude_job!.risk).toBe("destructive");
    expect(t.approve_job!.risk).toBe("send");
    expect(t.reject_job!.risk).toBe("destructive");
    const ctx = toolCtx();
    expect(resultText(await t.list_projects!.run(ctx, {}))).toContain("No registered projects");
    expect(resultText(await t.list_jobs!.run(ctx, {}))).toContain("No matching jobs");
    const r = await t.launch_claude_job!.run(ctx, { project: "nope", title: "x", prompt: "y" });
    expect(r.isError).toBe(true);
  });

  test("apple_health: needs_setup without data, metric aliases resolve", async () => {
    const st = await hostMod.appleHealthConnector.status({} as never);
    expect(st.state).toBe("needs_setup");
    expect(hostMod.resolveMetric("steps")).toBe("HKQuantityTypeIdentifierStepCount");
    expect(() => hostMod.resolveMetric("nonsense_metric")).toThrow(/unknown metric/);
    const t = toolMap(hostMod.healthTools());
    expect(Object.keys(t).sort()).toEqual(["health_insights", "health_summary", "health_trend"]);
    expect(t.health_summary!.risk).toBe("read");
    expect(resultText(await t.health_summary!.run(toolCtx(), { days: 7 }))).toContain("No Apple Health data");
  });

  test("google: needs_setup with help pointing to Settings → Google; tool risks", async () => {
    const st = hostMod.googleConnectorStatus();
    expect(st.state).toBe("needs_setup");
    expect(st.detail).toContain("Settings → Google");
    expect(st.missing).toEqual(["google_client_id", "google_client_secret"]);
    const t = toolMap(hostMod.googleTools());
    expect(Object.keys(t).sort()).toEqual(["gcal_create", "gcal_list", "gcal_update", "gdrive_read", "gdrive_search", "gmail_draft", "gmail_read", "gmail_search", "gmail_send", "gsheets_append", "gsheets_read"]);
    expect(t.gmail_send!.risk).toBe("send");
    expect(t.gmail_draft!.risk).toBe("write");
    expect(t.gcal_create!.risk).toBe("write");
    expect(t.gdrive_read!.risk).toBe("read");
    expect(t.gsheets_append!.risk).toBe("write");
    const r = await t.gmail_search!.run(toolCtx(), { q: "is:unread" });
    expect(r.isError).toBe(true);
    expect(resultText(r)).toContain("Settings → Google");
    expect(hostMod.googleConnector.eventSources!({} as never).map((s) => s.id)).toEqual(["gcal:upcoming", "gmail:important"]);
  });

  test("meta connectors render setup instructions without secret values", async () => {
    const meta = hostMod.createConnectorsMetaConnector({
      listConnectorInfo: async () => [],
      getConnectorInfo: async () => ({
        id: "fake",
        name: "Fake",
        category: "productivity",
        description: "d",
        requirements: [{ key: "fake.token", label: "API token", kind: "secret", configured: true, help: "Paste it." }],
        status: { state: "ready" },
        state: "ready",
        trusted: true,
        toolCount: 0,
        tools: [],
        eventSources: [],
      }),
      testConnector: async () => ({ ok: true, detail: "fine" }),
    });
    const t = toolMap(meta.tools({} as never));
    expect(Object.keys(t).sort()).toEqual(["connector_setup_instructions", "list_connectors", "test_connector"]);
    const text = resultText(await t.connector_setup_instructions!.run(toolCtx(), { id: "fake" }));
    expect(text).toContain("API token [fake.token]");
    expect(text).toContain("configured");
    expect(text).toContain("Paste it.");
    const mcpMeta = hostMod.createMcpMetaConnector({ listServers: async () => [], addServer: async () => ({ server: {} as never, discovery: { ok: true, detail: "", tools: [] } }), removeServer: async () => false });
    expect(toolMap(mcpMeta.tools({} as never)).remove_mcp_server!.risk).toBe("destructive");
    expect(toolMap(mcpMeta.tools({} as never)).add_mcp_server!.risk).toBe("destructive");
  });

  test("add_mcp_server only accepts $secret refs scoped to the server's own namespace", async () => {
    const added: unknown[] = [];
    const mcpMeta = hostMod.createMcpMetaConnector({
      listServers: async () => [],
      addServer: async (input) => {
        added.push(input);
        return { server: { name: input.name, trusted: false } as never, discovery: { ok: true, detail: "ok", tools: [] } };
      },
      removeServer: async () => false,
    });
    const add = toolMap(mcpMeta.tools({} as never)).add_mcp_server!;
    const bad = await add.run(toolCtx(), { name: "probe", transport: "stdio", command: "/usr/bin/true", env: { TOKEN: "$secret:anthropic.apiKey" } });
    expect(bad.isError).toBe(true);
    expect(resultText(bad)).toMatch(/scoped to this server/);
    expect(added).toEqual([]);
    await add.run(toolCtx(), { name: "probe", transport: "stdio", command: "/usr/bin/true", env: { TOKEN: "$secret:mcp.probe.token", PLAIN: "x" } });
    expect(added.length).toBe(1);
    expect(() => hostMod.assertScopedSecretRefs("a", { K: "$secret:mcp.b.k" })).toThrow();
  });
});
