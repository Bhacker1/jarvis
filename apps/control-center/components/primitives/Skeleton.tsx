import { cn } from "./cn";

/** Flat placeholder block (no rounding; static under reduced motion). */
export function Skeleton({ className }: { className?: string }) {
  return <div aria-hidden className={cn("animate-pulse bg-bg-1 motion-reduce:animate-none", className)} />;
}

/** N ruled placeholder rows. `h` is a Tailwind height class. */
export function LoadingRows({ n = 3, h = "h-10" }: { n?: number; h?: string }) {
  return (
    <div role="status" aria-label="Loading" className="flex flex-col border-t border-rule">
      {Array.from({ length: n }).map((_, i) => (
        <div key={i} className="border-b border-rule py-1">
          <Skeleton className={h} />
        </div>
      ))}
    </div>
  );
}

/** Square spinner (a rotating ruled box). */
export function Spinner({ className, label = "Loading" }: { className?: string; label?: string }) {
  return (
    <span
      role="status"
      aria-label={label}
      className={cn(
        "inline-block h-3 w-3 shrink-0 animate-spin border-2 border-fg-3 border-t-fg motion-reduce:animate-none",
        className,
      )}
    />
  );
}
