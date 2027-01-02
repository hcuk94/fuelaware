export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { ensureAutomaticSyncScheduler } = await import("@/lib/services/auto-sync");
    ensureAutomaticSyncScheduler();
  }
}
