"use client";
import { ComingSoon } from "@/components/ComingSoon";

export default function ChatPage() {
  return (
    <ComingSoon
      title="Chat & Voice"
      subtitle="One assistant that routes to every module — by text or voice."
      phase={2}
      features={[
        "A long-lived JARVIS assistant with a toolbelt over every module",
        "“Refactor auth in nexus-saas” → launches a real Claude Code job",
        "Push-to-talk voice in, spoken replies out (Web Speech API)",
        "Persistent conversation history across devices",
      ]}
    />
  );
}
