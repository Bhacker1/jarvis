import { z } from "zod";

export const Project = z.object({
  id: z.string(),
  name: z.string(),
  path: z.string(),
  defaultBranch: z.string().nullable().optional(),
  remote: z.string().nullable().optional(),
  registered: z.boolean(),
  lastScannedAt: z.number().nullable().optional(),
});
export type Project = z.infer<typeof Project>;

export const Task = z.object({
  id: z.string(),
  title: z.string(),
  notes: z.string().nullable().optional(),
  status: z.enum(["todo", "doing", "done"]),
  priority: z.number().nullable().optional(),
  dueAt: z.number().nullable().optional(),
  source: z.string().nullable().optional(),
  createdAt: z.number(),
  completedAt: z.number().nullable().optional(),
});
export type Task = z.infer<typeof Task>;
