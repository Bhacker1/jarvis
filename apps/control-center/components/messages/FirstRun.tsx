"use client";
// First-run empty state: the three setup steps from docs/IMESSAGE.md §1,
// each ticked from live /status data.
import Link from "next/link";
import type { IMessageStatus } from "@/lib/api";
import { Tag } from "@/components/primitives";

export function FirstRun({ status, contacts }: { status: IMessageStatus | null; contacts: number }) {
  const mac = status ? status.fullDiskAccess.ok && status.messagesRunning === true : null;
  const owner = status ? status.ownerHandlesConfigured > 0 && status.inbound : null;
  const on = status ? status.enabled && contacts > 0 : null;
  const steps = [
    {
      n: 1,
      done: mac,
      title: "Prepare the Mac",
      body: "Run the daemon on the Mac signed in to Messages and keep Messages open. Allow “JARVIS wants to control Messages” on the first send (System Settings → Privacy & Security → Automation). Grant Full Disk Access to the process running the daemon, then restart it.",
    },
    {
      n: 2,
      done: owner,
      title: "Set your own handles and turn on inbound",
      body: "In Connectors → Channels → iMessage set your own number or Apple ID (extra ones go in Settings → Owner handles), then set inbound on. Only owner handles can command JARVIS.",
      link: { href: "/connectors", label: "Open Connectors" },
    },
    {
      n: 3,
      done: on,
      title: "Add contacts, then enable iMessage",
      body: "Add the people JARVIS may answer under Contacts and choose auto, draft or ignore for each. Anyone not listed is ignored. Then release the kill switch in the strip above.",
    },
  ];
  return (
    <div className="border-b border-rule px-3 py-4">
      <p className="label text-fg-3">Set up iMessage</p>
      <p className="mt-1 text-[13px] text-fg-2">Three steps before JARVIS can read and answer texts.</p>
      <ol className="mt-3 flex flex-col">
        {steps.map((s) => (
          <li key={s.n} className="flex min-w-0 gap-3 border-t border-rule py-3">
            <span className="mono w-5 shrink-0 text-[13px] text-fg-3">{s.n}</span>
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="text-[13px] font-medium text-fg">{s.title}</span>
                {s.done === true ? <Tag tone="muted">DONE</Tag> : s.done === false ? <Tag tone="strong">TO DO</Tag> : null}
              </div>
              <p className="mt-1 break-words text-[13px] text-fg-2">{s.body}</p>
              {s.link && (
                <Link href={s.link.href} className="label mt-1 inline-block text-fg-2 underline underline-offset-2 hover:text-fg">
                  {s.link.label}
                </Link>
              )}
            </div>
          </li>
        ))}
      </ol>
    </div>
  );
}
