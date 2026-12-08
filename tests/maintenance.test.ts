import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { Driver, Tx } from "@/server/db";
import { runIn } from "@/server/db/context";
import { runMaintenance, startMaintenanceSchedule } from "@/server/maintenance";
import { startDirectConversation } from "@/server/modules/messaging";
import { LocalObjectStore } from "@/server/storage";
import { freshDb } from "./helpers/db";
import { makeOrg, makeUser } from "./helpers/fixtures";

/** In-app housekeeping (src/server/maintenance.ts). */

let db: Driver;
let store: LocalObjectStore;
let conv: string;
let uploader: string;
const sys = <T>(fn: (tx: Tx) => Promise<T>) => runIn(db, { kind: "system" }, fn);

/** Pending (unsent) uploads with a given age, bytes included. */
async function pending(n: number, hoursOld: number): Promise<string[]> {
  const keys: string[] = [];
  for (let i = 0; i < n; i++) {
    const key = `message-files/${randomUUID()}.pdf`;
    await store.put(key, Buffer.from("%PDF-1.4\n%%EOF"));
    keys.push(key);
  }
  await sys((tx) => tx.query(
    `INSERT INTO message_attachments (conversation_id, uploaded_by, storage_key, content_type, byte_size, file_name, sha256, scan_status, created_at)
     SELECT $1, $2, k, 'application/pdf', 14, 'f.pdf', repeat('a', 64), 'CLEAN', now() - make_interval(hours => $4)
       FROM unnest($3::text[]) AS k`, [conv, uploader, keys, hoursOld]));
  return keys;
}

beforeAll(async () => {
  db = await freshDb();
  store = new LocalObjectStore(mkdtempSync(path.join(tmpdir(), "ics-maint-")));
  uploader = await makeUser(db, "maint-a@example.test");
  const other = await makeUser(db, "maint-b@example.test");
  await makeOrg(db, { name: "Maint A", orgType: "VENDOR", members: [{ userId: uploader, role: "EDITOR" }] });
  const b = await makeOrg(db, { name: "Maint B", orgType: "VENDOR", members: [{ userId: other, role: "EDITOR" }] });
  conv = (await startDirectConversation(db, uploader, { toOrgId: b })).conversationId;
});
afterAll(async () => db?.close());

describe("maintenance", () => {
  it("purges expired unsent uploads across batches and keeps fresh ones", async () => {
    const old = await pending(503, 30); // more than one batch of 500
    const fresh = await pending(2, 1);
    expect(await runMaintenance(db, store)).toEqual({ purgedAttachments: 503 });
    expect(await store.get(old[0])).toBeNull();
    expect(await store.get(old[502])).toBeNull();
    expect(await store.get(fresh[0])).not.toBeNull();
    expect(await runMaintenance(db, store)).toEqual({ purgedAttachments: 0 });
  });

  it("the schedule runs after its delay, then every interval, never overlapping, and stops", async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      let release: () => void = () => undefined;
      const lines: string[] = [];
      const s = startMaintenanceSchedule({
        getDriver: async () => { calls++; await new Promise<void>((r) => { release = r; }); return db; },
        getStore: () => store,
        firstRunDelayMs: 1000,
        intervalMs: 5000,
        log: (l) => lines.push(l),
      });
      expect(startMaintenanceSchedule({ getDriver: async () => db, getStore: () => store })).toBe(s); // once per process
      await vi.advanceTimersByTimeAsync(999);
      expect(calls).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(calls).toBe(1);
      await vi.advanceTimersByTimeAsync(5000); // first run still in progress: skipped
      expect(calls).toBe(1);
      release();
      await vi.advanceTimersByTimeAsync(5000);
      expect(calls).toBe(2);
      release();
      s.stop();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(calls).toBe(2);
      expect(lines.filter((l) => l.includes('"error"'))).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});
