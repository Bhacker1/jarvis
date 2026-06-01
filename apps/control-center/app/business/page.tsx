"use client";
import { ComingSoon } from "@/components/ComingSoon";

export default function BusinessPage() {
  return (
    <ComingSoon
      title="Business"
      subtitle="CRM, client outreach, and scheduling — powered by your Gmail & Calendar."
      phase={3}
      features={[
        "Contacts & a deal pipeline (lead → contacted → proposal → won)",
        "AI-drafted client emails sent through your Gmail",
        "Calendar scheduling and follow-up reminders",
        "Daily briefing that pulls deals, email, and calendar together",
      ]}
    />
  );
}
