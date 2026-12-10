import { cn } from "./cn";

/** Soft placeholder block (static under reduced motion). */
export function Skeleton({ className }: { className?: string }) {
  return <div aria-hidden className={cn("animate-pulse rounded-lg bg-bg-1 motion-reduce:animate-none", className)} />;
}

/** N placeholder rows. `h` is a Tailwind height class. */
export function LoadingRows({ n = 3, h = "h-10" }: { n?: number; h?: string }) {
  return (
    <div role="status" aria-label="Loading" className="flex flex-col gap-2">
      {Array.from({ length: n }).map((_, i) => (
        <Skeleton key={i} className={h} />
      ))}
    </div>
  );
}

/** Ring spinner. */
export function Spinner({ className, label = "Loading" }: { className?: string; label?: string }) {
  return (
    <span
      role="status"
      aria-label={label}
      className={cn(
        "inline-block h-3.5 w-3.5 shrink-0 animate-spin rounded-full border-2 border-[rgb(255_255_255/0.18)] border-t-fg motion-reduce:animate-none",
        className,
      )}
    />
  );
}
