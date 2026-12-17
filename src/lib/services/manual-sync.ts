import { prisma } from "@/lib/prisma";
import { getDataSourcesByKeys } from "@/lib/data-sources";
import { ingestLatestSnapshots } from "./ingest";
import { getSettings } from "./settings";
import { getActiveSyncOwner, runExclusiveSync } from "./sync-lock";

type ManualSyncSummaryItem = {
  source: string;
  stations: number;
  products: number;
};

export type ManualSyncState = {
  status: string;
  progress: number;
  message: string | null;
  summary: ManualSyncSummaryItem[];
  startedAt: string | null;
  finishedAt: string | null;
};

function clampProgress(progress: number) {
  return Math.max(0, Math.min(100, Math.round(progress)));
}

function parseSummary(summary: unknown): ManualSyncSummaryItem[] {
  if (!Array.isArray(summary)) {
    return [];
  }

  return summary.flatMap((item) => {
    if (
      !item ||
      typeof item !== "object" ||
      typeof item.source !== "string" ||
      typeof item.stations !== "number" ||
      typeof item.products !== "number"
    ) {
      return [];
    }

    return [
      {
        source: item.source,
        stations: item.stations,
        products: item.products
      }
    ];
  });
}

export async function getManualSyncState(): Promise<ManualSyncState> {
  const settings = await prisma.appSettings.findUnique({
    where: { id: "singleton" }
  });

  return {
    status: settings?.manualSyncStatus ?? "IDLE",
    progress: clampProgress(settings?.manualSyncProgress ?? 0),
    message: settings?.manualSyncMessage ?? null,
    summary: parseSummary(settings?.manualSyncSummary),
    startedAt: settings?.manualSyncStartedAt?.toISOString() ?? null,
    finishedAt: settings?.manualSyncFinishedAt?.toISOString() ?? null
  };
}

async function updateManualSyncState(state: {
  status: string;
  progress: number;
  message: string;
  summary?: ManualSyncSummaryItem[];
  startedAt?: Date | null;
  finishedAt?: Date | null;
}) {
  await prisma.appSettings.upsert({
    where: { id: "singleton" },
    update: {
      manualSyncStatus: state.status,
      manualSyncProgress: clampProgress(state.progress),
      manualSyncMessage: state.message,
      manualSyncSummary: state.summary,
      manualSyncStartedAt: state.startedAt,
      manualSyncFinishedAt: state.finishedAt
    },
    create: {
      id: "singleton",
      manualSyncStatus: state.status,
      manualSyncProgress: clampProgress(state.progress),
      manualSyncMessage: state.message,
      manualSyncSummary: state.summary,
      manualSyncStartedAt: state.startedAt,
      manualSyncFinishedAt: state.finishedAt
    }
  });
}

async function runManualSync() {
  const startedAt = new Date();

  await updateManualSyncState({
    status: "RUNNING",
    progress: 2,
    message: "Starting manual sync.",
    summary: [],
    startedAt,
    finishedAt: null
  });

  const settings = await getSettings();
  const enabledSources = getDataSourcesByKeys(settings.enabledProviderKeys);

  if (enabledSources.length === 0) {
    await updateManualSyncState({
      status: "SUCCEEDED",
      progress: 100,
      message: "Manual sync complete. No providers are enabled.",
      summary: [],
      startedAt,
      finishedAt: new Date()
    });
    return;
  }

  const totalSources = enabledSources.length;
  const sourceWeight = 100 / totalSources;

  try {
    const failedProviders: string[] = [];
    const summary = await ingestLatestSnapshots(prisma, {
      sources: enabledSources,
      onSourceFetchError: (source, error) => {
        console.warn(`Manual sync could not fetch ${source.label}.`, error);
        failedProviders.push(source.label);
      },
      onProgress: async (progress) => {
        if (progress.phase === "fetching") {
          await updateManualSyncState({
            status: "RUNNING",
            progress: progress.sourceIndex * sourceWeight + sourceWeight * 0.08,
            message: `Fetching ${progress.source} data.`,
            startedAt,
            finishedAt: null
          });
          return;
        }

        if (progress.phase === "processing") {
          const sourceOffset = progress.sourceIndex * sourceWeight;
          const stationProgress = progress.stationCount === 0 ? 0.75 : ((progress.stationIndex + 1) / progress.stationCount) * 0.75;
          await updateManualSyncState({
            status: "RUNNING",
            progress: sourceOffset + sourceWeight * 0.15 + stationProgress * sourceWeight,
            message: `Processing ${progress.source} stations (${progress.stationIndex + 1}/${progress.stationCount}).`,
            startedAt,
            finishedAt: null
          });
          return;
        }

        await updateManualSyncState({
          status: "RUNNING",
          progress: (progress.sourceIndex + 1) * sourceWeight,
          message: `Finished ${progress.source}.`,
          startedAt,
          finishedAt: null
        });
      }
    });

    await updateManualSyncState({
      status: failedProviders.length ? "FAILED" : "SUCCEEDED",
      progress: 100,
      message: failedProviders.length
        ? `Could not refresh ${failedProviders.join(", ")}. Last saved prices were kept for failed providers.`
        : "Manual sync complete.",
      summary,
      startedAt,
      finishedAt: new Date()
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown sync error";

    await updateManualSyncState({
      status: "FAILED",
      progress: 100,
      message: `Manual sync failed: ${message}`,
      startedAt,
      finishedAt: new Date()
    });
  }
}

export async function startManualSync() {
  const currentState = await getManualSyncState();
  if (currentState.status === "RUNNING") {
    return currentState;
  }

  const started = await runExclusiveSync("manual", runManualSync);
  if (!started) {
    const owner = getActiveSyncOwner();
    const message =
      owner === "automatic"
        ? "Automatic sync is running. Manual sync will be available again when it finishes."
        : "Another sync is already running.";

    await updateManualSyncState({
      status: "FAILED",
      progress: 100,
      message,
      startedAt: currentState.startedAt ? new Date(currentState.startedAt) : null,
      finishedAt: new Date()
    });
  }

  return getManualSyncState();
}
