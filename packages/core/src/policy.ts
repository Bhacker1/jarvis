// Tool approval policy (spec §2).
//
//   risk → default:  read→auto, write→auto, send→ask, destructive→ask,
//                    shell→ask; ONLY run_command may be auto-approved, and only
//                    when its `command` matches the shell allowlist. Other
//                    shell-risk tools (run_applescript, run_jxa, …) always ask.
//   Per-tool override `policy.<toolName>` (auto|ask|deny) always wins.
//   Untrusted connectors (e.g. MCP servers not yet marked trusted) are raised
//   from auto → ask; `deny` is never relaxed.
import { DEFAULT_POLICY, type PolicyDecision, type Tool, type ToolRisk } from "./types";

export interface ResolveDecisionInput {
  tool: Pick<Tool, "name" | "risk"> & Partial<Pick<Tool, "connectorId">>;
  /** Per-tool overrides keyed by tool name (settings `policy.<toolName>`). */
  overrides?: Record<string, PolicyDecision | undefined> | null;
  /**
   * Whether the owning connector is trusted. `undefined` means "built-in /
   * not applicable" and is treated as trusted. `false` raises auto → ask.
   */
  connectorTrusted?: boolean;
  /** Regex source strings (settings `shell.allow`). Only consulted for `run_command`. */
  shellAllowlist?: readonly string[] | null;
  /** The tool input, used to extract the shell command for allowlist matching. */
  input?: unknown;
}

const VALID_DECISIONS: ReadonlySet<string> = new Set<PolicyDecision>(["auto", "ask", "deny"]);

/** Rank decisions by strictness so we can take the stricter of two. */
const STRICTNESS: Record<PolicyDecision, number> = { auto: 0, ask: 1, deny: 2 };

export function stricter(a: PolicyDecision, b: PolicyDecision): PolicyDecision {
  return STRICTNESS[a] >= STRICTNESS[b] ? a : b;
}

/** True if `v` is a valid PolicyDecision string. */
export function isPolicyDecision(v: unknown): v is PolicyDecision {
  return typeof v === "string" && VALID_DECISIONS.has(v);
}

/**
 * Resolve the effective decision for one tool invocation. Pure; never throws.
 *
 * Order of precedence:
 *   1. explicit per-tool override (auto|ask|deny)
 *   2. shell tools: `auto` only if the command is allowlisted, else `ask`
 *   3. risk default (DEFAULT_POLICY)
 *   4. untrusted connector: auto → ask (applied after 2/3, not after 1)
 */
export function resolveDecision(opts: ResolveDecisionInput): PolicyDecision {
  const { tool } = opts;
  const override = opts.overrides?.[tool.name];
  if (isPolicyDecision(override)) return override;

  let decision: PolicyDecision;
  if (tool.risk === "shell") {
    // The allowlist is a *shell command line* allowlist: it only makes sense for
    // run_command. Matching it against AppleScript/JXA source (`date (do shell
    // script …)`) would auto-run arbitrary code, so every other shell tool asks.
    const cmd = tool.name === ALLOWLISTABLE_SHELL_TOOL ? extractShellCommand(opts.input) : null;
    decision = cmd !== null && isShellAllowlisted(cmd, opts.shellAllowlist ?? []) ? "auto" : "ask";
  } else {
    decision = DEFAULT_POLICY[tool.risk] ?? "ask";
  }

  if (opts.connectorTrusted === false) decision = stricter(decision, "ask");
  return decision;
}

/** The only shell-risk tool whose input is a shell command line the allowlist may match. */
export const ALLOWLISTABLE_SHELL_TOOL = "run_command";

/** Input keys that carry a shell command line. Script/source/code keys are deliberately NOT here. */
const COMMAND_KEYS = ["command", "cmd"] as const;

/**
 * Pull the command string out of a shell tool's input. Accepts a bare string,
 * `{command}`, `{cmd}`, or `{command: string[]}` (argv form, joined with spaces).
 * Returns null when nothing usable is found — which makes the policy fall back
 * to `ask`. `script`/`source`/`code` inputs are never treated as a command line.
 */
export function extractShellCommand(input: unknown): string | null {
  if (typeof input === "string") return input;
  if (!input || typeof input !== "object") return null;
  const rec = input as Record<string, unknown>;
  for (const key of COMMAND_KEYS) {
    const v = rec[key];
    if (typeof v === "string") return v;
    if (Array.isArray(v) && v.length && v.every((x) => typeof x === "string")) return (v as string[]).join(" ");
  }
  return null;
}

/** Shell control operators that chain commands. Each segment must be allowlisted on its own. */
const CHAIN_SPLIT = /\|\||&&|\||;|\n|&(?![>&])/;
/**
 * Constructs that can smuggle a second command past a prefix match: `$(…)`,
 * backticks, `${…}`, and — because run_command executes via zsh — ANY
 * parenthesis (process substitution `<(…)`, `>(…)`, `=(…)`, glob qualifiers
 * `*(e:cmd:)`, subshells) plus dynamic named directories `~[…]`.
 */
const SUBSTITUTION = /\$\(|`|\$\{|[()]|~\[/;
/** Output redirection writes files; never auto-approve it. */
const REDIRECT = /(^|[^<>])>{1,2}(?![&])/;

/**
 * Shell control / chaining / redirection characters. A command containing ANY of them
 * is never auto-approved, even when every chained segment would match the allowlist:
 * allowlist patterns are prefix regexes, so the only safe input is one plain command.
 */
const SHELL_METACHAR = /[;&|`<>\n\r]|\$\(/;

/** Wrapper / indirection binaries that run another command (or elevate) — never auto. */
const WRAPPER_BINARIES: ReadonlySet<string> = new Set([
  "sudo", "doas", "su", "env", "xargs", "nohup", "nice", "timeout", "time", "command",
  "builtin", "exec", "eval", "source", ".", "sh", "bash", "zsh", "dash", "fish", "ksh",
  "osascript", "open", "parallel", "watch", "script", "stdbuf", "chroot", "caffeinate",
]);

/**
 * Per-binary arguments that turn an innocuous command into code execution or file writes.
 * Matched against each whitespace-separated argument (quotes stripped), prefix match.
 */
const DANGEROUS_ARGS: Record<string, RegExp> = {
  // git -c core.sshCommand=… / core.pager / alias.x=!cmd, --upload-pack=cmd, --exec=cmd,
  // grep -O<cmd> (open-files-in-pager), --output=<file> writes a file.
  git: /^(-c|--config-env|--upload-pack|--receive-pack|--exec|--exec-path|-O|--open-files-in-pager|--output|--ext-diff|--textconv|--git-dir|--work-tree)/,
  find: /^-(exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)$/,
  // curl/wget: writing files, reading a config file, uploading local files.
  curl: /^(-o|-O|--output|--remote-name|-K|--config|-T|--upload-file|-d@|--data[-a-z]*=?@|-F|--form)/,
  wget: /^(-O|--output-document|-o|--output-file|-P|--directory-prefix|-i|--input-file|--post-file|-e|--execute)/,
  sed: /^(-i|--in-place)/,
  awk: /system|getline|print\s*>|\|/,
  tar: /^(--to-command|--checkpoint-action|--use-compress-program|-I$)/,
  rsync: /^(-e|--rsh|--rsync-path)/,
  ssh: /^-o/,
};


/**
 * Conservative deny check for shell auto-approval. True when `command` uses shell
 * chaining, substitution or redirection, invokes a wrapper binary that runs another
 * command, or passes a known-dangerous argument to a common binary (`git -c …`,
 * `find -exec`, `curl -o`, …). A true result forces approval; it never denies outright.
 */
export function hasDangerousShellConstruct(command: string): boolean {
  if (typeof command !== "string") return true;
  if (SHELL_METACHAR.test(command) || SUBSTITUTION.test(command)) return true;
  // Parameter expansion ($IFS, $'…' ANSI-C quoting) and brace expansion ({-exec,id})
  // rewrite words after this check runs: never auto-approve them.
  if (/[$\{\}]/.test(command)) return true;
  // The shell removes quotes and backslashes inside words (-ex'e'c, -\c, e"n"v): compare
  // the words as the binary will receive them.
  const words = command.trim().split(/\s+/).map((w) => w.replace(/['"\\]/g, "")).filter(Boolean);
  if (!words.length) return false;
  // Leading VAR=value assignments (`GIT_SSH_COMMAND=… git fetch`) change how the binary runs.
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]!)) return true;
  const bin = (words[0]!.split("/").pop() ?? "").toLowerCase();
  if (WRAPPER_BINARIES.has(bin)) return true;
  const bad = DANGEROUS_ARGS[bin];
  if (bad && words.slice(1).some((w) => bad.test(w))) return true;
  // An unquoted glob in an option word (find . -exe? …) could expand to a dangerous flag.
  if (bad && command.trim().split(/\s+/).slice(1).some((w) => /^-/.test(w) && /[*?[]/.test(w))) return true;
  return false;
}

/** Compile a user-supplied pattern. Accepts `^ls\b` or `/^ls\b/i`. Returns null if invalid. */
export function compileAllowPattern(pattern: string): RegExp | null {
  if (typeof pattern !== "string") return null;
  const p = pattern.trim();
  if (!p) return null;
  try {
    const slash = /^\/(.+)\/([a-z]*)$/s.exec(p);
    if (slash) return new RegExp(slash[1]!, slash[2]!.replace(/[^imsu]/g, ""));
    return new RegExp(p);
  } catch {
    return null;
  }
}

/**
 * Is this command safe to run without asking, per the allowlist?
 *
 * Rules (conservative on purpose — this is what lets `shell` tools skip the
 * approval step):
 *  - any shell chaining/redirection (`;`, `&&`, `||`, `|`, `&`, `<`, `>`,
 *    newlines), wrapper binaries (`sudo`, `env`, `xargs`, …) and known-dangerous
 *    arguments (`git -c`, `find -exec`, …) force approval — see
 *    `hasDangerousShellConstruct`;
 *  - the remaining single command must match at least one pattern;
 *  - command/process substitution (`$(…)`, backticks, `${…}`), any parenthesis
 *    (zsh `=(…)`, `<(…)`, `(e:…:)` glob qualifiers, subshells) and `~[` are
 *    never allowlisted;
 *  - output redirection (`>`, `>>`) is never allowlisted;
 *  - invalid regex patterns are ignored; an empty allowlist matches nothing.
 */
export function isShellAllowlisted(command: string, patterns: readonly string[]): boolean {
  if (typeof command !== "string") return false;
  const cmd = command.trim();
  if (!cmd) return false;
  if (!patterns || patterns.length === 0) return false;
  if (SUBSTITUTION.test(cmd) || REDIRECT.test(cmd)) return false;
  if (hasDangerousShellConstruct(cmd)) return false;

  const regexes = patterns.map(compileAllowPattern).filter((r): r is RegExp => r !== null);
  if (!regexes.length) return false;

  const segments = cmd
    .split(CHAIN_SPLIT)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (!segments.length) return false;

  return segments.every((seg) => regexes.some((re) => re.test(seg)));
}

// ---------------------------------------------------------------------------
// Effect description (for Approval.effect and audit summaries)
// ---------------------------------------------------------------------------

const RISK_VERB: Record<ToolRisk, string> = {
  read: "Read",
  write: "Write",
  send: "Send",
  destructive: "Destructive",
  shell: "Run",
};

const MAX_EFFECT_CHARS = 180;

function compactValue(v: unknown, budget: number): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return truncate(v.replace(/\s+/g, " ").trim(), budget);
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) return truncate(`[${v.length} item${v.length === 1 ? "" : "s"}]`, budget);
  if (typeof v === "object") {
    try {
      return truncate(JSON.stringify(v), budget);
    } catch {
      return "{…}";
    }
  }
  return truncate(String(v), budget);
}

function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  return s.slice(0, Math.max(0, max - 1)).trimEnd() + "…";
}

/** Keys that look like credentials; their values are masked in effect lines. */
const SECRET_KEY = /(token|secret|password|passwd|api[_-]?key|authorization|credential|private[_-]?key)/i;

/**
 * One-line, human-facing description of what running `tool` with `input`
 * will do — shown on Approval cards and typed into chat as "approve 7K2F".
 *
 * If the tool (or its connector) provides `effect(input)` (optional,
 * duck-typed), that string is used. Otherwise a generic line is built:
 *   "Run shell: `git push origin main`"
 *   "Send gmail_send → to=jen@example.com subject=\"Invoice\""
 */
export function effectDescription(tool: Pick<Tool, "name" | "risk"> & { effect?: unknown }, input: unknown): string {
  // Duck-typed optional hook (not part of the Tool contract; harmless if absent).
  const hook = (tool as { effect?: unknown }).effect;
  if (typeof hook === "function") {
    try {
      const out = (hook as (i: unknown) => unknown).call(tool, input);
      if (typeof out === "string" && out.trim()) return truncate(out.trim().replace(/\s+/g, " "), MAX_EFFECT_CHARS);
    } catch {
      // fall through to the generic line
    }
  }

  const verb = RISK_VERB[tool.risk] ?? "Run";

  if (tool.risk === "shell") {
    const cmd = extractShellCommand(input);
    if (cmd) return truncate(`${verb} shell via ${tool.name}: ${cmd.replace(/\s+/g, " ").trim()}`, MAX_EFFECT_CHARS);
  }

  const head = `${verb} ${tool.name}`;
  if (input === null || input === undefined) return head;
  if (typeof input !== "object") return truncate(`${head}: ${compactValue(input, MAX_EFFECT_CHARS)}`, MAX_EFFECT_CHARS);

  const entries = Object.entries(input as Record<string, unknown>).filter(([, v]) => v !== undefined && v !== null && v !== "");
  if (!entries.length) return head;

  const budgetPerField = Math.max(16, Math.floor((MAX_EFFECT_CHARS - head.length - 4) / Math.min(entries.length, 4)));
  const parts: string[] = [];
  for (const [k, v] of entries.slice(0, 4)) {
    const shown = SECRET_KEY.test(k) ? "•••" : compactValue(v, budgetPerField);
    parts.push(`${k}=${/[\s=]/.test(shown) ? JSON.stringify(shown) : shown}`);
  }
  if (entries.length > 4) parts.push(`+${entries.length - 4} more`);
  return truncate(`${head} → ${parts.join(" ")}`, MAX_EFFECT_CHARS);
}
