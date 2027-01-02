/**
 * Regression for nationwide provider refreshes starving concurrent reads.
 * Always uses synthetic data in a fresh local SQLite database; no provider
 * fetches, network load, production configuration, or user records.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { FuelDataSource, NormalizedStation } from "../src/lib/data-sources/types";

const stationCount = 18_412;
const productCount = 63_577;
const probeIntervalMs = 100;
const maxEventLoopGapMs = 2_000;
const maxReadLatencyMs = 3_000;

function fixture(observedAt: Date, price: number): FuelDataSource {
  const stations: NormalizedStation[] = Array.from({ length: stationCount }, (_, index) => ({
    sourceKey: "uk-gov",
    externalId: `synthetic-${index}`,
    name: `Synthetic station ${index}`,
    type: "STATION",
    countryCode: "GB",
    city: "Synthetic town",
    latitude: 51.5,
    longitude: -0.1,
    products: Array.from({ length: index < 8_341 ? 4 : 3 }, (_, productIndex) => ({
      productCode: `synthetic-product-${productIndex}`,
      displayName: `Synthetic product ${productIndex}`,
      category: "PETROL",
      unit: "L",
      currency: "GBP",
      price,
      observedAt
    }))
  }));
  return {
    key: "uk-gov",
    label: "Synthetic nationwide provider",
    fetchStations: async () => stations
  };
}

async function main() {
  const directory = mkdtempSync(join(tmpdir(), "fuelaware-load-"));
  // Override even an existing DATABASE_URL before importing any application
  // module. The production migration entry point receives only this path.
  process.env.DATABASE_URL = `file:${join(directory, "fixture.db")}`;
  let client: (typeof import("../src/lib/prisma"))["prisma"] | undefined;
  try {
    execFileSync(process.execPath, ["scripts/run-migrations.mjs"], { stdio: "inherit" });
    const { prisma } = await import("../src/lib/prisma");
    client = prisma;
    const { ingestLatestSnapshots } = await import("../src/lib/services/ingest");
    const { getSettings } = await import("../src/lib/services/settings");
    const { searchStations } = await import("../src/lib/services/search");

    // Seed the same realistic starting state efficiently. Fixture creation is
    // not the measured workload: the full hourly refresh below still uses
    // the production ingest function and touches every station and product.
    await getSettings();
    const initialObservedAt = new Date("2026-01-01T00:00:00Z");
    const initialStations = await fixture(initialObservedAt, 1.5).fetchStations();
    const seedStarted = performance.now();
    const seedBatchSize = 100;
    for (let offset = 0; offset < initialStations.length; offset += seedBatchSize) {
      const batch = initialStations.slice(offset, offset + seedBatchSize);
      const stationRows = batch.map(({ products, metadata, ...station }) => ({
        ...station,
        id: `fixture-${station.externalId}`
      }));
      const productRows = batch.flatMap((station) => station.products.map(({ price, observedAt, metadata, ...product }) => ({
        ...product,
        id: `fixture-${station.externalId}-${product.productCode}`,
        stationId: `fixture-${station.externalId}`,
        lastPrice: price,
        lastUpdatedAt: observedAt
      })));
      assert.equal((await prisma.station.createMany({ data: stationRows })).count, stationRows.length);
      assert.equal((await prisma.fuelProduct.createMany({ data: productRows })).count, productRows.length);
    }
    assert.equal(await prisma.station.count(), stationCount);
    assert.equal(await prisma.fuelProduct.count(), productCount);
    assert.equal(await prisma.fuelProduct.count({ where: { lastPrice: 1.5, lastUpdatedAt: initialObservedAt } }), productCount);
    console.log(`Prepared ${stationCount} stations and ${productCount} products in ${Math.round(performance.now() - seedStarted)}ms`);

    // Match real application read operations: homepage totals/settings and
    // the station search service. No externally accessible server is started.
    async function homepageRead() {
      const settings = await getSettings();
      const where = { sourceKey: { in: settings.enabledProviderKeys } };
      assert.equal(await prisma.station.count({ where }), stationCount);
      assert.equal(await prisma.fuelProduct.count({ where: { station: where } }), productCount);
      assert.equal(await prisma.priceSnapshot.count({ where: { fuelProduct: { station: where } } }), 0);
    }
    async function searchRead() {
      const stations = await searchStations({ q: "Synthetic town", latitude: 51.5, longitude: -0.1 });
      assert.equal(stations.length, 20);
      assert(stations.every((station) => station.products.length >= 3));
    }
    // Warm up query compilation before measuring CI scheduling delays.
    await homepageRead();
    await searchRead();

    let running = true;
    let timerCallbacks = 0;
    let maxGap = 0;
    let lastTick = performance.now();
    const eventLoopTimer = setInterval(() => {
      const now = performance.now();
      maxGap = Math.max(maxGap, now - lastTick);
      lastTick = now;
      timerCallbacks++;
    }, 20);

    const readers = [
      { name: "homepage", read: homepageRead, latencies: [] as number[] },
      { name: "search", read: searchRead, latencies: [] as number[] }
    ];
    // Each worker has at most one outstanding read. Measure from the scheduled
    // start rather than actual callback dispatch, so a stalled event loop
    // cannot make request latency appear healthy.
    async function probe(reader: typeof readers[number]) {
      while (running) {
        const scheduledAt = performance.now() + probeIntervalMs;
        await delay(probeIntervalMs);
        if (!running) break;
        await reader.read();
        if (running) reader.latencies.push(performance.now() - scheduledAt);
      }
    }
    const probes = readers.map((reader) => probe(reader));
    // Observe rejections immediately while waiting for the import, then
    // propagate them after it finishes and all probes are cleaned up.
    const probeResults = Promise.allSettled(probes);
    const started = performance.now();
    let elapsed = 0;
    try {
      const refreshedSource = fixture(new Date("2026-01-01T01:00:00Z"), 1.6);
      const summary = await ingestLatestSnapshots(prisma, { sources: [refreshedSource] });
      assert.deepEqual(summary, [{ source: refreshedSource.label, stations: stationCount, products: productCount }]);
    } finally {
      running = false;
      elapsed = performance.now() - started;
      maxGap = Math.max(maxGap, performance.now() - lastTick);
      clearInterval(eventLoopTimer);
      await probeResults;
    }
    for (const result of await probeResults) {
      if (result.status === "rejected") throw result.reason;
    }

    const metrics = readers.map(({ name, latencies }) => {
      const sorted = latencies.slice().sort((a, b) => a - b);
      return { name, completedDuringImport: sorted.length, p95Ms: Math.round(sorted[Math.ceil(sorted.length * 0.95) - 1] ?? 0), maxMs: Math.round(sorted.at(-1) ?? 0) };
    });
    console.log(JSON.stringify({
      fixture: { stations: stationCount, products: productCount },
      refreshDurationMs: Math.round(elapsed), timerCallbacks, maxEventLoopGapMs: Math.round(maxGap), reads: metrics
    }, null, 2));
    assert(timerCallbacks > 0, "No event-loop timer callbacks completed during import");
    assert(maxGap <= maxEventLoopGapMs, `Event loop stalled for ${Math.round(maxGap)}ms (limit ${maxEventLoopGapMs}ms)`);
    for (const metric of metrics) {
      assert(metric.completedDuringImport >= 3, `${metric.name}: fewer than three reads completed during import`);
      assert(metric.maxMs <= maxReadLatencyMs, `${metric.name}: read latency ${metric.maxMs}ms exceeded ${maxReadLatencyMs}ms`);
    }

    // A responsive import must still persist every station/product update.
    assert.equal(await prisma.station.count(), stationCount);
    assert.equal(await prisma.fuelProduct.count(), productCount);
    assert.equal(await prisma.fuelProduct.count({ where: { lastPrice: 1.6, lastUpdatedAt: new Date("2026-01-01T01:00:00Z") } }), productCount);
    assert.equal(await prisma.priceSnapshot.count(), 0);
  } finally {
    await client?.$disconnect();
    rmSync(directory, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
