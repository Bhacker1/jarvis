// The iMessage auto-reply gate. Pure: decide() looks only at its arguments.
//
// Order (first match wins):
//   1. kill switch            imessage.enabled = false          → ignore
//   2. owner / echo           from-me row or an owner handle    → ignore
//   3. short code             3–6 digit sender (unless allowed) → ignore
//   4. unknown sender         no contact row (unless allowUnknown; then defaultPolicy)
//   5. group                  needs allowGroups AND contact.allowGroup
//   6. contact policy         ignore → ignore, draft → draft, auto → continue
//   7. quiet hours            auto → draft
//   8. rate limits            per-contact/hour, global/hour, min gap: auto → draft
// Anyone not listed in imessage_contacts is ignored by default.
import { isShortCode } from "@jarvis/connectors";
import { isQuietAt } from "../pulse/quiet";
import type { IMessageSettings } from "./settings";
import type { IMessageContact, IMessagePolicy } from "./store";

export type IMessageAction = IMessagePolicy; // "auto" | "draft" | "ignore"

export type IMessageDecisionReason =
  | "disabled"
  | "owner"
  | "short_code"
  | "unknown_sender"
  | "group_not_allowed"
  | "contact_ignore"
  | "contact_draft"
  | "quiet_hours"
  | "rate_contact"
  | "rate_global"
  | "min_gap"
  | "auto";

export interface IMessageDecision {
  action: IMessageAction;
  reason: IMessageDecisionReason;
}

/** The inbound facts policy needs (a subset of InboundMessage.raw). */
export interface IMessagePolicyInput {
  handleNorm: string;
  isGroup: boolean;
  isFromMe: boolean;
  chatGuid?: string;
}

/** Sliding-window counters (see ratelimit.ts). */
export interface IMessageRateCounters {
  /** Outbound sends/pending to this contact in the last hour. */
  contactLastHour: number;
  /** Outbound sends/pending to anyone in the last hour. */
  globalLastHour: number;
  /** Epoch ms of the last outbound to this contact (null = never). */
  lastToContactAt: number | null;
}

export function decide(msg: IMessagePolicyInput, contact: IMessageContact | null, settings: IMessageSettings, counters: IMessageRateCounters, now: number): IMessageDecision {
  if (!settings.enabled) return { action: "ignore", reason: "disabled" };
  if (msg.isFromMe || (msg.handleNorm && settings.ownerHandles.includes(msg.handleNorm))) return { action: "ignore", reason: "owner" };
  if (isShortCode(msg.handleNorm) && !settings.allowShortCodes) return { action: "ignore", reason: "short_code" };
  if (!contact && !settings.allowUnknown) return { action: "ignore", reason: "unknown_sender" };
  if (msg.isGroup && !(settings.allowGroups && contact?.allowGroup)) return { action: "ignore", reason: "group_not_allowed" };
  const policy: IMessagePolicy = contact ? contact.policy : settings.defaultPolicy;
  if (policy === "ignore") return { action: "ignore", reason: contact ? "contact_ignore" : "unknown_sender" };
  if (policy === "draft") return { action: "draft", reason: "contact_draft" };
  const q = settings.quietHours;
  if (isQuietAt({ quietStart: q.start, quietEnd: q.end, quietUntil: q.until, timezone: q.timezone }, now)) return { action: "draft", reason: "quiet_hours" };
  if (counters.contactLastHour >= settings.rate.perContactPerHour) return { action: "draft", reason: "rate_contact" };
  if (counters.globalLastHour >= settings.rate.globalPerHour) return { action: "draft", reason: "rate_global" };
  if (counters.lastToContactAt !== null && now - counters.lastToContactAt < settings.minGapSec * 1000) return { action: "draft", reason: "min_gap" };
  return { action: "auto", reason: "auto" };
}
