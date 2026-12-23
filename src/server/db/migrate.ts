import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Driver } from "./driver";
import { syncZipCounty } from "../modules/zipcounty";

const MIGRATION_LOCK = 261_223;

export const MIGRATIONS_DIR = path.join(/* turbopackIgnore: true */ process.cwd(), "db", "migrations");

/**
 * Applies pending SQL migrations in filename order, each in its own transaction. Safe when several servers start at
 * once: the lock lets one create the table, and each file's name is recorded first, so a second server waits for the
 * first to finish that file and then finds it already applied.
 */
export async function migrate(driver: Driver, dir = MIGRATIONS_DIR): Promise<string[]> {
  await driver.exec(`BEGIN; SELECT pg_advisory_xact_lock(${MIGRATION_LOCK});
    CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());
    COMMIT;`);
  const readApplied = async () => new Set(
    (await driver.transaction((tx) => tx.query<{ name: string }>("SELECT name FROM schema_migrations"))).map(
      (r) => r.name,
    ),
  );
  const applied = await readApplied();
  const files = readdirSync(/* turbopackIgnore: true */ dir)
    .filter((f) => /^\d{4}_.+\.sql$/.test(f))
    .sort();
  const ran: string[] = [];
  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = readFileSync(/* turbopackIgnore: true */ path.join(dir, file), "utf8");
    // Multi-statement SQL runs via exec; wrap in explicit transaction for atomicity.
    try {
      await driver.exec(
        `BEGIN;\nINSERT INTO schema_migrations (name) VALUES ('${file.replace(/'/g, "''")}');\n${sql}\nCOMMIT;`,
      );
    } catch (err) {
      await driver.exec("ROLLBACK").catch(() => undefined);
      if ((await readApplied()).has(file)) continue; // another server got there first
      throw new Error(`Migration ${file} failed: ${(err as Error).message}`);
    }
    ran.push(file);
  }
  // Static reference data shipped with the code (loaded only for the real migrations directory; no-op when unchanged).
  if (dir === MIGRATIONS_DIR) await syncZipCounty(driver);
  return ran;
}
