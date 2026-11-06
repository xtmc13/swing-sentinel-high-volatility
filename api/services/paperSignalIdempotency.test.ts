import { describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, type Opportunity } from "@contracts/trading";

const settings = {
  ...DEFAULT_SETTINGS,
  autoTrade: true,
  momentumEnabled: true,
  strategyMode: "MOMENTUM" as const,
};

vi.mock("../queries/trading", () => ({
  ensureInitialized: vi.fn(async () => undefined),
  getSettings: vi.fn(async () => settings),
  getOpenPositions: vi.fn(),
  addEvent: vi.fn(async () => undefined),
  assertAffectedRows: vi.fn(),
  settingsFromRow: vi.fn(),
}));

import { createPaperService } from "./paper";

function signal(): Opportunity {
  return {
    id: "momentum-1",
    signalId: "MOMENTUM:persisted-1",
    strategyType: "MOMENTUM",
    symbol: "BTCUSDT",
    side: "LONG",
    status: "READY",
    score: 100,
    regime: "早期放量突破",
    entry: 100,
    stop: 99,
    target: 102.2,
    stopDistancePct: 1,
    rewardRisk: 2.2,
    leverage: 5,
    marginPct: 2,
    riskPct: 0.35,
    reasons: [],
    signalCloseTime: 1,
    signalTime: 1,
    expiryTime: 9_999_999_999_999,
    triggerPrice: 100,
    limitPrice: 100,
    breakoutPrice: 99.9,
    stateVersion: 1,
    sourceGeneration: 1,
    detectorVersion: "test",
    configVersion: "test",
    atr15: 1,
    createdAt: new Date(1).toISOString(),
  };
}

describe("paper signal durability", () => {
  it("rejects an existing momentum signal across service instances before market or order work", async () => {
    const persisted = [{ id: "already-open", signalId: "MOMENTUM:persisted-1" }];
    const db = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => persisted,
            then: (resolve: (value: unknown[]) => unknown) => Promise.resolve([]).then(resolve),
          }),
        }),
      }),
    };
    const market = {
      sourceGeneration: 1,
      getMarketSnapshot: vi.fn(),
      getSymbolMeta: vi.fn(),
      getMarkets: vi.fn(),
      getCandles: vi.fn(),
    };
    const first = createPaperService({ getDb: () => db as never, market: market as never });
    const restarted = createPaperService({ getDb: () => db as never, market: market as never });

    await expect(first.openPaperPosition(signal())).resolves.toMatchObject({ ok: false, reason: expect.stringContaining("已执行") });
    await expect(restarted.openPaperPosition(signal())).resolves.toMatchObject({ ok: false, reason: expect.stringContaining("已执行") });
    expect(market.getMarketSnapshot).not.toHaveBeenCalled();
    expect(market.getMarkets).not.toHaveBeenCalled();
  });

  it("uses only local candles for PAPER portfolio correlation prefetch", async () => {
    const openRow = { id: "existing", symbol: "ETHUSDT" };
    const db = {
      select: () => ({
        from: () => ({
          where: () => Promise.resolve([openRow]),
        }),
      }),
      transaction: async () => ({ ok: false, reason: "相关性预取完成" }),
    };
    const restGetCandles = vi.fn(async () => []);
    const localGetCandles = vi.fn(async () => []);
    const market = {
      sourceGeneration: 1,
      getMarketSnapshot: vi.fn(async (symbol: string) => ({
        source: "MAINNET" as const,
        symbol,
        bid: 99.99,
        ask: 100.01,
        mid: 100,
        markPrice: 100,
        spreadBps: 2,
        bookTime: 1,
        markTime: 1,
        observedAt: 1,
        quality: { valid: true, reasons: [], bookAgeMs: 0, markAgeMs: 0, candleAgeMs: null },
      })),
      getSymbolMeta: vi.fn(async (symbol: string) => ({ symbol, tickSize: 0.01, stepSize: 0.001, minQty: 0.001, minNotional: 5 })),
      getMarkets: vi.fn(async () => [{
        symbol: "BTCUSDT", baseAsset: "BTC", price: 100, markPrice: 100, change24h: 0,
        quoteVolume: 1_000_000, spreadBps: 2, fundingRate: 0, high24h: 101, low24h: 99,
        maxLeverage: 20, liquidityScore: 100, eligible: true, filterReason: "",
      }]),
      getCandles: restGetCandles,
    };
    const service = createPaperService({
      getDb: () => db as never,
      market: market as never,
      candles: { getCandles: localGetCandles } as never,
      now: () => 2,
    });

    await expect(service.openPaperPosition({ ...signal(), strategyType: "SWING" }))
      .resolves.toMatchObject({ ok: false, reason: "相关性预取完成" });
    expect(localGetCandles).toHaveBeenCalledTimes(2);
    expect(restGetCandles).not.toHaveBeenCalled();
  });
});
