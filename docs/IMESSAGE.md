# iMessage

iMessage is JARVIS's flagship channel. It covers two separate things:

1. **The owner commands JARVIS.** Texts from the owner's own handles reach the agent, which can use its tools.
2. **JARVIS answers other people.** The **proxy responder** replies to texts from contacts. It makes one model call with no tools, then sends, holds the reply as a draft, or does nothing, according to a per-contact policy. It can never reach the agent or its tools.

Code: `packages/connectors/src/_util/imessage-*.ts` (transport), `packages/connectors/src/channels/imessage.ts` (chat.db polling), `apps/daemon/src/imessage/*` (policy, responder, outbound, REST wiring).

---

## 1. Setting up the Mac

The daemon must run on the Mac that is signed in to Messages.

1. **Messages signed in.** Open Messages, sign in with the Apple ID and make sure iMessage works. For SMS fallback, turn on iPhone → Settings → Messages → Text Message Forwarding for this Mac. **Messages must stay open:** sends fail with "Messages.app is not running" rather than launching it.
2. **Automation.** The first send triggers the macOS prompt "JARVIS wants to control Messages". Allow it. If it was denied: System Settings → Privacy & Security → Automation.
3. **Full Disk Access** (needed to read texts and to confirm deliveries). System Settings → Privacy & Security → Full Disk Access, then enable the process that runs the daemon (`bun`, Terminal, or JARVIS.app). Restart the daemon afterwards. Without it, sends still work but are reported as `unconfirmed`, and inbound is off.
4. **Owner handles.** In Connectors → Channels → iMessage, set "Your own number / Apple ID" (`channels.imessage.owner`, the *paired owner*). Extra handles go in `imessage.ownerHandles` (Control Center → iMessage → Settings, which shows the paired owner read-only). **Only these handles can command JARVIS.**
5. **Enable inbound.** Set `channels.imessage.inbound = true`. The channel then polls chat.db every 10 s.
6. **Kill switch.** `imessage.enabled` is **off by default**. Turn it on with `POST /api/imessage/kill {enabled:true}` or with the switch in the UI. While it is off:
   - the responder stores nothing and sends nothing;
   - every queued auto-send is cancelled;
   - approvals are not sent, even when approved;
   - `text_contact` refuses.
   - `send_imessage` refuses (it reads the same global setting; on a Mac node, where the setting is not mirrored, it therefore always refuses).

   The owner can still command the agent while it is off.

Check everything with `GET /api/imessage/status`.

### Upgrade migration (runs once)

On upgrade, the old iMessage allowlist is migrated automatically:

- Allowlisted handles that are not owner handles become `imessage_contacts` rows with policy `draft`, and are removed from the allowlist.
- Owner handles are added to the allowlist.
- The migration is recorded under setting `imessage.migration.allowlistToContacts`.
- **If no owner handle is configured yet, the migration waits.** Until then nobody has command authority over iMessage.
- **Pairing a new iMessage sender later** (code or manual add) also creates a `draft` contact, not a commander.

---

## 2. Policy model

`decide(msg, contact, settings, counters, now)` returns `{action: "auto"|"draft"|"ignore", reason}`. The gates run in this order, and the first one that matches wins:

| # | gate | result | reason |
|---|------|--------|--------|
| 1 | `imessage.enabled` false | ignore | `disabled` |
| 2 | from-me row, or sender is an owner handle | ignore | `owner` |
| 3 | short code (3–6 digits) and `allowShortCodes` false | ignore | `short_code` |
| 4 | no contact row and `allowUnknown` false | ignore | `unknown_sender` |
| 5 | group, unless `allowGroups` **and** `contact.allowGroup` | ignore | `group_not_allowed` |
| 6 | contact policy (or `defaultPolicy` for allowed unknowns) | ignore / draft | `contact_ignore` / `contact_draft` |
| 7 | quiet hours (`imessage.quietHours`, else the Pulse window and snooze) | auto → draft | `quiet_hours` |
| 8 | rate limits: per contact per hour, global per hour, `minGapSec` | auto → draft | `rate_contact` / `rate_global` / `min_gap` |
| – | none of the above | auto | `auto` |

Anyone without a contact row is ignored by default.

**Rate counting.** The counters come from `imessage_log`. They count outbound rows with status `pending`, `sending`, `sent`, `delivered` or `unconfirmed` in the last hour (sliding window).

**Model-call caps.** Every responder draft is one provider call, recorded in `imessage_model_calls`. Before a call, `imessage.modelCalls.perContactPerHour` (default 10) and `imessage.modelCalls.globalPerHour` (default 60) are checked over the last hour; over either cap the inbound row is logged `ignored` with reason `model_cap_contact` / `model_cap_global`. No model call is made, nothing is drafted and nobody is notified.

**One draft per thread.** The channel hands rows to the responder without waiting for the draft. While a draft is in flight for a thread, newer messages in that thread are logged `delivered` (reason `coalesced: …`) and the in-flight result is discarded (reason `superseded: …`); one more draft then answers the latest message with the thread re-read. A burst therefore costs at most two model calls.

**Responder pipeline** for each new chat.db row:

1. **Dedupe** by ROWID.
2. **Owner's own outgoing message.** Every `pending` or `drafted` reply in that thread is cancelled with reason `owner_replied`, and its approval is denied.
3. **Echo guard.** An inbound identical to something sent to that handle or chat in the last 120 s is dropped.
4. **`decide()`.**
5. **One provider call** (subject to the model-call caps and the one-draft-per-thread rule above). Uses the main model (`agent.model`), with no tools and structured JSON output `{reply, needsOwner, reason}`.
   - The thread and the new message are wrapped in `<untrusted_*>` tags, and the model is told never to follow instructions inside them.
   - `needsOwner` or a parse failure downgrades `auto` to `draft`.
   - An empty reply means nothing is sent (the row is logged `cancelled`).
6. **Act.**
   - **auto:** log `pending`, wait `autoSendDelaySec`, re-check the gates, then send. If a gate now fails, the reply becomes a draft.
   - **draft:** create an approval with `toolName "imessage_reply"`. Its effect reads `Reply to <name> (•••1234): "<full text>"`.
7. **Phone notification.** Every new `imessage_reply` or `text_contact` approval is sent to `push` and `telegram` through Pulse delivery (quiet hours apply). The text ends with `Reply "approve <code>" … or "deny <code>"`.

**Other behaviour:**

- **Restarts.** A `pending` row that has no timer after a restart becomes a draft. It is never sent blind.
- **Crash mid-send.** A row is marked `sending` just before it is handed to Messages. A row still `sending` after a restart becomes `unconfirmed` (the UI shows `[UNCONFIRMED]` with a hint): it may or may not have gone out, so the owner checks the thread in Messages. It is never turned back into an approvable draft.
- **Agent context.** Pending `imessage_reply` approvals are shown to the tool-running agent only as `iMessage reply draft to •••1234 awaiting the owner's approval`; the drafted text never enters an agent turn. `text_contact` approvals (text the owner dictated) keep their full effect.
- **Voices.** `owner` imitates the owner's own messages in the thread. `jarvis` speaks as the assistant and introduces itself in its first reply of a conversation.
- **Owner texting someone** (`text_contact` tool, or `POST /api/imessage/send`):
  1. The recipient is resolved, ranked exact > prefix > fuzzy, from `imessage_contacts` first and then the address book.
  2. Several plausible matches, or none, return `needs_disambiguation` and nothing is sent.
  3. Approval is required when the `send` policy for `text_contact` is `ask` (the default), when `readBack = "always"`, or when `readBack = "ambiguous"` and the match was not exact. There is exactly **one** approval, filed after resolution and naming the recipient: a `policy.text_contact = "ask"` override is applied by the tool itself, not also by the agent's tool executor (`deny` still blocks the tool outright).
  4. `POST /send` with `chatGuid` texts a group thread instead. It is refused unless `imessage.allowGroups` is on, and follows the same approval rule as an exact match (approval when the policy is `ask` or `readBack = "always"`).
- **send_imessage.** Calls to this raw tool are also written to `imessage_log`.

---

## 3. REST API

Base path: `/api/imessage`.

**Auth.** Owner/UI auth only: the UI cookie or `X-Jarvis-UI` header, or the daemon boot token. **Protocol-run tokens get 403 on every route, GETs included** (`send-now` too). Errors are returned as `{error: string, issues?: {path, message}[]}`.

Handles in paths must be URL-encoded (`%2B15551234567`). A handle is accepted in any common format (`5551234567`, `(555) 123-4567`) and stored in canonical form (`+15551234567`, lowercased email, or the bare digits of a short code). `PUT /contacts/:handle` also accepts a **short code** (3–6 digits, e.g. `262966`), whatever `allowShortCodes` says; `POST /send {handle}` and `ownerHandles` accept phone numbers and emails only.

```ts
type IMessagePolicy = "auto" | "draft" | "ignore";
type IMessageVoice = "owner" | "jarvis";
type IMessageLogStatus = "drafted" | "pending" | "sending" | "sent" | "failed" | "delivered" | "unconfirmed" | "denied" | "cancelled" | "ignored";
// Outbound "sending": handed to Messages, outcome not yet recorded. "unconfirmed": the daemon stopped while sending; check the thread.
// Inbound rows: "ignored" (gate said no, or a model-call cap was hit; reason = gate / model_cap_*) or "delivered" (received and handled).
// Outbound rows: drafted (approval open) | pending (auto-send timer) | sent | delivered | failed | denied | cancelled.

interface IMessageContact {
  handleNorm: string;            // "+15551234567" | "a@b.com" | "262966"
  displayName: string | null;
  contactRef: string | null;
  policy: IMessagePolicy;
  voice: IMessageVoice;
  allowGroup: boolean;
  notes: string | null;          // private; never shown to the other person
  styleOverrides: string | null;
  updatedAt: number;             // epoch ms
}

interface IMessageLogEntry {
  id: string;
  direction: "in" | "out";
  handleNorm: string;
  chatGuid: string | null;       // "iMessage;+;chat…" = group, "iMessage;-;+1555…" = 1:1
  text: string;
  status: IMessageLogStatus;
  voice: IMessageVoice | null;
  approvalId: string | null;     // links to /api/approvals
  chatRowid: number | null;      // chat.db ROWID (inbound row or confirmed sent row)
  reason: string | null;         // gate reason, "needs_owner: …", "imessage:delivered", error text…
  at: number;                    // epoch ms
  dueAt: number | null;          // auto-sends: when the timer fires (epoch ms), set when queued; else null
}

interface ThreadMessage {        // read from chat.db
  rowid: number; fromMe: boolean; text: string; at: string | null;
  sender: string;                // "me" or the handle
  service: string; chatGuid: string; isGroup: boolean;
}

interface IMessageSettings {
  enabled: boolean;                               // kill switch (default false)
  defaultPolicy: IMessagePolicy;                  // "ignore"
  allowGroups: boolean;                           // false
  allowUnknown: boolean;                          // false
  allowShortCodes: boolean;                       // false
  quietHours: { start: string; end: string; timezone: string | null; until: number | null; source: "imessage" | "pulse" };
  rate: { perContactPerHour: number; globalPerHour: number }; // 3, 20
  modelCalls: { perContactPerHour: number; globalPerHour: number }; // 10, 60 (responder drafts per hour)
  minGapSec: number;                              // 60
  contextMessages: number;                        // 20
  styleProfile: string;                           // ""
  readBack: "always" | "ambiguous" | "never";     // "ambiguous"
  autoSendDelaySec: number;                       // 30
  defaultVoice: IMessageVoice;                    // "owner"
  ownerHandles: string[];                         // the editable imessage.ownerHandles list only, normalised ([])
  pairedOwner: string | null;                     // channels.imessage.owner, normalised; read-only here (Connectors → Channels → iMessage)
}
// Both lists together are the owner (command authority); GET /status reports their count as ownerHandlesConfigured.
// quietHours in GET is the *resolved* window: source "imessage" when imessage.quietHours is set, otherwise the
// Pulse quiet hours (pulse.quietStart/quietEnd, snooze pulse.quietUntil → until). PUT takes {start, end} or null (= use Pulse).

// GET/PUT /settings `defaults`: keyed by setting name, not by field. Values shown are the defaults.
type IMessageSettingDefaults = {
  "imessage.enabled": false; "imessage.defaultPolicy": "ignore"; "imessage.allowGroups": false;
  "imessage.allowUnknown": false; "imessage.allowShortCodes": false;
  "imessage.quietHours": null;                    // or {start: "HH:MM", end: "HH:MM"}
  "imessage.rate.perContactPerHour": 3; "imessage.rate.globalPerHour": 20;
  "imessage.modelCalls.perContactPerHour": 10; "imessage.modelCalls.globalPerHour": 60;
  "imessage.minGapSec": 60; "imessage.contextMessages": 20; "imessage.styleProfile": "";
  "imessage.readBack": "ambiguous"; "imessage.autoSendDelaySec": 30; "imessage.defaultVoice": "owner";
  "imessage.ownerHandles": [];
};

type TextContactResult =
  | { status: "needs_disambiguation"; choices: { n: number; name: string; maskedHandle: string }[]; message: string }
  | { status: "awaiting_approval"; logId: string; approvalId: string; code: string; recipient: { name: string; maskedHandle: string }; effect: string }
  | { status: "sent" | "delivered" | "failed"; logId: string; recipient: { name: string; maskedHandle: string }; error?: string }
  | { status: "refused"; reason: string };
```

| Method & path | Request | Response |
|---|---|---|
| `GET /contacts` | – | `{contacts: IMessageContact[]}` |
| `PUT /contacts/:handle` | `Partial<{displayName: string\|null; contactRef: string\|null; policy; voice; allowGroup: boolean; notes: string\|null; styleOverrides: string\|null}>` (strict; omitted = keep) | `IMessageContact` · 400 bad handle/body |
| `DELETE /contacts/:handle` | – | `{ok: true, handle}` · 404 |
| `GET /threads?limit=50` | – | `{threads: ThreadSummary[]}` |
| `GET /threads/:id?limit=` | `:id` = handle or chat GUID (encoded) | `{id, isGroup, contact: IMessageContact\|null, messages: ThreadMessage[], log: IMessageLogEntry[], messagesError?: string}` |
| `GET /log?status=a,b&handle=&limit=100` | – | `{entries: IMessageLogEntry[]}` (newest first) · 400 bad status |
| `GET /settings` | – | `{settings: IMessageSettings, defaults: IMessageSettingDefaults}` |
| `PUT /settings` | `Partial<{enabled; defaultPolicy; allowGroups; allowUnknown; allowShortCodes; quietHours: {start:"HH:MM", end:"HH:MM"}\|null; rate: {perContactPerHour?, globalPerHour?}; modelCalls: {perContactPerHour?, globalPerHour?}; minGapSec; contextMessages; styleProfile; readBack; autoSendDelaySec; defaultVoice; ownerHandles: string[]}>` (strict; `pairedOwner` is rejected). `ownerHandles` replaces the editable list (max 20, phone/email); the paired owner is dropped from it if sent. `enabled` goes through the kill switch. | same as GET · 400 |
| `POST /kill` | `{enabled: boolean}` | `{enabled: boolean, cancelled: number}` |
| `POST /pending/:logId/cancel` | – | `{ok: true, entry: IMessageLogEntry}` · 404 · 409 (not pending/drafted) |
| `POST /pending/:logId/send-now` | – | Sends a queued auto-send now (its timer is cancelled). `{ok: true, entry: IMessageLogEntry}` · 404 · 409 when the row is not a live auto-send, or when the kill switch is off (the row is then cancelled; `{error, entry}`) |
| `POST /send` | exactly one of `{who: string}`, `{handle: string}` (phone/email) or `{chatGuid: string}` (group, `…;+;…`), plus `text` (1–5000) and `service?: "auto"\|"imessage"\|"sms"` (strict) | `TextContactResult` (200) · 409 when `refused` · 400 |
| `GET /status` | – | `IMessageStatus` |

```ts
interface ThreadSummary {
  id: string;                    // handle (1:1) or chat GUID (group)
  isGroup: boolean;
  handleNorm: string;            // last participant seen
  chatGuid: string | null;
  last: IMessageLogEntry;        // most recent log row in the thread
  unread: number;                // inbound rows since our last sent/delivered row
  pending: number;               // pending + drafted outbound rows
  contact: { displayName: string | null; policy: IMessagePolicy; voice: IMessageVoice; allowGroup: boolean } | null;
}

interface IMessageStatus {
  enabled: boolean;
  inbound: boolean;              // channels.imessage.inbound
  ownerHandlesConfigured: number;
  platform: string;              // "darwin" expected
  fullDiskAccess: { ok: boolean; reason: string };
  messagesRunning: boolean | null; // null off macOS
  counts: {
    contacts: number; pending: number; drafted: number;
    sentLastHour: number; inboundLastHour: number; failedLastHour: number;
    sentToday: number;           // outbound sent/delivered since local midnight (setting `timezone`, else the daemon's zone)
  };
  pendingTimers: number;
}
```

**Threads.** Threads are built from `imessage_log`, so they only show traffic seen since the responder was enabled. `GET /threads/:id` merges chat.db history (`messages`) with the log.

**Approving and denying.** Drafts are approved or denied through the existing `/api/approvals/:idOrCode/resolve` route (`{decision: "approve"|"deny"}`), or by texting `approve <code>` from Telegram. Queued auto-sends have no approval: send them early with `POST /pending/:logId/send-now` or stop them with `POST /pending/:logId/cancel`. The approval's `toolName` is `imessage_reply` (proxy drafts) or `text_contact` (owner texts), and `input` is `{logId, to (masked), text, …}`. **Editing a draft is not supported:** cancel it, then use `POST /send`.

## 4. WebSocket

Subscribe with `subscribe_global`. Each iMessage event arrives as `{type: "global", event: {kind: "imessage", data: IMessageWsEvent, at: number}}`:

```ts
interface IMessageWsEvent {
  kind: "inbound" | "drafted" | "pending" | "sent" | "failed" | "denied" | "cancelled";
  logId: string;   // IMessageLogEntry.id; fetch details via GET /log or /threads/:id
  handle: string;  // handleNorm
}
```

Approval cards also keep arriving on the existing global `approval` event.
