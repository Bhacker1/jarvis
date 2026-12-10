import { z } from "zod";
import { JobEvent } from "./jobs";

/** Messages the browser/PWA sends to the daemon over /ws. */
export const ClientMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("subscribe"), jobId: z.string(), after: z.number().optional() }),
  z.object({ type: z.literal("unsubscribe"), jobId: z.string() }),
  z.object({ type: z.literal("subscribe_global") }),
  z.object({ type: z.literal("job_input"), jobId: z.string(), text: z.string() }),
  z.object({ type: z.literal("ping") }),
]);
export type ClientMessage = z.infer<typeof ClientMessage>;

export const GlobalEvent = z.object({
  kind: z.string(), // e.g. "job_created" | "job_status" | "job_progress" | "memory_warning"
  data: z.any(),
  at: z.number(),
});
export type GlobalEvent = z.infer<typeof GlobalEvent>;

/** Messages the daemon pushes to clients. */
export const ServerMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("job_event"), event: JobEvent }),
  z.object({ type: z.literal("global"), event: GlobalEvent }),
  z.object({ type: z.literal("pong") }),
  z.object({ type: z.literal("error"), message: z.string() }),
]);
export type ServerMessage = z.infer<typeof ServerMessage>;
