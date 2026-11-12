"use client";
import type { ReactNode } from "react";
import { cn } from "./cn";

export type Column<T> = {
  key: string;
  header: ReactNode;
  render?: (row: T) => ReactNode;
  /** CSS width (e.g. "96px", "20%"). */
  width?: string;
  align?: "left" | "right";
  /** Mono + tabular numerals (IDs, times, numbers). */
  mono?: boolean;
};

/** Ruled data table: mono uppercase header, 1px row rules, hover bg-1,
 *  selected row gets the 2px signal bar. Rows with `onRowClick` are focusable. */
export function Table<T>({
  columns,
  rows,
  rowKey,
  onRowClick,
  selectedKey,
  dense,
  empty,
  caption,
  className,
}: {
  columns: Column<T>[];
  rows: T[];
  rowKey: (row: T) => string;
  onRowClick?: (row: T) => void;
  selectedKey?: string | null;
  dense?: boolean;
  empty?: ReactNode;
  caption?: string;
  className?: string;
}) {
  return (
    <div className={cn("min-w-0 overflow-x-auto", className)}>
      <table className="w-full table-fixed border-collapse text-[13px]">
        {caption && <caption className="sr-only">{caption}</caption>}
        <colgroup>
          {columns.map((c) => (
            <col key={c.key} style={c.width ? { width: c.width } : undefined} />
          ))}
        </colgroup>
        <thead>
          <tr className="border-b border-rule-strong">
            {columns.map((c) => (
              <th
                key={c.key}
                scope="col"
                className={cn("label h-8 px-3 font-normal text-fg-3", c.align === "right" ? "text-right" : "text-left")}
              >
                {c.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 && (
            <tr>
              <td colSpan={columns.length} className="px-3 py-6 text-center text-fg-3">
                {empty ?? "Nothing here."}
              </td>
            </tr>
          )}
          {rows.map((r) => {
            const k = rowKey(r);
            const selected = selectedKey != null && selectedKey === k;
            return (
              <tr
                key={k}
                tabIndex={onRowClick ? 0 : undefined}
                aria-selected={onRowClick ? selected : undefined}
                onClick={onRowClick ? () => onRowClick(r) : undefined}
                onKeyDown={
                  onRowClick
                    ? (e) => {
                        if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
                          e.preventDefault();
                          onRowClick(r);
                        }
                      }
                    : undefined
                }
                className={cn(
                  "border-b border-rule transition-state",
                  dense ? "h-8" : "h-10",
                  onRowClick && "cursor-pointer hover:bg-bg-1",
                  selected && "bg-bg-1",
                )}
              >
                {columns.map((c, i) => (
                  <td
                    key={c.key}
                    className={cn(
                      "relative truncate px-3 align-middle",
                      c.mono && "mono text-[11px] text-fg-2",
                      c.align === "right" && "text-right",
                    )}
                  >
                    {selected && i === 0 && <span aria-hidden className="absolute inset-y-0 left-0 w-0.5 bg-signal" />}
                    {c.render ? c.render(r) : String((r as Record<string, unknown>)[c.key] ?? "")}
                  </td>
                ))}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
