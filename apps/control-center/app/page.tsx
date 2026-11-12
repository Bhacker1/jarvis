"use client";
// MESSAGES — the flagship home screen: iMessage threads, approval queue, audit
// log, contacts and settings (components/messages). It also follows the active
// agent conversation (live only) so the shell's state header shows THINKING /
// ACTING while the agent works.
import { Suspense, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { MAIN_CONVERSATION_ID, agentChannel, type AgentConversation } from "@jarvis/shared";
import { api } from "@/lib/api";
import { useChannelLive } from "@/lib/ws";
import { LoadingRows } from "@/components/primitives";
import { isMessagesTab, MessagesScreen } from "@/components/messages/MessagesScreen";

/** Most recently active conversation, falling back to `main`. */
function pickActive(list: AgentConversation[]): string {
  const sorted = [...list].sort((a, b) => (b.lastMessageAt ?? b.updatedAt) - (a.lastMessageAt ?? a.updatedAt));
  return sorted[0]?.id ?? MAIN_CONVERSATION_ID;
}

/** Keeps the state-header subscription the placeholder page had. */
function useFollowActiveConversation() {
  const [activeId, setActiveId] = useState<string>(MAIN_CONVERSATION_ID);
  useEffect(() => {
    api
      .agentConversations()
      .then((l) => setActiveId(pickActive(l)))
      .catch(() => setActiveId(MAIN_CONVERSATION_ID));
  }, []);
  useChannelLive(agentChannel(activeId));
  // Always follow `main` too: channels (iMessage, Telegram, voice) land there.
  useChannelLive(activeId === MAIN_CONVERSATION_ID ? null : agentChannel(MAIN_CONVERSATION_ID));
}

function WithParams() {
  const params = useSearchParams();
  const text = params.get("text");
  const tab = params.get("tab");
  return <MessagesScreen compose={text} initialTab={isMessagesTab(tab) ? tab : null} />;
}

export default function MessagesPage() {
  useFollowActiveConversation();
  return (
    <Suspense fallback={<LoadingRows n={6} />}>
      <WithParams />
    </Suspense>
  );
}
