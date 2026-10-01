// linear connector — Linear GraphQL API (https://api.linear.app/graphql) with a
// personal API key (secret `linear.apiKey`; sent as a bare Authorization header).
import { z } from "zod/v4";
import type { Connector, ConnectorRequirement, ToolContext } from "@jarvis/core";
import { apiRequest, credentialStatus, defineTool, errorResult, requireSecret, textResult, timedTest } from "../_util/comms-common";

const API = "https://api.linear.app/graphql";
const KEY_HINT = "Linear → Settings → Security & access → Personal API keys → create one, then paste it into `linear.apiKey`.";

const requirements: ConnectorRequirement[] = [{ key: "linear.apiKey", label: "Linear personal API key", kind: "secret", help: KEY_HINT, placeholder: "lin_api_…" }];

type Rec = Record<string, unknown>;
type Ctx = Pick<ToolContext, "getSecret" | "getSetting" | "signal">;

const ISSUE_FIELDS = `identifier title priority priorityLabel dueDate url createdAt updatedAt
  state { name type } assignee { name displayName } team { key name } project { name }
  labels { nodes { name } }`;

export async function linearGraphql<T = Rec>(ctx: Ctx, query: string, variables: Rec = {}): Promise<T> {
  const key = requireSecret(ctx, "linear.apiKey", KEY_HINT);
  const r = await apiRequest<{ data?: T; errors?: { message: string; extensions?: Rec }[] }>(API, {
    method: "POST",
    headers: { authorization: key.startsWith("Bearer ") ? key : key, "content-type": "application/json" },
    body: { query, variables },
    service: "Linear",
    signal: ctx.signal,
  });
  const j = r.json;
  if (!j) throw new Error("Linear returned an empty response.");
  if (j.errors?.length) throw new Error(`Linear: ${j.errors.map((e) => e.message).join("; ")}`);
  if (!j.data) throw new Error("Linear returned no data.");
  return j.data;
}

export interface LinearIssueSummary {
  identifier: string;
  title: string;
  state: string;
  stateType: string;
  priority: string;
  assignee: string | null;
  team: string;
  project: string | null;
  due: string | null;
  labels: string[];
  url: string;
  updatedAt: string;
}

/** Shape a GraphQL issue node for the model (pure). */
export function shapeIssue(n0: unknown): LinearIssueSummary {
  const n = (n0 ?? {}) as Rec;
  const state = (n.state ?? {}) as Rec;
  const assignee = n.assignee as Rec | null | undefined;
  const team = (n.team ?? {}) as Rec;
  const labels = (((n.labels as Rec | undefined)?.nodes ?? []) as Rec[]).map((l) => String(l.name));
  return {
    identifier: String(n.identifier ?? ""),
    title: String(n.title ?? ""),
    state: String(state.name ?? ""),
    stateType: String(state.type ?? ""),
    priority: String(n.priorityLabel ?? priorityName(Number(n.priority ?? 0))),
    assignee: assignee ? String(assignee.displayName ?? assignee.name ?? "") : null,
    team: String(team.key ?? team.name ?? ""),
    project: ((n.project as Rec | null | undefined)?.name as string | undefined) ?? null,
    due: typeof n.dueDate === "string" ? n.dueDate : null,
    labels,
    url: String(n.url ?? ""),
    updatedAt: typeof n.updatedAt === "string" ? n.updatedAt.slice(0, 10) : "",
  };
}

export function priorityName(p: number): string {
  return ["No priority", "Urgent", "High", "Medium", "Low"][p] ?? "No priority";
}

export function renderIssues(list: LinearIssueSummary[]): string {
  if (!list.length) return "No issues.";
  return list
    .map((i) => {
      const bits = [i.state, i.priority !== "No priority" ? i.priority : null, i.assignee ? `@${i.assignee}` : null, i.due ? `due ${i.due}` : null, i.project ? `in ${i.project}` : null, i.labels.length ? `#${i.labels.join(" #")}` : null].filter(Boolean);
      return `${i.identifier} ${i.title} — ${bits.join(", ")}\n   ${i.url}`;
    })
    .join("\n");
}

async function resolveTeamId(ctx: Ctx, team: string): Promise<{ id: string; key: string }> {
  const data = await linearGraphql<{ teams: { nodes: { id: string; key: string; name: string }[] } }>(ctx, `query { teams(first: 100) { nodes { id key name } } }`);
  const nodes = data.teams.nodes;
  const want = team.trim().toLowerCase();
  const hit = nodes.find((t) => t.id === team) ?? nodes.find((t) => t.key.toLowerCase() === want) ?? nodes.find((t) => t.name.toLowerCase() === want);
  if (!hit) throw new Error(`No Linear team matches "${team}". Teams: ${nodes.map((t) => `${t.key} (${t.name})`).join(", ") || "none visible"}.`);
  return { id: hit.id, key: hit.key };
}

export const linearConnector: Connector = {
  id: "linear",
  name: "Linear",
  category: "productivity",
  description: "Read and manage Linear issues: your assigned issues, search, create issues and move them between workflow states.",
  icon: "layout-list",
  requirements,
  guidance: "Refer to issues by identifier (e.g. ENG-123). linear_my_issues shows what is on the user's plate; use linear_search to find anything else. Creating an issue needs a team key — list teams via linear_teams when unsure. Workflow state names differ per team; linear_update_state lists the valid names when a name does not match.",
  status: (ctx) => credentialStatus(ctx, requirements, "API key present."),
  tools: () => [
    defineTool({
      name: "linear_my_issues",
      description: "List issues assigned to the authenticated user that are not completed or cancelled, most recently updated first. Returns identifier, title, state, priority, due date and URL.",
      inputSchema: z.object({
        limit: z.number().int().min(1).max(100).default(25).describe("Max issues (default 25)."),
        includeDone: z.boolean().default(false).describe("Also include completed/cancelled issues."),
      }),
      risk: "read",
      async run(ctx, input) {
        const filter = input.includeDone ? "{}" : `{ state: { type: { nin: ["completed", "canceled"] } } }`;
        const data = await linearGraphql<{ viewer: { name: string; assignedIssues: { nodes: unknown[] } } }>(
          ctx,
          `query($first: Int!) { viewer { name assignedIssues(first: $first, orderBy: updatedAt, filter: ${filter}) { nodes { ${ISSUE_FIELDS} } } } }`,
          { first: input.limit },
        );
        const issues = data.viewer.assignedIssues.nodes.map(shapeIssue);
        return textResult(`${issues.length} issue(s) assigned to ${data.viewer.name}:\n${renderIssues(issues)}`, `${issues.length} Linear issues`);
      },
    }),
    defineTool({
      name: "linear_search",
      description: "Search Linear issues by text in title/description, optionally within a team or by state type. Returns up to `limit` issues with identifier, title, state, assignee and URL.",
      inputSchema: z.object({
        query: z.string().min(1).max(200).describe("Words to look for in title or description (or an exact identifier like ENG-42)."),
        team: z.string().optional().describe("Team key (e.g. ENG) to restrict the search."),
        stateType: z.enum(["any", "open", "backlog", "unstarted", "started", "completed", "canceled"]).default("any").describe("open = backlog+unstarted+started."),
        limit: z.number().int().min(1).max(50).default(20),
      }),
      risk: "read",
      async run(ctx, input) {
        const q = input.query.trim();
        if (/^[A-Za-z0-9]+-\d+$/.test(q)) {
          const data = await linearGraphql<{ issue: unknown }>(ctx, `query($id: String!) { issue(id: $id) { ${ISSUE_FIELDS} description } }`, { id: q.toUpperCase() });
          const i = shapeIssue(data.issue);
          const desc = String((data.issue as Rec)?.description ?? "").trim();
          return textResult(`${renderIssues([i])}${desc ? `\n\n${desc.slice(0, 6000)}` : ""}`, i.identifier);
        }
        const and: Rec[] = [{ or: [{ title: { containsIgnoreCase: q } }, { description: { containsIgnoreCase: q } }] }];
        if (input.team) and.push({ team: { key: { eqIgnoreCase: input.team } } });
        if (input.stateType === "open") and.push({ state: { type: { in: ["backlog", "unstarted", "started"] } } });
        else if (input.stateType !== "any") and.push({ state: { type: { eq: input.stateType } } });
        const data = await linearGraphql<{ issues: { nodes: unknown[] } }>(ctx, `query($first: Int!, $filter: IssueFilter) { issues(first: $first, orderBy: updatedAt, filter: $filter) { nodes { ${ISSUE_FIELDS} } } }`, { first: input.limit, filter: { and } });
        const issues = data.issues.nodes.map(shapeIssue);
        return textResult(issues.length ? renderIssues(issues) : `No Linear issues match "${q}".`, `${issues.length} Linear result(s)`);
      },
    }),
    defineTool({
      name: "linear_teams",
      description: "List the Linear teams the key can see (key, name) and each team's workflow state names. Needed before linear_create_issue / linear_update_state when the team or state name is unknown.",
      inputSchema: z.object({}),
      risk: "read",
      async run(ctx) {
        const data = await linearGraphql<{ teams: { nodes: { key: string; name: string; states: { nodes: { name: string; type: string }[] } }[] } }>(ctx, `query { teams(first: 50) { nodes { key name states { nodes { name type } } } } }`);
        const lines = data.teams.nodes.map((t) => `${t.key} — ${t.name}: states ${t.states.nodes.map((s) => `${s.name} (${s.type})`).join(", ")}`);
        return textResult(lines.join("\n") || "No teams visible to this key.", `${data.teams.nodes.length} Linear team(s)`);
      },
    }),
    defineTool({
      name: "linear_create_issue",
      description: "Create a Linear issue in a team with title, optional markdown description, priority (0 none, 1 urgent, 2 high, 3 medium, 4 low), assignee (me) and due date. Returns the new identifier and URL.",
      inputSchema: z.object({
        team: z.string().min(1).describe("Team key (e.g. ENG), team name or team id."),
        title: z.string().min(1).max(255).describe("Issue title."),
        description: z.string().max(20_000).optional().describe("Markdown description."),
        priority: z.number().int().min(0).max(4).optional().describe("0 none, 1 urgent, 2 high, 3 medium, 4 low."),
        assignToMe: z.boolean().default(false).describe("Assign the issue to the authenticated user."),
        dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Due date YYYY-MM-DD."),
        labels: z.array(z.string()).max(10).optional().describe("Label names to attach (must already exist in the team)."),
      }),
      risk: "write",
      async run(ctx, input) {
        const team = await resolveTeamId(ctx, input.team);
        const issueInput: Rec = { teamId: team.id, title: input.title };
        if (input.description) issueInput.description = input.description;
        if (input.priority !== undefined) issueInput.priority = input.priority;
        if (input.dueDate) issueInput.dueDate = input.dueDate;
        if (input.assignToMe) {
          const me = await linearGraphql<{ viewer: { id: string } }>(ctx, `query { viewer { id } }`);
          issueInput.assigneeId = me.viewer.id;
        }
        if (input.labels?.length) {
          const l = await linearGraphql<{ issueLabels: { nodes: { id: string; name: string }[] } }>(ctx, `query { issueLabels(first: 250) { nodes { id name } } }`);
          const ids = input.labels.map((want) => l.issueLabels.nodes.find((x) => x.name.toLowerCase() === want.toLowerCase())?.id).filter((x): x is string => !!x);
          if (ids.length) issueInput.labelIds = ids;
        }
        const data = await linearGraphql<{ issueCreate: { success: boolean; issue: unknown } }>(ctx, `mutation($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { ${ISSUE_FIELDS} } } }`, { input: issueInput });
        if (!data.issueCreate.success) return errorResult("Linear did not create the issue (success=false).");
        const i = shapeIssue(data.issueCreate.issue);
        return textResult(`Created ${i.identifier}: ${i.title}\n${i.url}`, `Linear ${i.identifier} created`);
      },
    }),
    defineTool({
      name: "linear_update_state",
      description: "Move a Linear issue to another workflow state by state name (e.g. 'In Progress', 'Done') and/or change its priority or assignee. Returns the updated issue.",
      inputSchema: z.object({
        issue: z.string().min(1).describe("Issue identifier (ENG-123) or id."),
        state: z.string().optional().describe("Target workflow state name (case-insensitive) within the issue's team."),
        priority: z.number().int().min(0).max(4).optional().describe("0 none, 1 urgent, 2 high, 3 medium, 4 low."),
        assignToMe: z.boolean().optional().describe("true assigns to the authenticated user; false unassigns."),
        comment: z.string().max(10_000).optional().describe("Optional comment to add alongside the change."),
      }),
      risk: "write",
      async run(ctx, input) {
        const lookup = await linearGraphql<{ issue: { id: string; identifier: string; team: { states: { nodes: { id: string; name: string; type: string }[] } } } }>(ctx, `query($id: String!) { issue(id: $id) { id identifier team { states { nodes { id name type } } } } }`, { id: input.issue.trim().toUpperCase() });
        const issue = lookup.issue;
        const patch: Rec = {};
        if (input.state) {
          const want = input.state.trim().toLowerCase();
          const states = issue.team.states.nodes;
          const hit = states.find((s) => s.name.toLowerCase() === want) ?? states.find((s) => s.type.toLowerCase() === want);
          if (!hit) return errorResult(`No state named "${input.state}" for ${issue.identifier}. Valid states: ${states.map((s) => s.name).join(", ")}.`);
          patch.stateId = hit.id;
        }
        if (input.priority !== undefined) patch.priority = input.priority;
        if (input.assignToMe === true) {
          const me = await linearGraphql<{ viewer: { id: string } }>(ctx, `query { viewer { id } }`);
          patch.assigneeId = me.viewer.id;
        } else if (input.assignToMe === false) patch.assigneeId = null;
        if (!Object.keys(patch).length && !input.comment) return errorResult("Nothing to change: give a state, priority, assignee or comment.");
        let updated: LinearIssueSummary | null = null;
        if (Object.keys(patch).length) {
          const data = await linearGraphql<{ issueUpdate: { success: boolean; issue: unknown } }>(ctx, `mutation($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success issue { ${ISSUE_FIELDS} } } }`, { id: issue.id, input: patch });
          if (!data.issueUpdate.success) return errorResult(`Linear refused the update of ${issue.identifier}.`);
          updated = shapeIssue(data.issueUpdate.issue);
        }
        if (input.comment) {
          await linearGraphql(ctx, `mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success } }`, { input: { issueId: issue.id, body: input.comment } });
        }
        return textResult(`${issue.identifier} updated${updated ? `: now ${updated.state}${updated.assignee ? `, @${updated.assignee}` : ""}, ${updated.priority}` : ""}${input.comment ? " (comment added)" : ""}.`, `Linear ${issue.identifier} updated`);
      },
    }),
  ],
  selfTest: (ctx) =>
    timedTest(async () => {
      const d = await linearGraphql<{ viewer: { name: string; email: string; organization: { name: string } } }>(ctx, `query { viewer { name email organization { name } } }`);
      return `Authenticated as ${d.viewer.name} (${d.viewer.email}) in ${d.viewer.organization.name}.`;
    }),
};
