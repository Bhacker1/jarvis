import { z } from "zod";

export const ChatRole = z.enum(["user", "assistant"]);
export type ChatRole = z.infer<typeof ChatRole>;

export const ChatMessageContent = z.object({
  text: z.string().optional(),
  tools: z.array(z.object({ name: z.string(), input: z.any().optional() })).optional(),
});
export type ChatMessageContent = z.infer<typeof ChatMessageContent>;

export const ChatMessage = z.object({
  id: z.number(),
  sessionId: z.string(),
  role: ChatRole,
  content: ChatMessageContent,
  createdAt: z.number(),
});
export type ChatMessage = z.infer<typeof ChatMessage>;

export const ChatSession = z.object({
  id: z.string(),
  title: z.string().nullable().optional(),
  createdAt: z.number(),
});
export type ChatSession = z.infer<typeof ChatSession>;

/** WS channel key for a chat session's live stream. */
export const chatChannel = (sessionId: string) => `chat:${sessionId}`;
