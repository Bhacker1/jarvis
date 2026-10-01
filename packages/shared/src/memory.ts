import { z } from "zod";

// Wire shapes for structured memory (MK2-SPEC §6, `/api/memory/*`).

export const MemoryKind = z.enum(["fact", "preference", "person", "project", "event", "routine"]);
export type MemoryKind = z.infer<typeof MemoryKind>;
export const MEMORY_KINDS: MemoryKind[] = MemoryKind.options;

export const MemorySource = z.enum(["conversation", "user", "system", "connector"]);
export type MemorySource = z.infer<typeof MemorySource>;

export const Memory = z.object({
  id: z.string(),
  kind: MemoryKind,
  /** Short handle, e.g. "Beni's timezone", "Fox Golf rebuild". */
  subject: z.string(),
  content: z.string(),
  /** 0..1 */
  confidence: z.number(),
  source: MemorySource,
  /** e.g. conversation id, connector id. */
  sourceRef: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
  lastUsedAt: z.number().nullable(),
  pinned: z.boolean(),
  archived: z.boolean(),
});
export type Memory = z.infer<typeof Memory>;

export const CreateMemoryRequest = z.object({
  kind: MemoryKind,
  subject: z.string().min(1).max(200),
  content: z.string().min(1).max(4000),
  confidence: z.number().min(0).max(1).optional(),
  source: MemorySource.optional(),
  sourceRef: z.string().nullable().optional(),
  pinned: z.boolean().optional(),
});
export type CreateMemoryRequest = z.infer<typeof CreateMemoryRequest>;

export const UpdateMemoryRequest = z.object({
  kind: MemoryKind.optional(),
  subject: z.string().min(1).max(200).optional(),
  content: z.string().min(1).max(4000).optional(),
  confidence: z.number().min(0).max(1).optional(),
  pinned: z.boolean().optional(),
  archived: z.boolean().optional(),
});
export type UpdateMemoryRequest = z.infer<typeof UpdateMemoryRequest>;

export const MemorySearchHit = z.object({
  memory: Memory,
  /** Higher is better. FTS5: -bm25; LIKE fallback: token-overlap ratio. */
  score: z.number(),
});
export type MemorySearchHit = z.infer<typeof MemorySearchHit>;

export const MemorySearchQuery = z.object({
  q: z.string().min(1),
  kinds: z.array(MemoryKind).optional(),
  limit: z.number().int().min(1).max(100).optional(),
  includeArchived: z.boolean().optional(),
});
export type MemorySearchQuery = z.infer<typeof MemorySearchQuery>;

/** Generated markdown profile (settings `memory.profile`). */
export const MemoryProfile = z.object({
  profile: z.string(),
  updatedAt: z.number().nullable(),
  /** New memories since the profile was last regenerated. */
  staleCount: z.number().optional(),
  // ---- appended by the memory module (MK2-API `/api/memory/profile`) ----
  /** Same text as `profile`; the API doc names the field `summary`. */
  summary: z.string().optional(),
  /** Active (non-archived) memories at the time of the read. */
  factCount: z.number().optional(),
  /** "model" when the fast model wrote it, "fallback" for the deterministic digest, "user" when edited by hand. */
  generatedBy: z.enum(["model", "fallback", "user"]).nullable().optional(),
});
export type MemoryProfile = z.infer<typeof MemoryProfile>;

/** Settings keys the memory module owns. */
export const MEMORY_PROFILE_SETTING = "memory.profile" as const;
export const MEMORY_PROFILE_UPDATED_SETTING = "memory.profileUpdatedAt" as const;

// ---------------------------------------------------------------------------
// Appended by the memory module (Wave 2) — routes, extractor + profile wiring.
// ---------------------------------------------------------------------------

/** Settings key holding the running count of memories added since the profile was regenerated. */
export const MEMORY_NEW_SINCE_PROFILE_SETTING = "memory.newSinceProfile" as const;
/** Settings key for the free-form notes the `update_profile_note` tool appends; folded into regeneration. */
export const MEMORY_PROFILE_NOTES_SETTING = "profile.notes" as const;
/** Settings key: epoch ms of the last successful extraction pass. */
export const MEMORY_LAST_EXTRACTED_SETTING = "memory.lastExtractedAt" as const;
/** Settings key: who produced the current profile ("model" | "fallback" | "user"). */
export const MEMORY_PROFILE_GENERATED_BY_SETTING = "memory.profileGeneratedBy" as const;
/** Hard cap on the profile text injected into every turn (MK2-SPEC §6). */
export const MEMORY_PROFILE_MAX_CHARS = 1200;

/** `PUT /api/memory/profile` body. Either field is accepted; `summary` wins when both are present. */
export const UpdateMemoryProfileRequest = z
  .object({
    summary: z.string().max(MEMORY_PROFILE_MAX_CHARS * 4).optional(),
    profile: z.string().max(MEMORY_PROFILE_MAX_CHARS * 4).optional(),
  })
  .refine((v) => v.summary !== undefined || v.profile !== undefined, { message: "summary is required" });
export type UpdateMemoryProfileRequest = z.infer<typeof UpdateMemoryProfileRequest>;

/** `POST /api/memory/:id/pin` body. */
export const PinMemoryRequest = z.object({ pinned: z.boolean() });
export type PinMemoryRequest = z.infer<typeof PinMemoryRequest>;

/** `GET /api/memory/stats`. */
export const MemoryStats = z.object({
  total: z.number(),
  byKind: z.record(z.number()),
  pinned: z.number(),
  lastExtractedAt: z.number().nullable(),
  archived: z.number().optional(),
  profileUpdatedAt: z.number().nullable().optional(),
  newSinceProfile: z.number().optional(),
});
export type MemoryStats = z.infer<typeof MemoryStats>;

/** One candidate fact produced by the extractor (fast model structured output). */
export const ExtractedFact = z.object({
  kind: MemoryKind,
  subject: z.string().min(1).max(200),
  content: z.string().min(1).max(4000),
  confidence: z.number().min(0).max(1),
});
export type ExtractedFact = z.infer<typeof ExtractedFact>;

export const ExtractorOutput = z.object({ facts: z.array(ExtractedFact) });
export type ExtractorOutput = z.infer<typeof ExtractorOutput>;
