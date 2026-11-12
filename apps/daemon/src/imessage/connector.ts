// The `imessage` meta connector: the text_contact tool for the owner's agent.
// Registered at agent start (agent/index.ts) as a trusted runtime connector.
import type { Connector, Tool, ToolResult } from "@jarvis/core";
import { z } from "zod/v4";
import { getIMessageService } from "./service";
import { TEXT_CONTACT_TOOL } from "./responder";
import { getIMessageSettings } from "./settings";

const json = (value: unknown, summary?: string, isError = false): ToolResult => ({ content: [{ type: "json", value }], summary, ...(isError ? { isError: true } : {}) });

const TextContactInput = z.object({
  who: z.string().min(1).max(200).describe('Who to text: a name as the owner said it ("Pepper", "Tony Stark"), or a phone number / Apple-ID email.'),
  text: z.string().min(1).max(5000).describe("The exact message body to send (plain text, written as the owner)."),
  service: z.enum(["auto", "imessage", "sms"]).optional().describe("auto (default) = iMessage, falling back to SMS once if iMessage fails."),
});

export const textContactTool: Tool<z.infer<typeof TextContactInput>> = {
  name: TEXT_CONTACT_TOOL,
  description:
    "Text a person via iMessage/SMS on the owner's behalf. Resolves the name against the owner's iMessage contacts and address book. " +
    "Returns {status:'needs_disambiguation', choices:[{n,name,maskedHandle}]} when the name is ambiguous or unknown (nothing is sent: ask the owner which one and call again with the full name), " +
    "{status:'awaiting_approval', code} when the owner must approve (tell them the code), or {status:'sent'|'delivered'|'failed'}.",
  inputSchema: TextContactInput,
  // The executor runs this without its own prompt: the tool resolves the recipient
  // first and then applies the "send" policy itself (approval with the resolved name).
  risk: "write",
  async run(_ctx, input) {
    try {
      const r = await getIMessageService().textContact(input);
      const summary =
        r.status === "needs_disambiguation" ? `${r.choices.length} possible recipients` : r.status === "refused" ? r.reason : r.status === "awaiting_approval" ? `awaiting approval ${r.code}` : `${r.status} → ${r.recipient.name}`;
      return json(r, summary, r.status === "refused" || r.status === "failed");
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return json({ status: "refused", reason: msg }, msg, true);
    }
  },
};

export const imessageConnector: Connector = {
  id: "imessage",
  name: "iMessage",
  category: "comms",
  icon: "message-circle",
  description: "Texts people on the owner's behalf (text_contact) with name resolution, approvals and a send log; incoming texts from contacts are answered by the separate iMessage proxy responder.",
  requirements: [],
  guidance:
    'When the owner says "text X saying Y" (or "message/iMessage X …"), use `text_contact` with who = X and text = Y. Never guess between people: on needs_disambiguation, list the choices and ask. On awaiting_approval, tell the owner the approval code. Use `send_imessage` only when the owner gives a raw phone number/email and explicitly asks for it.',
  status() {
    const s = getIMessageSettings();
    return { state: "ready", detail: `iMessage ${s.enabled ? "enabled" : "disabled (kill switch)"}; default contact policy ${s.defaultPolicy}; read-back ${s.readBack}` };
  },
  tools() {
    return [textContactTool];
  },
};
