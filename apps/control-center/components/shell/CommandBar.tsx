"use client";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { CornerDownLeft, Search } from "lucide-react";
import type { Approval } from "@jarvis/shared";
import { api, apiErrorText, imessageApi, type IMessageContact } from "@/lib/api";
import { contactLabel, maskHandle } from "@/lib/imessage";
import { cn, Kbd, Tag, useFocusTrap } from "../primitives";
import { ALL_PAGES } from "./nav";

type Item =
  | { kind: "nav"; id: string; href: string; label: string; hint: string }
  | { kind: "approval"; id: string; decision: "approve" | "deny"; code: string; label: string; hint: string }
  | { kind: "text"; id: string; handle: string | null; label: string; hint: string }
  | { kind: "kill"; id: string; enable: boolean; label: string; hint: string };

/** iMessage commands: "Text <contact>…" (opens the Messages composer) and the kill switch.
 *  `enabled` null = unknown, so both kill-switch commands are offered. */
function messagesItems(q: string, contacts: IMessageContact[], enabled: boolean | null): Item[] {
  const query = q.trim().toLowerCase();
  const items: Item[] = [];
  const rest = query.replace(/^(text|txt|message|msg|imessage)\b\s*/, "");
  const wantsText = rest !== query || query === "";
  if (query === "" || "text a contact".includes(query)) {
    items.push({ kind: "text", id: "text-any", handle: null, label: "Text a contact…", hint: "type: text <name>" });
  }
  if (query) {
    for (const c of contacts) {
      const name = contactLabel(c.displayName, c.handleNorm);
      const hay = `${name} ${c.handleNorm}`.toLowerCase();
      if (wantsText ? rest && !hay.includes(rest) : !hay.includes(query)) continue;
      items.push({ kind: "text", id: `text-${c.handleNorm}`, handle: c.handleNorm, label: `Text ${name}…`, hint: `${maskHandle(c.handleNorm)} · ${c.policy} · opens the Messages composer` });
      if (items.length > 8) break;
    }
  }
  const kill: Item[] = [
    { kind: "kill", id: "kill-engage", enable: false, label: "Engage iMessage kill switch", hint: "stop all iMessage replies and cancel queued auto-sends" },
    { kind: "kill", id: "kill-release", enable: true, label: "Release iMessage kill switch…", hint: "enable iMessage replies (asks to confirm)" },
  ];
  for (const k of kill) {
    if (enabled !== null && k.kind === "kill" && k.enable === enabled) continue;
    if (query && !`${k.label} imessage kill switch ${k.kind === "kill" && k.enable ? "release enable on" : "engage disable off stop"}`.toLowerCase().includes(query)) continue;
    items.push(k);
  }
  return items;
}

/** `approve 7K2F` / `deny 7K2F` (also `a`/`d`, `y`/`n`). */
export function parseApprovalCommand(q: string): { decision: "approve" | "deny"; code: string } | null {
  const m = q.trim().match(/^(approve|allow|deny|reject|a|y|d|n)\s+([a-z0-9]{3,12})$/i);
  if (!m) return null;
  const verb = m[1].toLowerCase();
  return { decision: ["approve", "allow", "a", "y"].includes(verb) ? "approve" : "deny", code: m[2].toUpperCase() };
}

function buildItems(q: string, pending: Approval[], extra: Item[] = []): Item[] {
  const query = q.trim().toLowerCase();
  const items: Item[] = [];
  const cmd = parseApprovalCommand(q);
  if (cmd) {
    const known = pending.find((a) => a.code.toUpperCase() === cmd.code);
    items.push({
      kind: "approval",
      id: `cmd-${cmd.decision}-${cmd.code}`,
      decision: cmd.decision,
      code: cmd.code,
      label: `${cmd.decision === "approve" ? "Approve" : "Deny"} ${cmd.code}`,
      hint: known ? `${known.toolName} — ${known.effect}` : "code not in the pending list; the daemon will check it",
    });
  }
  for (const a of pending) {
    for (const decision of ["approve", "deny"] as const) {
      const label = `${decision === "approve" ? "Approve" : "Deny"} ${a.code}`;
      const hay = `${label} ${a.toolName} ${a.effect}`.toLowerCase();
      if (cmd && a.code.toUpperCase() === cmd.code) continue;
      if (query && !hay.includes(query)) continue;
      items.push({ kind: "approval", id: `${decision}-${a.id}`, decision, code: a.code, label, hint: `${a.toolName} — ${a.effect}` });
    }
  }
  items.push(...extra);
  for (const p of ALL_PAGES) {
    const label = `Go to ${p.label}`;
    if (query && !`${label} ${p.href}`.toLowerCase().includes(query)) continue;
    if (items.some((i) => i.kind === "nav" && i.href === p.href)) continue;
    items.push({ kind: "nav", id: `nav-${p.href}`, href: p.href, label, hint: p.href });
  }
  return items;
}

/** Cmd/Ctrl+K palette: navigate anywhere, approve/deny pending approvals by code.
 *  Combobox + listbox; focus is trapped; Escape closes. */
export function CommandBar({
  open,
  onClose,
  pending,
  initialQuery = "",
}: {
  open: boolean;
  onClose: () => void;
  pending: Approval[];
  initialQuery?: string;
}) {
  const router = useRouter();
  const dialog = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();
  const [q, setQ] = useState(initialQuery);
  const [active, setActive] = useState(0);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);

  useFocusTrap(dialog, open, onClose, input);

  // iMessage: contacts for "Text <contact>…" and the kill switch state.
  const [imContacts, setImContacts] = useState<IMessageContact[]>([]);
  const [imEnabled, setImEnabled] = useState<boolean | null>(null);
  const [armRelease, setArmRelease] = useState(false);
  useEffect(() => {
    if (!open) return;
    setArmRelease(false);
    imessageApi.contacts().then(setImContacts).catch(() => setImContacts([]));
    imessageApi
      .status()
      .then((s) => setImEnabled(s.enabled))
      .catch(() => setImEnabled(null));
  }, [open]);

  useEffect(() => {
    if (open) {
      setQ(initialQuery);
      setActive(0);
      setResult(null);
    }
  }, [open, initialQuery]);

  const items = useMemo(() => buildItems(q, pending, messagesItems(q, imContacts, imEnabled)), [q, pending, imContacts, imEnabled]);
  const idx = Math.min(active, Math.max(0, items.length - 1));

  useEffect(() => {
    document.getElementById(`${listId}-${idx}`)?.scrollIntoView({ block: "nearest" });
  }, [idx, listId]);

  if (!open) return null;

  async function run(it: Item | undefined) {
    if (!it || busy) return;
    if (it.kind === "nav") {
      router.push(it.href);
      onClose();
      return;
    }
    if (it.kind === "text") {
      if (!it.handle) {
        setQ("text ");
        setActive(0);
        input.current?.focus();
        return;
      }
      router.push(`/?text=${encodeURIComponent(it.handle)}`);
      onClose();
      return;
    }
    if (it.kind === "kill") {
      if (it.enable && !armRelease) {
        setArmRelease(true);
        setResult({ ok: true, text: "Confirm: run “Release iMessage kill switch” again to enable iMessage replies." });
        return;
      }
      setBusy(true);
      setResult(null);
      try {
        const r = await imessageApi.setEnabled(it.enable);
        setImEnabled(r.enabled);
        setArmRelease(false);
        setResult({ ok: true, text: r.enabled ? "iMessage enabled." : `iMessage kill switch engaged${r.cancelled ? `; ${r.cancelled} auto-send(s) cancelled` : ""}.` });
      } catch (e) {
        setResult({ ok: false, text: `iMessage: ${apiErrorText(e)}` });
      } finally {
        setBusy(false);
        input.current?.focus();
      }
      return;
    }
    setBusy(true);
    setResult(null);
    try {
      const a = await api.resolveApproval(it.code, it.decision);
      setResult({ ok: true, text: `${a.status.toUpperCase()} ${a.code} — ${a.toolName}` });
      setQ("");
      setActive(0);
    } catch (e) {
      setResult({ ok: false, text: `${it.code}: ${(e as Error).message}` });
    } finally {
      setBusy(false);
      input.current?.focus();
    }
  }

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((idx + 1) % Math.max(1, items.length));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((idx - 1 + items.length) % Math.max(1, items.length));
    } else if (e.key === "Home") {
      e.preventDefault();
      setActive(0);
    } else if (e.key === "End") {
      e.preventDefault();
      setActive(Math.max(0, items.length - 1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      run(items[idx]);
    }
  };

  return (
    <>
      <div aria-hidden className="enter-fade fixed inset-0 z-[60] bg-black/70" onClick={onClose} />
      <div
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-label="Command bar"
        className="enter-fade fixed inset-x-0 top-0 z-[70] mx-auto flex max-h-[80dvh] w-full max-w-[640px] flex-col border-b border-rule-strong bg-bg md:top-[12dvh] md:border"
      >
        <div className="safe-top flex h-12 shrink-0 items-center gap-3 border-b border-rule px-3">
          <Search size={16} strokeWidth={1.5} aria-hidden className="shrink-0 text-fg-3" />
          <input
            ref={input}
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-activedescendant={items.length ? `${listId}-${idx}` : undefined}
            aria-autocomplete="list"
            aria-label="Command"
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              setActive(0);
            }}
            onKeyDown={onKey}
            placeholder="Go to a page, or: approve 7K2F / deny 7K2F"
            spellCheck={false}
            autoComplete="off"
            className="h-full min-w-0 flex-1 bg-transparent text-[15px] text-fg placeholder:text-fg-3 focus-visible:outline-none"
          />
          <button type="button" onClick={onClose} aria-label="Close command bar" className="shrink-0">
            <Kbd>Esc</Kbd>
          </button>
        </div>

        {result && (
          <div
            role="status"
            className={cn(
              "mono shrink-0 border-b px-3 py-2 text-[11px]",
              result.ok ? "border-rule text-fg-2" : "border-signal text-fg outline outline-1 -outline-offset-1 outline-signal",
            )}
          >
            {result.ok ? null : <span className="text-signal">[FAILED] </span>}
            {result.text}
          </div>
        )}

        <ul id={listId} role="listbox" aria-label="Commands" className="min-h-0 flex-1 overflow-y-auto">
          {items.length === 0 && <li className="px-3 py-6 text-center text-[13px] text-fg-3">No matches.</li>}
          {items.map((it, i) => {
            const sel = i === idx;
            return (
              <li
                key={it.id}
                id={`${listId}-${i}`}
                role="option"
                aria-selected={sel}
                onMouseMove={() => setActive(i)}
                onClick={() => run(it)}
                className={cn(
                  "relative flex h-10 min-w-0 cursor-pointer items-center gap-3 border-b border-rule px-3",
                  sel && "bg-bg-1",
                )}
              >
                {sel && <span aria-hidden className="absolute inset-y-0 left-0 w-0.5 bg-signal" />}
                <Tag tone={it.kind === "approval" || (it.kind === "kill" && !it.enable) ? "signal" : "muted"} className="w-[88px] shrink-0">
                  {it.kind === "approval" ? (it.decision === "approve" ? "APPROVE" : "DENY") : it.kind === "text" ? "TEXT" : it.kind === "kill" ? (it.enable ? (armRelease ? "CONFIRM" : "RELEASE") : "KILL") : "GO"}
                </Tag>
                <span className="shrink-0 text-[13px] text-fg">{it.label}</span>
                <span className="mono min-w-0 flex-1 truncate text-[11px] text-fg-3">{it.hint}</span>
                {sel && <CornerDownLeft size={16} strokeWidth={1.5} aria-hidden className="shrink-0 text-fg-3" />}
              </li>
            );
          })}
        </ul>
        <div className="label flex h-8 shrink-0 items-center gap-3 border-t border-rule px-3 text-fg-3">
          <span>
            <Kbd>↑</Kbd> <Kbd>↓</Kbd> move
          </span>
          <span>
            <Kbd>↵</Kbd> run
          </span>
          <span className="ml-auto">{busy ? "working…" : `${pending.length} pending`}</span>
        </div>
      </div>
    </>
  );
}
