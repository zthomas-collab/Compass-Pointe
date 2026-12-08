"use client";

import { createContext, useContext, useEffect, useState, useSyncExternalStore } from "react";
import { MessagingStore, type MessagingState } from "./store";

const Ctx = createContext<MessagingStore | null>(null);

/** Mounted once in the root layout for people who can message. One store and one live connection per tab. */
export function MessagingProvider({ me, children }: { me: { userId: string; name: string }; children: React.ReactNode }) {
  const [store] = useState(() => new MessagingStore(me));
  useEffect(() => {
    store.start();
    return () => store.stop();
  }, [store]);
  return <Ctx.Provider value={store}>{children}</Ctx.Provider>;
}

/** The store, or null outside the provider (signed out, or not in a nonprofit or vendor organization). */
export function useMessagingStore(): MessagingStore | null {
  return useContext(Ctx);
}

const noop = () => () => undefined;

/** A slice of the messaging state. Return stable values (state fields), not new objects, from the selector. */
export function useMessaging<T>(select: (s: MessagingState) => T, fallback: T): T {
  const store = useContext(Ctx);
  return useSyncExternalStore(
    store ? store.subscribe : noop,
    () => (store ? select(store.getSnapshot()) : fallback),
    () => fallback,
  );
}
