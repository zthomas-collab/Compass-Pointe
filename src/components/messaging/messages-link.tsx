"use client";

import Link from "next/link";
import { useMessaging } from "./provider";

/** Header link to /messages with the live unread count. */
export function MessagesLink({ className }: { className: string }) {
  const unread = useMessaging((s) => s.unreadTotal, 0);
  return (
    <Link href="/messages" className={className}>
      Messages
      {unread > 0 && (
        <span className="ml-1.5 inline-flex min-w-5 items-center justify-center rounded-full bg-gold px-1.5 text-xs font-bold text-ink">
          {unread > 99 ? "99+" : unread}
          <span className="sr-only"> unread</span>
        </span>
      )}
    </Link>
  );
}
