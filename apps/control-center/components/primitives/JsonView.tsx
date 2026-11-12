import { cn } from "./cn";

export function toJsonText(value: unknown): string {
  if (value === undefined) return "undefined";
  try {
    return typeof value === "string" ? value : JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

/** Pretty JSON / raw text in a ruled mono scroll box. */
export function JsonView({
  value,
  className,
  maxHeight = "max-h-64",
  label,
}: {
  value: unknown;
  className?: string;
  /** Tailwind max-height class. */
  maxHeight?: string;
  /** Optional mono caption above the block (INPUT / OUTPUT). */
  label?: string;
}) {
  return (
    <div className={cn("min-w-0", className)}>
      {label && <div className="label mb-1 text-fg-3">{label}</div>}
      <pre
        tabIndex={0}
        className={cn(
          "mono overflow-auto whitespace-pre-wrap break-words border border-rule bg-bg px-3 py-2 text-[11px] text-fg-2",
          maxHeight,
        )}
      >
        {toJsonText(value)}
      </pre>
    </div>
  );
}
