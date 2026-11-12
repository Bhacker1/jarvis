"use client";
// /pulse moved into /activity. Static export has no server redirects, so this
// page redirects on the client (router.replace) with a meta-refresh and a plain
// link as fallbacks.
import { useEffect } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";

export default function PulseRedirect() {
  const router = useRouter();
  useEffect(() => {
    router.replace("/activity/");
  }, [router]);
  return (
    <div className="mx-auto max-w-3xl border-y border-rule py-3">
      <meta httpEquiv="refresh" content="0; url=/activity/" />
      <p className="text-[13px] text-fg-2">
        Pulse is now part of{" "}
        <Link href="/activity/" className="text-fg underline underline-offset-2 hover:text-signal">
          Activity
        </Link>
        .
      </p>
    </div>
  );
}
