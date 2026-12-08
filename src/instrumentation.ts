/** Runs once when a Next.js server starts. Starts in-app housekeeping (see src/server/maintenance.ts). */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  if ((process.env.MAINTENANCE_SCHEDULE ?? "").toLowerCase() === "off") return;
  const [{ startMaintenanceSchedule }, { getDriver }, { getObjectStore }] = await Promise.all([
    import("./server/maintenance"),
    import("./server/db"),
    import("./server/storage"),
  ]);
  startMaintenanceSchedule({ getDriver, getStore: getObjectStore });
}
