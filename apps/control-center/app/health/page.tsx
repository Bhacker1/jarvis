"use client";
import { ComingSoon } from "@/components/ComingSoon";

export default function HealthPage() {
  return (
    <ComingSoon
      title="Health & Sleep"
      subtitle="Your Apple Health data, trends, and AI recommendations."
      phase={4}
      features={[
        "Drop your Apple Health export.zip — parsed memory-safely (streaming)",
        "Sleep, heart rate, HRV, steps, and recovery trends",
        "AI-generated daily recommendations from your own data",
        "Health context folded into your morning briefing",
      ]}
    />
  );
}
