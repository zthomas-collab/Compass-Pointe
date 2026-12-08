import type { Driver } from "./db";
import { purgeStaleAttachments } from "./modules/messaging";
import type { ObjectStore } from "./storage";

/**
 * Periodic housekeeping. Runs inside each app server (started from src/instrumentation.ts), because no separate
 * worker is deployed yet; `npm run maintenance` runs the same work once (or with --watch) for cron or a worker.
 * Every task is safe to run on several servers at once: each deletes only rows it actually removed.
 * Set MAINTENANCE_SCHEDULE=off to stop the in-app schedule when an external job runs it instead.
 */

export const MAINTENANCE_INTERVAL_MS = 60 * 60_000;
const FIRST_RUN_DELAY_MS = 60_000;
const BATCH = 500;
const MAX_BATCHES = 20;

export type MaintenanceResult = { purgedAttachments: number };

export async function runMaintenance(driver: Driver, store: ObjectStore): Promise<MaintenanceResult> {
  let purgedAttachments = 0;
  for (let i = 0; i < MAX_BATCHES; i++) {
    const n = await purgeStaleAttachments(driver, store, BATCH);
    purgedAttachments += n;
    if (n < BATCH) break;
  }
  return { purgedAttachments };
}

type Schedule = { stop: () => void };
const g = globalThis as unknown as { __icsMaintenance?: Schedule };

/** Starts the hourly schedule once per process (hot reloads and repeated calls reuse it). */
export function startMaintenanceSchedule(opts: {
  getDriver: () => Promise<Driver>;
  getStore: () => ObjectStore;
  intervalMs?: number;
  firstRunDelayMs?: number;
  log?: (line: string) => void;
}): Schedule {
  if (g.__icsMaintenance) return g.__icsMaintenance;
  const log = opts.log ?? ((line) => console.log(line));
  let running = false;
  const tick = async () => {
    if (running) return; // never overlap a slow run
    running = true;
    try {
      const r = await runMaintenance(await opts.getDriver(), opts.getStore());
      if (r.purgedAttachments) log(JSON.stringify({ level: "info", task: "maintenance", ...r }));
    } catch (err) {
      log(JSON.stringify({ level: "error", task: "maintenance", message: (err as Error).message }));
    } finally {
      running = false;
    }
  };
  const first = setTimeout(() => void tick(), opts.firstRunDelayMs ?? FIRST_RUN_DELAY_MS);
  const every = setInterval(() => void tick(), opts.intervalMs ?? MAINTENANCE_INTERVAL_MS);
  first.unref?.();
  every.unref?.();
  const schedule = {
    stop: () => {
      clearTimeout(first);
      clearInterval(every);
      g.__icsMaintenance = undefined;
    },
  };
  g.__icsMaintenance = schedule;
  return schedule;
}
