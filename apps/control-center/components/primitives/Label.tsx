import type { ReactNode } from "react";
import { cn } from "./cn";

/** Small sentence-case label. Renders a <label> when `htmlFor` is set. */
export function Label({
  children,
  htmlFor,
  className,
  as,
  id,
}: {
  children: ReactNode;
  htmlFor?: string;
  className?: string;
  as?: "label" | "span" | "div" | "h1" | "h2" | "h3";
  id?: string;
}) {
  const Tag = as ?? (htmlFor ? "label" : "span");
  return (
    <Tag id={id} htmlFor={Tag === "label" ? htmlFor : undefined} className={cn("label block text-fg-2 first-letter:uppercase", className)}>
      {children}
    </Tag>
  );
}
