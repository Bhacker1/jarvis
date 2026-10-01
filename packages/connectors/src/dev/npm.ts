// npm connector — public registry reads only (no key, no local project mutation).
import { z } from "zod/v4";
import type { Connector, Tool } from "@jarvis/core";
import { clampInt, defineTool, fetchJson, fmtDate, jsonResult, parseJsonSafe, timedTest, webFetch } from "../_util/dev-common";

const REGISTRY = "https://registry.npmjs.org";

type Rec = Record<string, unknown>;
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

/** Shape one `objects[]` entry of the registry search API (pure). */
export function shapeSearchHit(o0: unknown): { name: string; version: string | null; description: string | null; keywords: string[]; date: string; links: Record<string, string>; publisher: string | null; score: number | null } {
  const o = (o0 ?? {}) as Rec;
  const p = (o.package ?? {}) as Rec;
  const links = (p.links ?? {}) as Rec;
  const publisher = (p.publisher ?? {}) as Rec;
  const score = (o.score ?? {}) as Rec;
  return {
    name: str(p.name) ?? "",
    version: str(p.version),
    description: str(p.description),
    keywords: Array.isArray(p.keywords) ? (p.keywords as unknown[]).filter((k): k is string => typeof k === "string").slice(0, 10) : [],
    date: fmtDate(p.date),
    links: Object.fromEntries(Object.entries(links).filter((e): e is [string, string] => typeof e[1] === "string")),
    publisher: str(publisher.username),
    score: typeof score.final === "number" ? Math.round(score.final * 1000) / 1000 : null,
  };
}

/** Validate an npm package name (scoped or not). */
export function isValidPackageName(name: string): boolean {
  return /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/.test(name) && name.length <= 214;
}

function searchTool(): Tool {
  return defineTool({
    name: "npm_search",
    description: "Search the public npm registry for packages matching a query: name, latest version, description, keywords, publisher, links and quality score. Read-only.",
    inputSchema: z.object({
      query: z.string().min(1).max(200).describe("Search text; supports qualifiers like 'keywords:cli author:sindresorhus'."),
      limit: z.number().int().min(1).max(50).optional().describe("Max results (default 10)."),
    }),
    risk: "read",
    async run(ctx, input) {
      const size = clampInt(input.limit, 10, 1, 50);
      const json = await fetchJson<{ objects?: unknown[]; total?: number }>(`${REGISTRY}/-/v1/search?text=${encodeURIComponent(input.query)}&size=${size}`, { signal: ctx.signal });
      const results = (json.objects ?? []).map(shapeSearchHit);
      return jsonResult({ total: json.total ?? results.length, results }, `${results.length} package(s) for "${input.query}"`);
    },
  });
}

function viewTool(): Tool {
  return defineTool({
    name: "npm_view",
    description: "Show a package's registry metadata: latest version and publish date, description, license, homepage/repository, dependencies, dist-tags, maintainers, recent versions and weekly downloads. Read-only.",
    inputSchema: z.object({
      name: z.string().min(1).describe("Package name, e.g. 'hono' or '@anthropic-ai/sdk'."),
      version: z.string().optional().describe("Specific version or dist-tag to inspect (default 'latest')."),
    }),
    risk: "read",
    async run(ctx, input) {
      const name = input.name.trim();
      if (!isValidPackageName(name)) return { content: [{ type: "text", text: `Invalid package name: ${name}` }], isError: true, summary: "invalid name" };
      const encoded = name.startsWith("@") ? `@${encodeURIComponent(name.slice(1))}` : encodeURIComponent(name);
      // Full packument (has description/time/license). Big packages can exceed the
      // cap, so fall back to the abbreviated doc + the per-version endpoint.
      let doc: Rec;
      let time: Record<string, string> = {};
      const full = await webFetch(`${REGISTRY}/${encoded}`, { signal: ctx.signal, headers: { accept: "application/json" }, maxBytes: 12 * 1024 * 1024, timeoutMs: 20_000 });
      if (full.status === 404) return { content: [{ type: "text", text: `Package "${name}" was not found on the npm registry.` }], isError: true, summary: "not found" };
      const parsedFull = full.ok && !full.truncated ? parseJsonSafe<Rec>(full.text) : undefined;
      if (parsedFull) {
        doc = parsedFull;
        time = (doc.time ?? {}) as Record<string, string>;
      } else {
        doc = await fetchJson<Rec>(`${REGISTRY}/${encoded}`, { signal: ctx.signal, headers: { accept: "application/vnd.npm.install-v1+json" }, maxBytes: 12 * 1024 * 1024 });
      }
      const distTags = (doc["dist-tags"] ?? {}) as Record<string, string>;
      const versions = (doc.versions ?? {}) as Record<string, Rec>;
      const wanted = input.version ? distTags[input.version] ?? input.version : distTags.latest;
      let v = (wanted && versions[wanted]) ?? null;
      if (!v) return { content: [{ type: "text", text: `Version "${input.version ?? "latest"}" of ${name} not found.` }], isError: true, summary: "version not found" };
      if (!parsedFull) {
        // Abbreviated docs lack description/license/homepage: fetch the version record.
        try {
          v = await fetchJson<Rec>(`${REGISTRY}/${encoded}/${encodeURIComponent(wanted!)}`, { signal: ctx.signal, timeoutMs: 10_000 });
        } catch {
          /* keep abbreviated record */
        }
      }
      const allVersions = Object.keys(versions);
      let weeklyDownloads: number | null = null;
      try {
        const dl = await fetchJson<{ downloads?: number }>(`https://api.npmjs.org/downloads/point/last-week/${encoded}`, { signal: ctx.signal, timeoutMs: 8000 });
        weeklyDownloads = typeof dl.downloads === "number" ? dl.downloads : null;
      } catch {
        /* optional */
      }
      const repo = v.repository ?? doc.repository;
      const out = {
        name,
        version: wanted,
        publishedAt: time[wanted ?? ""] ? fmtDate(time[wanted ?? ""]) : null,
        description: str(v.description) ?? str(doc.description),
        license: typeof v.license === "string" ? v.license : str((v.license as Rec | undefined)?.type),
        homepage: str(v.homepage) ?? str(doc.homepage),
        repository: typeof repo === "string" ? repo : str((repo as Rec | undefined)?.url),
        distTags,
        dependencies: (v.dependencies ?? {}) as Record<string, string>,
        peerDependencies: (v.peerDependencies ?? {}) as Record<string, string>,
        engines: (v.engines ?? {}) as Record<string, string>,
        types: str(v.types) ?? str(v.typings),
        maintainers: Array.isArray(doc.maintainers) ? (doc.maintainers as Rec[]).map((m) => str(m.name)).filter(Boolean).slice(0, 10) : [],
        versionCount: allVersions.length,
        recentVersions: allVersions.slice(-8),
        weeklyDownloads,
        unpackedSize: typeof (v.dist as Rec | undefined)?.unpackedSize === "number" ? ((v.dist as Rec).unpackedSize as number) : null,
        deprecated: str(v.deprecated),
      };
      return jsonResult(out, `${name}@${wanted}`);
    },
  });
}

export const npmConnector: Connector = {
  id: "npm",
  name: "npm registry",
  category: "dev",
  description: "Search the public npm registry and view package metadata (versions, deps, downloads). No credentials needed.",
  icon: "package",
  requirements: [],
  status() {
    return { state: "ready", detail: "public registry, no key required" };
  },
  tools() {
    return [searchTool(), viewTool()];
  },
  selfTest(ctx) {
    return timedTest(async () => {
      const doc = await fetchJson<Rec>(`${REGISTRY}/hono`, { signal: undefined, timeoutMs: 8000, headers: { accept: "application/vnd.npm.install-v1+json" } });
      void ctx;
      const latest = ((doc["dist-tags"] ?? {}) as Rec).latest;
      return `registry reachable (hono@${String(latest ?? "?")})`;
    });
  },
};
