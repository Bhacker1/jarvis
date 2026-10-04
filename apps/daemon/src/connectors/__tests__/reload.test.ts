// reloadCustomConnectors swaps the registered custom connectors from a fresh
// import of a (fake) module path; builder connector tools + prompt.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import { client, makeFakeConnector, repo, toolCtx } from "./_fixtures";

const connectors = await import("../index");
const { createBuilderConnector, buildToolPrompt } = await import("../host/builder");
const connectorsRouter = (await import("../../server/routes/connectors")).default;

// Inside the workspace so the fake module can resolve zod/v4; removed in afterAll.
const DIR = path.resolve(import.meta.dir, `../../../.tmp-custom-reload-${process.pid}`);
const MOD = path.join(DIR, "index.ts");
const core = path.resolve(import.meta.dir, "../../../../../packages/core/src/index.ts");

function writeModule(ids: string[]) {
  fs.mkdirSync(DIR, { recursive: true });
  const body = ids
    .map(
      (id) => `{
  id: "${id}", name: "${id}", category: "web", description: "custom ${id}", requirements: [],
  status() { return { state: "ready" }; },
  tools() { return [{ name: "${id}_ping", description: "ping", inputSchema: z.object({}), risk: "read", async run() { return { content: [{ type: "text", text: "pong ${id}" }] }; } }]; },
}`,
    )
    .join(",\n");
  fs.writeFileSync(MOD, `import { z } from "zod/v4";\nimport type { Connector } from ${JSON.stringify(core)};\nexport const customConnectors: Connector[] = [${body}];\n`);
}

const app = new Hono();
app.route("/api/connectors", connectorsRouter);

beforeAll(async () => {
  await connectors.startConnectors({ packageConnectors: [makeFakeConnector()], siblingModules: false, mcp: false, statusRefreshMs: 0 });
  await connectors.awaitBootStatusPass();
});
afterAll(async () => {
  await connectors.stopConnectors();
  fs.rmSync(DIR, { recursive: true, force: true });
});

describe("reloadCustomConnectors", () => {
  test("registers connectors from the module, then swaps them on the next reload", async () => {
    writeModule(["cust_a", "cust_b"]);
    const r1 = await connectors.reloadCustomConnectors({ modulePath: MOD });
    expect(r1.registered.sort()).toEqual(["cust_a", "cust_b"]);
    expect(r1.removed).toEqual([]);
    expect(r1.tools).toBe(2);
    expect(connectors.hasTool("cust_a_ping")).toBe(true);
    expect(connectors.customConnectorIds().sort()).toEqual(["cust_a", "cust_b"]);

    writeModule(["cust_b", "cust_c"]);
    const r2 = await connectors.reloadCustomConnectors({ modulePath: MOD });
    expect(r2.registered.sort()).toEqual(["cust_b", "cust_c"]);
    expect(r2.removed.sort()).toEqual(["cust_a", "cust_b"]);
    expect(connectors.hasTool("cust_a_ping")).toBe(false);
    expect(connectors.hasTool("cust_c_ping")).toBe(true);
    const out = await connectors.getToolRegistry().get("cust_c_ping")!.run(toolCtx(), {});
    expect((out.content[0] as { text: string }).text).toBe("pong cust_c");
  });

  test("a module without customConnectors throws and keeps the current set", async () => {
    fs.writeFileSync(path.join(DIR, "bad.ts"), "export const nothing = 1;\n");
    await expect(connectors.reloadCustomConnectors({ modulePath: path.join(DIR, "bad.ts") })).rejects.toThrow(/customConnectors/);
    expect(connectors.hasTool("cust_c_ping")).toBe(true);
  });

  test("POST /api/connectors/reload reloads the real custom registry (currently empty)", async () => {
    const res = await app.request("/api/connectors/reload", { method: "POST" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { registered: string[]; removed: string[] };
    expect(body.registered).toEqual([]);
    expect(body.removed.sort()).toEqual(["cust_b", "cust_c"]);
    expect(connectors.hasTool("cust_c_ping")).toBe(false);
  });
});

describe("builder connector", () => {
  test("build_tool registers the repo project when missing, launches a job with a precise prompt; status + reload tools", async () => {
    const repoPath = path.join(process.env.JARVIS_DATA_DIR!, "fake-repo");
    fs.mkdirSync(path.join(repoPath, "packages/connectors/src/custom"), { recursive: true });
    fs.writeFileSync(path.join(repoPath, "packages/connectors/src/custom/index.ts"), "export const customConnectors = [];\n");
    const jobs: { projectId: string; title: string; prompt: string }[] = [];
    let reloads = 0;
    const builder = createBuilderConnector({
      repoPath,
      reload: async () => {
        reloads++;
        return { registered: ["x"], removed: [], tools: 1 };
      },
      createJob: (req) => {
        jobs.push(req);
        return { id: "job1", status: "queued", title: req.title } as never;
      },
      getJob: (id) => (id === "job1" ? ({ id, status: "succeeded", title: "t", review: null } as never) : null),
    });
    const tools = Object.fromEntries(builder.tools({} as never).map((t) => [t.name, t]));
    expect(tools.build_tool!.risk).toBe("send");
    expect(tools.reload_connectors!.risk).toBe("write");
    expect(tools.build_tool_status!.risk).toBe("read");
    expect(await builder.status({} as never)).toMatchObject({ state: "ready" });

    const input = { name: "stripe_balance", description: "Read the Stripe balance", spec: "One tool stripe_balance_get returning available/pending; needs STRIPE_SECRET_KEY as a requirement." };
    const out = await tools.build_tool!.run(toolCtx(), input);
    expect(out.isError).toBeFalsy();
    expect((out.content[0] as { text: string }).text).toContain("approve_job");
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.prompt).toContain("packages/connectors/src/custom/stripe_balance/index.ts");
    expect(jobs[0]!.prompt).toContain("stripeBalanceConnector");
    expect(jobs[0]!.prompt).toContain("zod/v4");
    expect(jobs[0]!.prompt).toBe(buildToolPrompt(input));
    const project = repo.getProject(jobs[0]!.projectId)!;
    expect(project.path).toBe(repoPath);
    expect(project.registered).toBe(true);
    // The DB is shared across test files in one bun process: do not leak the project into host-tools.test.ts.
    client.sqlite.query("DELETE FROM projects WHERE id = ?").run(project.id);

    const bad = await tools.build_tool!.run(toolCtx(), { ...input, name: "BadName" });
    expect(bad.isError).toBe(true);

    const st = await tools.build_tool_status!.run(toolCtx(), { jobId: "job1" });
    expect((st.content[0] as { value: { status: string } }).value.status).toBe("succeeded");
    const rl = await tools.reload_connectors!.run(toolCtx(), {});
    expect(reloads).toBe(1);
    expect((rl.content[0] as { value: { registered: string[] } }).value.registered).toEqual(["x"]);
  });
});
