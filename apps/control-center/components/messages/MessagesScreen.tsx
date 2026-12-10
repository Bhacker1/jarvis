"use client";
// MESSAGES home screen: iMessage status strip + THREADS · QUEUE · SENT LOG ·
// CONTACTS · SETTINGS. Live: WS "imessage" and "approval" events refetch the
// affected data. The page itself never scrolls; each pane does.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Approval } from "@jarvis/shared";
import { api, imessageApi } from "@/lib/api";
import { useIMessageEvents } from "@/lib/ws";
import { buildQueue, IMESSAGE_APPROVAL_TOOLS } from "@/lib/imessage";
import { TabPanel, Tabs } from "@/components/primitives";
import { ContactsView } from "./ContactsView";
import { QueueView } from "./QueueView";
import { SentLogView } from "./SentLogView";
import { SettingsView } from "./SettingsView";
import { StatusStrip } from "./StatusStrip";
import { ThreadsView, type ThreadSelection } from "./ThreadsView";
import { useLoad } from "./shared";

export type MessagesTab = "threads" | "queue" | "log" | "contacts" | "settings";
const TABS: MessagesTab[] = ["threads", "queue", "log", "contacts", "settings"];
export function isMessagesTab(v: string | null | undefined): v is MessagesTab {
  return !!v && (TABS as string[]).includes(v);
}

export function MessagesScreen({ compose, initialTab }: { compose?: string | null; initialTab?: MessagesTab | null }) {
  const [tab, setTab] = useState<MessagesTab>(initialTab ?? "threads");
  const [selection, setSelection] = useState<ThreadSelection>(null);
  const [rev, setRev] = useState(0);
  const [announce, setAnnounce] = useState("");

  const status = useLoad(() => imessageApi.status(), []);
  const settings = useLoad(() => imessageApi.settings(), []);
  const contacts = useLoad(() => imessageApi.contacts(), []);
  const threads = useLoad(() => imessageApi.threads(100), []);
  const recentLog = useLoad(() => imessageApi.log({ limit: 500 }), []);
  const allApprovals = useLoad(() => api.approvals(), []);
  const approvals = { data: allApprovals.data?.pending ?? null, error: allApprovals.error, loading: allApprovals.loading };

  // Compose deep link (CommandBar "Text <contact>…" → /?text=<handle>).
  useEffect(() => {
    if (compose) {
      setTab("threads");
      setSelection({ id: compose, compose: true });
    }
  }, [compose]);
  useEffect(() => {
    if (initialTab) setTab(initialTab);
  }, [initialTab]);

  // Debounced refetch: bursts of events (pending → sent → delivered) cost one round.
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const refresh = useCallback(
    (what: { contacts?: boolean; settings?: boolean } = {}) => {
      if (what.contacts) void contacts.reload();
      if (what.settings) void settings.reload();
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => {
        void status.reload();
        void threads.reload();
        void recentLog.reload();
        void allApprovals.reload();
        setRev((r) => r + 1);
      }, 250);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);
  // Health can change outside any event (Messages quit, FDA granted).
  useEffect(() => {
    const id = setInterval(() => void status.reload(), 30_000);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const contactList = contacts.data ?? [];

  // Live region: announce new pending iMessage approvals.
  const seen = useRef<Set<string> | null>(null);
  const announceNew = useCallback(
    (a: Approval) => {
      if (a.status !== "pending" || !IMESSAGE_APPROVAL_TOOLS.includes(a.toolName)) return;
      if (seen.current?.has(a.id)) return;
      seen.current?.add(a.id);
      const inp = (a.input && typeof a.input === "object" ? a.input : {}) as { to?: string; name?: string };
      const who = inp.name || inp.to || "a contact";
      setAnnounce(`New approval ${a.code}: ${a.toolName === "imessage_reply" ? "reply to" : "text to"} ${who}.`);
    },
    [],
  );
  useEffect(() => {
    if (!approvals.data) return;
    if (!seen.current) seen.current = new Set(approvals.data.map((a) => a.id));
    else approvals.data.forEach(announceNew);
  }, [approvals.data, announceNew]);

  useIMessageEvents((m) => {
    if (m.type === "approval") {
      announceNew(m.approval);
      refresh();
    } else {
      refresh();
    }
  });

  const queueCount = useMemo(() => buildQueue(approvals.data ?? [], recentLog.data ?? []).length, [approvals.data, recentLog.data]);
  const pendingApprovals = useMemo(() => (approvals.data ?? []).filter((a) => a.status === "pending" && IMESSAGE_APPROVAL_TOOLS.includes(a.toolName)).length, [approvals.data]);
  const today = status.data?.counts.sentToday ?? null;
  const approvalCodes = useMemo(() => new Map([...(allApprovals.data?.pending ?? []), ...(allApprovals.data?.recent ?? [])].map((a) => [a.id, a.code])), [allApprovals.data]);

  const openCompose = (handle: string) => {
    setTab("threads");
    setSelection({ id: handle, compose: true });
  };

  const panelId = "messages-panel";
  const tabOptions = [
    { value: "threads" as const, label: "Threads" },
    { value: "queue" as const, label: "Queue", count: queueCount },
    { value: "log" as const, label: "Sent log" },
    { value: "contacts" as const, label: "Contacts" },
    { value: "settings" as const, label: "Settings" },
  ];

  return (
    <div
      // One glass panel filling the space the shell leaves: under the phone top bar and
      // above the bottom tabs, or the full height beside the sidebar. The negative bottom
      // margin cancels <main>'s tab-bar padding so the page itself never scrolls.
      className="glass -mb-24 flex h-[calc(100dvh-8.75rem-env(safe-area-inset-top)-env(safe-area-inset-bottom))] min-h-[420px] min-w-0 flex-col overflow-hidden rounded-2xl md:mb-0 md:h-[calc(100dvh-4rem)]"
    >
      <h1 className="sr-only">Messages</h1>
      <p className="sr-only" aria-live="polite" aria-atomic="true">
        {announce}
      </p>

      <StatusStrip
        status={status.data}
        error={status.error}
        loading={status.loading}
        onChanged={() => refresh({ settings: true })}
        pendingApprovals={pendingApprovals}
        sentToday={today}
      />

      <div className="shrink-0 px-3 pt-1">
        <Tabs ariaLabel="Messages sections" value={tab} onChange={setTab} options={tabOptions} idPrefix="messages" panelId={panelId} />
      </div>

      <TabPanel id={panelId} labelledBy={`messages-tab-${tab}`} className="min-h-0 min-w-0 flex-1 overflow-hidden">
        {tab === "threads" && (
          <ThreadsView
            threads={threads.data}
            threadsError={threads.error}
            threadsLoading={threads.loading}
            reloadThreads={() => void threads.reload()}
            contacts={contactList}
            settings={settings.data?.settings ?? null}
            status={status.data}
            rev={rev}
            selection={selection}
            onSelect={setSelection}
            onChanged={() => refresh({ contacts: true })}
            onOpenQueue={() => setTab("queue")}
          />
        )}
        {tab === "queue" && (
          <QueueView
            approvals={approvals.data}
            approvalsError={approvals.error}
            log={recentLog.data}
            logError={recentLog.error}
            loading={approvals.loading || recentLog.loading}
            contacts={contactList}
            settings={settings.data?.settings ?? null}
            active={tab === "queue"}
            onChanged={() => refresh()}
            onRetry={() => refresh()}
          />
        )}
        {tab === "log" && <SentLogView contacts={contactList} rev={rev} approvalCodes={approvalCodes} />}
        {tab === "contacts" && (
          <ContactsView
            contacts={contacts.data}
            error={contacts.error}
            loading={contacts.loading}
            settings={settings.data?.settings ?? null}
            onChanged={() => refresh({ contacts: true })}
            onText={openCompose}
          />
        )}
        {tab === "settings" && (
          <SettingsView
            data={settings.data}
            error={settings.error}
            loading={settings.loading}
            onSaved={(r) => {
              settings.setData(r);
              refresh();
            }}
            onRetry={() => void settings.reload()}
          />
        )}
      </TabPanel>
    </div>
  );
}

