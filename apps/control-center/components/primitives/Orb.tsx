import { cn } from "./cn";

export type OrbPhase = "idle" | "listening" | "thinking" | "acting" | "waiting" | "offline";

/** JARVIS as a lit glass bead; also the status light (see .orb in globals.css). */
export function Orb({ phase = "idle", size = 28, className }: { phase?: OrbPhase; size?: number; className?: string }) {
  return <span aria-hidden data-phase={phase} className={cn("orb", className)} style={{ width: size, height: size }} />;
}
