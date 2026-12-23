"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

/** Reloads the page's numbers every 30 seconds while the tab is visible, until switched off. */
export function AutoRefresh() {
  const router = useRouter();
  const [on, setOn] = useState(true);
  useEffect(() => {
    if (!on) return;
    const timer = setInterval(() => { if (document.visibilityState === "visible") router.refresh(); }, 30_000);
    return () => clearInterval(timer);
  }, [on, router]);
  return (
    <label className="flex min-h-11 items-center gap-2 text-sm">
      <input type="checkbox" className="h-5 w-5" checked={on} onChange={(e) => setOn(e.target.checked)} /> Update every 30 seconds
    </label>
  );
}
