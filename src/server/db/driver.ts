import type { PGlite } from "@electric-sql/pglite";
import type { Pool } from "pg";

/** Stops a LISTEN started with Driver.listen. */
export type Unlisten = () => Promise<void>;

/** Minimal query surface shared by the PGlite (dev/test) and node-postgres (production) drivers. */
export interface Tx {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
}

export interface Driver {
  readonly kind: "pglite" | "postgres";
  exec(sql: string): Promise<void>;
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  /**
   * Receives NOTIFY payloads on a channel (delivered after the notifying transaction commits). Used by the real-time
   * hub. On PostgreSQL this holds one dedicated connection outside the pool and reconnects if it drops.
   */
  listen(channel: string, onPayload: (payload: string) => void): Promise<Unlisten>;
  close(): Promise<void>;
}

const CHANNEL_RE = /^[a-z_][a-z0-9_]{0,62}$/;

export function pgliteDriver(pg: PGlite): Driver {
  return {
    kind: "pglite",
    async exec(sql) {
      await pg.exec(sql);
    },
    async transaction(fn) {
      return pg.transaction(async (t) =>
        fn({
          async query<T>(sql: string, params: unknown[] = []) {
            const r = await t.query<T>(sql, params);
            return r.rows;
          },
        }),
      );
    },
    async listen(channel, onPayload) {
      if (!CHANNEL_RE.test(channel)) throw new Error("invalid channel");
      const stop = await pg.listen(channel, onPayload);
      return async () => stop();
    },
    async close() {
      await pg.close();
    },
  };
}

export function postgresDriver(pool: Pool): Driver {
  return {
    kind: "postgres",
    async exec(sql) {
      await pool.query(sql);
    },
    async transaction(fn) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await fn({
          async query<T>(sql: string, params: unknown[] = []) {
            const r = await client.query(sql, params);
            return r.rows as T[];
          },
        });
        await client.query("COMMIT");
        return result;
      } catch (err) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },
    async listen(channel, onPayload) {
      if (!CHANNEL_RE.test(channel)) throw new Error("invalid channel");
      const { Client } = await import("pg");
      let client: import("pg").Client | null = null;
      let stopped = false;
      let delay = 500;
      let timer: ReturnType<typeof setTimeout> | null = null;
      // A dropped connection, or a failed attempt to re-establish one, schedules the next attempt with backoff until
      // stopped. Events sent while disconnected are lost; browsers resync when their stream reconnects.
      const retry = () => {
        if (stopped || timer) return;
        timer = setTimeout(() => {
          timer = null;
          void connect().catch(() => retry());
        }, delay);
        timer.unref?.();
        delay = Math.min(delay * 2, 30_000);
      };
      const connect = async (): Promise<void> => {
        if (stopped) return;
        const c = new Client(pool.options);
        c.on("notification", (n) => {
          if (n.channel === channel && n.payload) onPayload(n.payload);
        });
        c.on("error", () => {
          c.end().catch(() => undefined);
          if (client !== c) return; // a failed attempt: its connect() rejects and the caller retries
          client = null;
          retry();
        });
        try {
          await c.connect();
          await c.query(`LISTEN ${channel}`);
        } catch (err) {
          c.end().catch(() => undefined);
          throw err;
        }
        if (stopped) {
          await c.end().catch(() => undefined);
          return;
        }
        client = c;
        delay = 500;
      };
      await connect();
      return async () => {
        stopped = true;
        if (timer) clearTimeout(timer);
        await client?.end().catch(() => undefined);
      };
    },
    async close() {
      await pool.end();
    },
  };
}
