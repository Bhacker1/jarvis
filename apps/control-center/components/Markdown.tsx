"use client";
import React, { useMemo } from "react";
import { parseMarkdown, type Block, type Inline } from "@/lib/markdown";
import { cn } from "./ui";

/** Renders light markdown as React elements from a parsed tree — never raw HTML. */
export function Markdown({ text, className }: { text: string; className?: string }) {
  const blocks = useMemo(() => parseMarkdown(text), [text]);
  return <div className={cn("md", className)}>{blocks.map((b, i) => renderBlock(b, i))}</div>;
}

function renderBlock(b: Block, key: number): React.ReactNode {
  switch (b.type) {
    case "paragraph":
      return (
        <p key={key} className="my-1.5 leading-relaxed first:mt-0 last:mb-0">
          {renderInline(b.children)}
        </p>
      );
    case "heading": {
      const cls =
        b.level <= 1
          ? "text-lg font-semibold text-white"
          : b.level === 2
            ? "text-base font-semibold text-white"
            : "text-sm font-semibold text-zinc-100";
      const Tag = (`h${Math.min(6, b.level + 2)}` as unknown) as "h3";
      return (
        <Tag key={key} className={cn("mt-3 mb-1 first:mt-0", cls)}>
          {renderInline(b.children)}
        </Tag>
      );
    }
    case "code":
      return (
        <pre
          key={key}
          className="mono my-2 max-w-full overflow-x-auto rounded-lg border border-white/10 bg-black/40 px-3 py-2 text-[12px] leading-relaxed text-zinc-200"
        >
          {b.lang && <span className="mb-1 block text-[10px] uppercase tracking-wider text-zinc-500">{b.lang}</span>}
          <code>{b.text}</code>
        </pre>
      );
    case "list": {
      const Tag = b.ordered ? "ol" : "ul";
      return (
        <Tag
          key={key}
          start={b.ordered ? b.start : undefined}
          className={cn("my-1.5 ml-5 space-y-0.5", b.ordered ? "list-decimal" : "list-disc")}
        >
          {b.items.map((it, i) => (
            <li key={i} className="leading-relaxed">
              {renderInline(it)}
            </li>
          ))}
        </Tag>
      );
    }
    case "quote":
      return (
        <blockquote key={key} className="my-2 border-l-2 border-indigo-400/50 pl-3 text-zinc-300">
          {b.children.map((c, i) => renderBlock(c, i))}
        </blockquote>
      );
    case "hr":
      return <hr key={key} className="my-3 border-white/10" />;
    default:
      return null;
  }
}

export function renderInline(nodes: Inline[]): React.ReactNode {
  return nodes.map((n, i) => {
    switch (n.type) {
      case "text":
        return <React.Fragment key={i}>{n.text}</React.Fragment>;
      case "br":
        return <br key={i} />;
      case "code":
        return (
          <code key={i} className="mono rounded bg-white/10 px-1 py-0.5 text-[0.85em] text-indigo-100">
            {n.text}
          </code>
        );
      case "strong":
        return (
          <strong key={i} className="font-semibold text-white">
            {renderInline(n.children)}
          </strong>
        );
      case "em":
        return <em key={i}>{renderInline(n.children)}</em>;
      case "del":
        return (
          <del key={i} className="text-zinc-400">
            {renderInline(n.children)}
          </del>
        );
      case "link": {
        const external = /^https?:/i.test(n.href);
        return (
          <a
            key={i}
            href={n.href}
            target={external ? "_blank" : undefined}
            rel={external ? "noreferrer noopener" : undefined}
            className="text-indigo-300 underline decoration-indigo-400/40 underline-offset-2 hover:text-indigo-200"
          >
            {renderInline(n.children)}
          </a>
        );
      }
      default:
        return null;
    }
  });
}
