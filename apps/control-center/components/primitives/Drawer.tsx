"use client";
import { useEffect, useId, useRef, type ReactNode } from "react";
import { X } from "lucide-react";
import { cn } from "./cn";
import { useFocusTrap } from "./useFocusTrap";

/** Modal side panel (right on desktop, bottom sheet on phones). Focus is trapped,
 *  Escape closes, focus returns to the opener. No blur, no shadow: a 1px rule. */
export function Drawer({
  open,
  onClose,
  title,
  subtitle,
  children,
  footer,
  wide,
}: {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  subtitle?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  wide?: boolean;
}) {
  const panel = useRef<HTMLElement>(null);
  const titleId = useId();
  useFocusTrap(panel, open, onClose);

  useEffect(() => {
    if (!open) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prev;
    };
  }, [open]);

  if (!open) return null;
  return (
    <>
      <div aria-hidden className="enter-fade fixed inset-0 z-40 bg-black/55 backdrop-blur-[2px]" onClick={onClose} />
      <aside
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className={cn(
          "glass-solid enter-pop fixed z-50 flex min-w-0 flex-col overflow-hidden",
          "inset-x-0 bottom-0 max-h-[92dvh] rounded-t-3xl",
          "md:inset-y-3 md:left-auto md:right-3 md:max-h-none md:w-full md:rounded-3xl",
          wide ? "md:max-w-[720px]" : "md:max-w-[520px]",
        )}
      >
        <header className="flex items-start justify-between gap-3 border-b border-rule px-5 py-4">
          <div className="min-w-0">
            <h2 id={titleId} className="truncate text-[15px] font-semibold text-fg">
              {title}
            </h2>
            {subtitle && <div className="mt-0.5 text-[13px] text-fg-2">{subtitle}</div>}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="grid h-8 w-8 shrink-0 place-items-center rounded-full text-fg-2 transition-state hover:bg-bg-2 hover:text-fg"
          >
            <X size={16} strokeWidth={1.5} />
          </button>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">{children}</div>
        {footer && <footer className="safe-bottom border-t border-rule px-5 py-3">{footer}</footer>}
      </aside>
    </>
  );
}
