import { z } from "zod";

export const Contact = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string().nullable().optional(),
  phone: z.string().nullable().optional(),
  company: z.string().nullable().optional(),
  notes: z.string().nullable().optional(),
  tags: z.array(z.string()).nullable().optional(),
  source: z.string().nullable().optional(),
  createdAt: z.number(),
});
export type Contact = z.infer<typeof Contact>;

export const DealStage = z.enum(["lead", "contacted", "proposal", "won", "lost"]);
export type DealStage = z.infer<typeof DealStage>;
export const DEAL_STAGES: DealStage[] = ["lead", "contacted", "proposal", "won", "lost"];

export const Deal = z.object({
  id: z.string(),
  contactId: z.string().nullable().optional(),
  contactName: z.string().nullable().optional(),
  title: z.string(),
  stage: DealStage,
  value: z.number().nullable().optional(),
  nextAction: z.string().nullable().optional(),
  nextActionAt: z.number().nullable().optional(),
  updatedAt: z.number(),
});
export type Deal = z.infer<typeof Deal>;

export const GoogleStatus = z.object({
  configured: z.boolean(), // client id/secret present
  connected: z.boolean(), // refresh token present
  email: z.string().nullable().optional(),
  scopes: z.array(z.string()).optional(),
  // appended (Mark II): scopes the stored refresh token was granted + whether the
  // user must re-consent because the daemon now requests more scopes.
  grantedScopes: z.array(z.string()).optional(),
  needsReconsent: z.boolean().optional(),
  /** Google's reason for refusing the stored grant (revoked or expired); reconnect to clear. */
  authError: z.string().optional(),
});
export type GoogleStatus = z.infer<typeof GoogleStatus>;

export const CalendarEvent = z.object({
  id: z.string(),
  summary: z.string(),
  start: z.string().nullable().optional(),
  end: z.string().nullable().optional(),
  location: z.string().nullable().optional(),
});
export type CalendarEvent = z.infer<typeof CalendarEvent>;

export const Briefing = z.object({
  generatedAt: z.number(),
  greeting: z.string(),
  openTasks: z.array(z.object({ id: z.string(), title: z.string() })),
  activeDeals: z.array(z.object({ id: z.string(), title: z.string(), stage: z.string() })),
  events: z.array(CalendarEvent),
  runningJobs: z.number(),
  summary: z.string(),
});
export type Briefing = z.infer<typeof Briefing>;
