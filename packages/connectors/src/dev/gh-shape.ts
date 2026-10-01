// Pure shaping of `gh ... --json` output into compact, model-friendly records.
// No I/O here so it is unit-testable.

export interface GhRepo {
  nameWithOwner: string;
  description: string;
  url: string;
  isPrivate: boolean;
  isArchived: boolean;
  defaultBranch: string | null;
  language: string | null;
  stars: number;
  updatedAt: string;
}

export interface GhIssue {
  number: number;
  title: string;
  state: string;
  author: string | null;
  labels: string[];
  assignees: string[];
  comments: number;
  url: string;
  createdAt: string;
  updatedAt: string;
  body?: string;
}

export interface GhPr extends GhIssue {
  headRef: string | null;
  baseRef: string | null;
  isDraft: boolean;
  mergeable: string | null;
  reviewDecision: string | null;
  additions: number;
  deletions: number;
  changedFiles: number;
}

export interface GhCheck {
  name: string;
  state: string;
  bucket: string;
  link: string | null;
  startedAt: string | null;
  completedAt: string | null;
}

type Rec = Record<string, unknown>;

function str(v: unknown, def = ""): string {
  return typeof v === "string" ? v : v === null || v === undefined ? def : String(v);
}
function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : 0;
}
function login(v: unknown): string | null {
  if (!v || typeof v !== "object") return null;
  const r = v as Rec;
  return str(r.login) || str(r.name) || null;
}
function names(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.map((x) => (x && typeof x === "object" ? str((x as Rec).name) || str((x as Rec).login) : str(x))).filter(Boolean);
}

/** `gh repo list --json ...` */
export function shapeRepos(raw: unknown): GhRepo[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((r0) => {
    const r = (r0 ?? {}) as Rec;
    const dbr = r.defaultBranchRef as Rec | undefined;
    const lang = r.primaryLanguage as Rec | undefined;
    return {
      nameWithOwner: str(r.nameWithOwner) || `${str((r.owner as Rec | undefined)?.login)}/${str(r.name)}`,
      description: str(r.description),
      url: str(r.url),
      isPrivate: Boolean(r.isPrivate),
      isArchived: Boolean(r.isArchived),
      defaultBranch: dbr ? str(dbr.name) || null : null,
      language: lang ? str(lang.name) || null : null,
      stars: num(r.stargazerCount),
      updatedAt: str(r.updatedAt ?? r.pushedAt),
    };
  });
}

function shapeIssueBase(r: Rec, includeBody: boolean): GhIssue {
  const out: GhIssue = {
    number: num(r.number),
    title: str(r.title),
    state: str(r.state).toLowerCase(),
    author: login(r.author),
    labels: names(r.labels),
    assignees: names(r.assignees),
    comments: Array.isArray(r.comments) ? r.comments.length : num((r.comments as Rec | undefined)?.totalCount ?? r.comments),
    url: str(r.url),
    createdAt: str(r.createdAt),
    updatedAt: str(r.updatedAt),
  };
  if (includeBody) out.body = str(r.body);
  return out;
}

/** `gh issue list --json ...` */
export function shapeIssues(raw: unknown): GhIssue[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((r) => shapeIssueBase((r ?? {}) as Rec, false));
}

/** `gh issue view N --json ...` — includes body and the latest comments (capped). */
export function shapeIssue(raw: unknown, maxComments = 10): GhIssue & { recentComments: { author: string | null; createdAt: string; body: string }[] } {
  const r = (raw ?? {}) as Rec;
  const base = shapeIssueBase(r, true);
  const comments = Array.isArray(r.comments) ? (r.comments as Rec[]) : [];
  const recent = comments.slice(-maxComments).map((c) => ({ author: login(c.author), createdAt: str(c.createdAt), body: str(c.body).slice(0, 2000) }));
  return { ...base, comments: comments.length || base.comments, recentComments: recent };
}

function shapePrBase(r: Rec, includeBody: boolean): GhPr {
  const checks = r.statusCheckRollup;
  return {
    ...shapeIssueBase(r, includeBody),
    headRef: str(r.headRefName) || null,
    baseRef: str(r.baseRefName) || null,
    isDraft: Boolean(r.isDraft),
    mergeable: str(r.mergeable) || null,
    reviewDecision: str(r.reviewDecision) || null,
    additions: num(r.additions),
    deletions: num(r.deletions),
    changedFiles: num(r.changedFiles),
    ...(Array.isArray(checks) ? { checksSummary: summariseChecks(shapeChecks(checks)) } : {}),
  };
}

/** `gh pr list --json ...` */
export function shapePrs(raw: unknown): GhPr[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((r) => shapePrBase((r ?? {}) as Rec, false));
}

/** `gh pr view N --json ...` */
export function shapePr(raw: unknown, maxComments = 10): GhPr & { recentComments: { author: string | null; createdAt: string; body: string }[]; reviews: { author: string | null; state: string; submittedAt: string }[] } {
  const r = (raw ?? {}) as Rec;
  const base = shapePrBase(r, true);
  const comments = Array.isArray(r.comments) ? (r.comments as Rec[]) : [];
  const reviews = Array.isArray(r.reviews) ? (r.reviews as Rec[]) : [];
  return {
    ...base,
    comments: comments.length || base.comments,
    recentComments: comments.slice(-maxComments).map((c) => ({ author: login(c.author), createdAt: str(c.createdAt), body: str(c.body).slice(0, 2000) })),
    reviews: reviews.slice(-maxComments).map((v) => ({ author: login(v.author), state: str(v.state), submittedAt: str(v.submittedAt) })),
  };
}

/** `gh pr checks N --json name,state,bucket,link,startedAt,completedAt` (or a statusCheckRollup array). */
export function shapeChecks(raw: unknown): GhCheck[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((c0) => {
    const c = (c0 ?? {}) as Rec;
    const state = str(c.state ?? c.conclusion ?? c.status).toUpperCase();
    return {
      name: str(c.name ?? c.context) || "(unnamed)",
      state,
      bucket: str(c.bucket) || bucketFor(state),
      link: str(c.link ?? c.detailsUrl ?? c.targetUrl) || null,
      startedAt: str(c.startedAt) || null,
      completedAt: str(c.completedAt) || null,
    };
  });
}

/** Map a raw check state to gh's bucket vocabulary. */
export function bucketFor(state: string): string {
  const s = state.toUpperCase();
  if (["SUCCESS", "NEUTRAL", "SKIPPED"].includes(s)) return "pass";
  if (["FAILURE", "ERROR", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"].includes(s)) return "fail";
  if (["PENDING", "QUEUED", "IN_PROGRESS", "WAITING", "REQUESTED", "EXPECTED"].includes(s)) return "pending";
  if (s === "CANCELLED" || s === "CANCELED" || s === "STALE") return "cancel";
  return s ? "skipping" : "pending";
}

export function summariseChecks(checks: readonly GhCheck[]): { total: number; pass: number; fail: number; pending: number; other: number; overall: "pass" | "fail" | "pending" | "none" } {
  let pass = 0;
  let fail = 0;
  let pending = 0;
  let other = 0;
  for (const c of checks) {
    if (c.bucket === "pass") pass++;
    else if (c.bucket === "fail") fail++;
    else if (c.bucket === "pending") pending++;
    else other++;
  }
  const overall = checks.length === 0 ? "none" : fail > 0 ? "fail" : pending > 0 ? "pending" : "pass";
  return { total: checks.length, pass, fail, pending, other, overall };
}

/** Validate OWNER/REPO (gh's -R flag). */
export function isValidRepoSlug(s: string): boolean {
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(s);
}

/** Extract the `Logged in to github.com account NAME` from `gh auth status` output (stdout+stderr). */
export function parseGhAuthAccount(text: string): string | null {
  const m = /Logged in to github\.com(?: account)?\s+(?:as\s+)?([A-Za-z0-9-]+)/i.exec(text);
  return m ? (m[1] ?? null) : null;
}
