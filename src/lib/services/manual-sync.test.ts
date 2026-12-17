import { startManualSync } from "./manual-sync";

const { appSettings, getDataSourcesByKeys, ingestLatestSnapshots } = vi.hoisted(() => ({
  appSettings: { findUnique: vi.fn(), upsert: vi.fn() },
  getDataSourcesByKeys: vi.fn(),
  ingestLatestSnapshots: vi.fn()
}));

vi.mock("@/lib/prisma", () => ({ prisma: { appSettings } }));
vi.mock("@/lib/data-sources", () => ({ getDataSourcesByKeys }));
vi.mock("./ingest", () => ({ ingestLatestSnapshots }));
vi.mock("./settings", () => ({ getSettings: async () => ({ enabledProviderKeys: ["uk-gov", "fr-open-data"] }) }));
vi.mock("./sync-lock", () => ({
  runExclusiveSync: async (_owner: string, task: () => Promise<void>) => {
    await task();
    return true;
  }
}));

it("reports a provider outage without discarding the other provider's result", async () => {
  const uk = { key: "uk-gov", label: "UK Fuel Finder" };
  const france = { key: "fr-open-data", label: "France Prix des carburants" };
  const summary = [{ source: france.label, stations: 3, products: 5 }];
  let state = {};
  appSettings.findUnique.mockImplementation(async () => state);
  appSettings.upsert.mockImplementation(async ({ update }) => { state = { ...state, ...update }; });
  getDataSourcesByKeys.mockReturnValue([uk, france]);
  ingestLatestSnapshots.mockImplementation(async (_db, options) => {
    options.onSourceFetchError(uk, new Error("offline"));
    return summary;
  });

  await expect(startManualSync()).resolves.toMatchObject({
    status: "FAILED",
    progress: 100,
    message: "Could not refresh UK Fuel Finder. Last saved prices were kept for failed providers.",
    summary
  });
});
