/** Job ids are UUIDs because `claude --session-id` requires a valid UUID. */
export const uuid = (): string => crypto.randomUUID();
export const now = (): number => Date.now();
