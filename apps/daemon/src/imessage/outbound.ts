// Owner-initiated texts ("text Pepper saying I'm late"): resolve → policy → approval
// or send → imessage_log. Used by the text_contact tool and POST /api/imessage/send.
import { resolveDecision, type Approval, type ApprovalRequest, type PolicyDecision } from "@jarvis/core";
import type { IMessageServicePref } from "@jarvis/connectors";
import { resolveRecipient, type AddressBookSearch, type DisambiguationChoice, type ResolvedRecipient } from "./contacts-resolve";
import { TEXT_CONTACT_TOOL, type IMessageWsEvent } from "./responder";
import type { IMessageSettings } from "./settings";
import { addLog, listLog, maskHandle, updateLog, type IMessageLogEntry } from "./store";

export interface TextContactInput {
  /** Name, phone number or email (ignored when chatGuid is given). */
  who: string;
  text: string;
  service?: IMessageServicePref;
  /** Group chat GUID ("iMessage;+;chat…"): text the whole group. Needs imessage.allowGroups. */
  chatGuid?: string;
}

export type TextContactResult =
  | { status: "needs_disambiguation"; choices: DisambiguationChoice[]; message: string }
  | { status: "awaiting_approval"; logId: string; approvalId: string; code: string; recipient: { name: string; maskedHandle: string }; effect: string }
  | { status: "sent" | "delivered" | "failed"; logId: string; recipient: { name: string; maskedHandle: string }; error?: string }
  | { status: "refused"; reason: string };

export interface OutboundDeps {
  settings(): IMessageSettings;
  /** settings `policy.text_contact` (auto|ask|deny) or undefined. */
  policyOverride(): PolicyDecision | undefined;
  requestApproval(req: ApprovalRequest): Promise<Approval>;
  /** Send a logged row now (ProxyResponder.deliver). */
  deliver(e: IMessageLogEntry, opts: { service?: IMessageServicePref }): Promise<IMessageLogEntry>;
  searchAddressBook?: AddressBookSearch;
  emit(ev: IMessageWsEvent): void;
}

export function textContactEffect(r: Pick<ResolvedRecipient, "name" | "maskedHandle">, text: string): string {
  return `Text ${r.name} (${r.maskedHandle}): "${text}"`;
}

export async function textContact(input: TextContactInput, deps: OutboundDeps): Promise<TextContactResult> {
  const text = String(input.text ?? "").trim();
  if (!text) return { status: "refused", reason: "Nothing to send: text is empty." };
  const settings = deps.settings();
  if (!settings.enabled) return { status: "refused", reason: "iMessage is turned off (kill switch imessage.enabled = false). Ask the owner to enable it in Control Center → iMessage." };
  if (input.chatGuid) return textGroup({ ...input, chatGuid: input.chatGuid, text }, settings, deps);
  const res = await resolveRecipient(input.who, { searchAddressBook: deps.searchAddressBook });
  if (res.kind === "ambiguous") {
    return {
      status: "needs_disambiguation",
      choices: res.choices,
      message: res.choices.length ? `Several people match "${input.who}". Ask the owner which one (by name), then call text_contact again with the full name.` : `Nobody matches "${input.who}". Ask the owner for the full name or the number.`,
    };
  }
  const m = res.match;
  const recipient = { name: m.name, maskedHandle: m.maskedHandle };
  const decision = resolveDecision({ tool: { name: TEXT_CONTACT_TOOL, risk: "send" }, overrides: { [TEXT_CONTACT_TOOL]: deps.policyOverride() } });
  if (decision === "deny") return { status: "refused", reason: "Texting is denied by the tool policy for text_contact." };
  const exact = m.quality === "exact" || m.quality === "handle";
  const mustAsk = decision === "ask" || settings.readBack === "always" || (settings.readBack === "ambiguous" && !exact);
  const service = input.service ?? "auto";
  if (!mustAsk) {
    const e = addLog({ direction: "out", handle: m.handle, text, status: "pending", voice: "owner", reason: "text_contact (auto)" });
    deps.emit({ kind: "pending", logId: e.id, handle: e.handleNorm });
    const out = await deps.deliver(e, { service });
    return { status: out.status === "delivered" ? "delivered" : out.status === "failed" ? "failed" : "sent", logId: out.id, recipient, ...(out.status === "failed" ? { error: out.reason ?? "send failed" } : {}) };
  }
  const effect = textContactEffect(m, text);
  const e = addLog({ direction: "out", handle: m.handle, text, status: "drafted", voice: "owner", reason: `text_contact (${decision === "ask" ? "policy ask" : `readBack ${settings.readBack}`})` });
  const a = await deps.requestApproval({ toolName: TEXT_CONTACT_TOOL, input: { logId: e.id, to: maskHandle(m.handle), name: m.name, text, service }, effect, risk: "send", actor: { kind: "system" } });
  updateLog(e.id, { approvalId: a.id });
  deps.emit({ kind: "drafted", logId: e.id, handle: e.handleNorm });
  return { status: "awaiting_approval", logId: e.id, approvalId: a.id, code: a.code, recipient, effect };
}

/** Group text by chat GUID: allowGroups gate, then the same approval rule as an exact match. */
async function textGroup(input: TextContactInput & { chatGuid: string }, settings: IMessageSettings, deps: OutboundDeps): Promise<TextContactResult> {
  const guid = input.chatGuid.trim();
  if (!/^[^;\s]+;\+;\S+$/.test(guid)) return { status: "refused", reason: `"${guid}" is not a group chat GUID.` };
  if (!settings.allowGroups) return { status: "refused", reason: "Group texts are off (imessage.allowGroups = false). Turn on \"Allow groups\" in Control Center → iMessage → Settings." };
  // imessage_log rows need a handle: use the last participant seen in this group.
  const last = listLog({ chatGuid: guid, limit: 1 })[0];
  if (!last) return { status: "refused", reason: "No messages from this group have been seen yet; the group cannot be texted from here." };
  const recipient = { name: `group ${maskHandle(guid)}`, maskedHandle: maskHandle(guid) };
  const decision = resolveDecision({ tool: { name: TEXT_CONTACT_TOOL, risk: "send" }, overrides: { [TEXT_CONTACT_TOOL]: deps.policyOverride() } });
  if (decision === "deny") return { status: "refused", reason: "Texting is denied by the tool policy for text_contact." };
  const service = input.service ?? "auto";
  const base = { direction: "out" as const, handle: last.handleNorm, chatGuid: guid, text: input.text, voice: "owner" as const };
  if (decision !== "ask" && settings.readBack !== "always") {
    const e = addLog({ ...base, status: "pending", reason: "text_contact group (auto)" });
    deps.emit({ kind: "pending", logId: e.id, handle: e.handleNorm });
    const out = await deps.deliver(e, { service });
    return { status: out.status === "delivered" ? "delivered" : out.status === "failed" ? "failed" : "sent", logId: out.id, recipient, ...(out.status === "failed" ? { error: out.reason ?? "send failed" } : {}) };
  }
  const effect = `Text ${recipient.name}: "${input.text}"`;
  const e = addLog({ ...base, status: "drafted", reason: `text_contact group (${decision === "ask" ? "policy ask" : `readBack ${settings.readBack}`})` });
  const a = await deps.requestApproval({ toolName: TEXT_CONTACT_TOOL, input: { logId: e.id, to: recipient.maskedHandle, name: recipient.name, text: input.text, service }, effect, risk: "send", actor: { kind: "system" } });
  updateLog(e.id, { approvalId: a.id });
  deps.emit({ kind: "drafted", logId: e.id, handle: e.handleNorm });
  return { status: "awaiting_approval", logId: e.id, approvalId: a.id, code: a.code, recipient, effect };
}
