import { setImmediate as nextIO } from "node:timers/promises";
import type { PrismaClient } from "@prisma/client";
import type { FuelDataSource } from "@/lib/data-sources/types";

const { evaluateAlertsForProduct } = vi.hoisted(() => ({
  evaluateAlertsForProduct: vi.fn()
}));

vi.mock("./alerts", () => ({
  evaluateAlertsForProduct
}));

import { ingestLatestSnapshots } from "./ingest";

function createSource(): FuelDataSource {
  return {
    key: "test-source",
    label: "Test Source",
    fetchStations: vi.fn().mockResolvedValue([
      {
        sourceKey: "test-source",
        externalId: "station-1",
        name: "Station One",
        type: "STATION",
        countryCode: "GB",
        addressLine1: "1 Test Street",
        city: "London",
        postcode: "N1",
        latitude: 51.5,
        longitude: -0.1,
        brand: "FuelAware",
        operatorName: "FuelAware",
        metadata: { zone: "A" },
        products: [
          {
            productCode: "e10",
            displayName: "Unleaded",
            category: "PETROL",
            unit: "L",
            currency: "GBP",
            price: 1.459,
            observedAt: new Date("2026-03-20T10:00:00Z"),
            metadata: { source: "test" }
          }
        ]
      }
    ])
  };
}

function createPrismaMock(storeStationHistoryForAll: boolean, favouritedStationIds: string[] = []) {
  return {
    appSettings: {
      findUnique: vi.fn().mockResolvedValue({ storeStationHistoryForAll })
    },
    favourite: {
      findMany: vi.fn().mockResolvedValue(favouritedStationIds.map((stationId) => ({ stationId })))
    },
    station: {
      upsert: vi.fn().mockResolvedValue({ id: "stored-station-1" })
    },
    fuelProduct: {
      upsert: vi.fn().mockResolvedValue({ id: "stored-product-1" })
    },
    priceSnapshot: {
      upsert: vi.fn().mockResolvedValue({})
    }
  } as unknown as PrismaClient;
}

describe("ingestLatestSnapshots", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("keeps the event loop responsive during a large in-process import", async () => {
    const prisma = createPrismaMock(false);
    const source = createSource();
    const [station] = await source.fetchStations();
    vi.mocked(source.fetchStations).mockResolvedValue(
      Array.from({ length: 256 }, (_, index) => ({ ...station, externalId: String(index) }))
    );
    let finished = false;
    const ingest = ingestLatestSnapshots(prisma, { sources: [source] }).then((summary) => {
      finished = true;
      return summary;
    });
    // A real immediate (not a microtask) models other requests reaching
    // the HTTP server while the database adapter performs synchronous work.
    await nextIO();
    expect(finished).toBe(false);
    expect(prisma.station.upsert).toHaveBeenCalled();
    expect(await ingest).toEqual([{ source: source.label, stations: 256, products: 256 }]);
    expect(prisma.station.upsert).toHaveBeenCalledTimes(256);
    expect(prisma.fuelProduct.upsert).toHaveBeenCalledTimes(256);
  });

  it("does not write or evaluate alerts when the only provider fails", async () => {
    const prisma = createPrismaMock(true);
    const source = { ...createSource(), fetchStations: vi.fn().mockRejectedValue(new Error("offline")) };

    await expect(ingestLatestSnapshots(prisma, { sources: [source] })).rejects.toThrow("offline");
    expect(prisma.station.upsert).not.toHaveBeenCalled();
    expect(prisma.fuelProduct.upsert).not.toHaveBeenCalled();
    expect(prisma.priceSnapshot.upsert).not.toHaveBeenCalled();
    expect(evaluateAlertsForProduct).not.toHaveBeenCalled();
  });

  it("can report a provider failure while still ingesting a healthy provider", async () => {
    const prisma = createPrismaMock(true);
    const healthy = createSource();
    const error = new Error("offline");
    const failed = { key: "failed", label: "Failed", fetchStations: vi.fn().mockRejectedValue(error) };
    const onSourceFetchError = vi.fn();

    const summaries = await ingestLatestSnapshots(prisma, { sources: [failed, healthy], onSourceFetchError });

    expect(onSourceFetchError).toHaveBeenCalledWith(failed, error);
    expect(summaries).toEqual([{ source: healthy.label, stations: 1, products: 1 }]);
    expect(prisma.station.upsert).toHaveBeenCalledOnce();
    expect(evaluateAlertsForProduct).toHaveBeenCalledOnce();
  });

  it("skips snapshot storage for stations that are not favourited when the admin override is off", async () => {
    const prisma = createPrismaMock(false);

    await ingestLatestSnapshots(prisma, { sources: [createSource()] });

    expect(prisma.favourite.findMany).toHaveBeenCalledOnce();
    expect(prisma.priceSnapshot.upsert).not.toHaveBeenCalled();
    expect(evaluateAlertsForProduct).not.toHaveBeenCalled();
  });

  it("stores snapshots for favourited stations when the admin override is off", async () => {
    const prisma = createPrismaMock(false, ["stored-station-1"]);

    await ingestLatestSnapshots(prisma, { sources: [createSource()] });

    expect(prisma.priceSnapshot.upsert).toHaveBeenCalledWith({
      where: {
        fuelProductId_observedAt: {
          fuelProductId: "stored-product-1",
          observedAt: new Date("2026-03-20T10:00:00Z")
        }
      },
      update: {
        price: expect.anything(),
        currency: "GBP",
        unit: "L"
      },
      create: {
        fuelProductId: "stored-product-1",
        price: expect.anything(),
        currency: "GBP",
        unit: "L",
        observedAt: new Date("2026-03-20T10:00:00Z")
      }
    });
    expect(evaluateAlertsForProduct).toHaveBeenCalledWith(prisma, "stored-product-1");
  });

  it("stores snapshots for all stations when the admin override is on", async () => {
    const prisma = createPrismaMock(true);

    await ingestLatestSnapshots(prisma, { sources: [createSource()] });

    expect(prisma.favourite.findMany).not.toHaveBeenCalled();
    expect(prisma.priceSnapshot.upsert).toHaveBeenCalledOnce();
    expect(evaluateAlertsForProduct).toHaveBeenCalledWith(prisma, "stored-product-1");
  });
});
