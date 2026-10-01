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
});
export type MemoryProfile = z.infer<typeof MemoryProfile>;

/** Settings keys the memory module owns. */
export const MEMORY_PROFILE_SETTING = "memory.profile" as const;
export const MEMORY_PROFILE_UPDATED_SETTING = "memory.profileUpdatedAt" as const;
