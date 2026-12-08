import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A stand-in for pg.Client: each new client takes the next scripted outcome for connect().
const outcomes: ("ok" | "fail")[] = [];
const clients: FakeClient[] = [];
class FakeClient extends EventEmitter {
  ended = false;
  constructor() { super(); clients.push(this); }
  async connect() { if ((outcomes.shift() ?? "ok") === "fail") throw new Error("ECONNREFUSED"); }
  async query() { return { rows: [] }; }
  async end() { this.ended = true; }
}
vi.mock("pg", () => ({ Client: FakeClient }));

const { postgresDriver } = await import("@/server/db/driver");
const pool = { options: {} } as unknown as import("pg").Pool;

describe("postgresDriver.listen reconnection", () => {
  beforeEach(() => { vi.useFakeTimers(); outcomes.length = 0; clients.length = 0; });
  afterEach(() => vi.useRealTimers());

  it("keeps retrying when the database is still down after a dropped connection", async () => {
    const got: string[] = [];
    const stop = await postgresDriver(pool).listen("ics_events", (p) => got.push(p));
    expect(clients).toHaveLength(1);

    outcomes.push("fail", "fail"); // the first two reconnection attempts fail
    clients[0].emit("error", new Error("connection terminated"));
    await vi.advanceTimersByTimeAsync(500);   // attempt 1 fails
    expect(clients).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1000);  // attempt 2 fails
    expect(clients).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(2000);  // attempt 3 succeeds
    expect(clients).toHaveLength(4);

    clients[3].emit("notification", { channel: "ics_events", payload: "hello" });
    expect(got).toEqual(["hello"]);

    // Healthy again: the backoff starts over, and stopping cancels further attempts.
    clients[3].emit("error", new Error("again"));
    await stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(clients).toHaveLength(4);
    expect(clients[3].ended).toBe(true);
  });

  it("rejects when the first connection fails, so the caller can start over", async () => {
    outcomes.push("fail");
    await expect(postgresDriver(pool).listen("ics_events", () => undefined)).rejects.toThrow("ECONNREFUSED");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(clients).toHaveLength(1);
  });
});
