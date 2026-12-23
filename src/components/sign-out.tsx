"use client";

import { useEffect } from "react";
import { COUNTER_CACHE, readQueue } from "@/lib/offline-queue";

/** Sign out, after a warning when this person has checkouts on this device that were never sent. */
export function SignOutForm({ action, userId, className, children }: {
  action: () => Promise<void>; userId: string; className: string; children: React.ReactNode;
}) {
  return (
    <form action={action} onSubmit={(e) => {
      if (!navigator.onLine) {
        e.preventDefault();
        window.alert("You're offline. Sign out when you have a connection.");
        return;
      }
      const n = readQueue(localStorage).filter((q) => q.userId === userId).length;
      if (n && !window.confirm(`${n} ${n === 1 ? "checkout has" : "checkouts have"} not been sent yet. ${n === 1 ? "It stays" : "They stay"} on this device and can only be sent after you sign in here again. Sign out anyway?`)) {
        e.preventDefault();
      }
    }}>
      <button type="submit" className={className}>{children}</button>
    </form>
  );
}

/** Rendered when nobody is signed in: removes the counter kept for offline use, which shows an organization's stock. */
export function ForgetCounter() {
  useEffect(() => {
    if ("caches" in window) void caches.delete(COUNTER_CACHE).catch(() => {});
    // The worker may still be storing the page: it has to drop that too.
    void navigator.serviceWorker?.getRegistration("/dashboard/").then((r) => r?.active?.postMessage({ type: "forget" })).catch(() => {});
  }, []);
  return null;
}
