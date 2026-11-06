import { describe, expect, it, vi } from "vitest";
import type { DataSource } from "@contracts/trading";
import { BinanceFuturesClient } from "./binance";
import { BinanceCooldownError, BinanceRequestBudget, InMemoryBinanceCooldownStore } from "./binanceRequestBudget";

const NOW = 1_800_000_000_000;
const INTERVAL_MS = 300_000;

function response(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    text: async () => typeof body === "string" ? body : JSON.stringify(body),
    json: async () => body,
  } as Response;
}

function book(symbol: string, time = NOW, bid = "99", ask = "101") {
  return { symbol, bidPrice: bid, bidQty: "2", askPrice: ask, askQty: "3", time };
}

function premium(symbol: string, time = NOW, markPrice = "100") {
  return {
    symbol,
    markPrice,
    indexPrice: "100.1",
    estimatedSettlePrice: "100.1",
    lastFundingRate: "0.0001",
    interestRate: "0.0001",
    nextFundingTime: NOW + 3_600_000,
    time,
  };
}

function candleRow(openTime: number, close = 100): unknown[] {
  return [openTime, "99", "101", "98", String(close), "123", openTime + INTERVAL_MS - 1];
}

function clientWith(fetchFake: typeof fetch, source: DataSource = "MAINNET", now = NOW) {
  const budget = new BinanceRequestBudget({ store: new InMemoryBinanceCooldownStore(), now: () => now });
  return new BinanceFuturesClient({ source, fetch: fetchFake, now: () => now, budget });
}

describe("单源 REST 行情", () => {
  it("缓存键包含数据源且切换源时整代失效", async () => {
    const calls: string[] = [];
    const fetchFake = (async (input: string | URL | Request) => {
      const url = String(input);
      calls.push(url);
      const testnet = url.startsWith("https://testnet.binancefuture.com");
      return response([candleRow(NOW - INTERVAL_MS, testnet ? 200 : 100)]);
    }) as typeof fetch;
    const client = clientWith(fetchFake);

    const main = await client.getCandles("BTCUSDT", "5m", 1);
    const cached = await client.getCandles("BTCUSDT", "5m", 1);
    client.setDataSource("TESTNET");
    const test = await client.getCandles("BTCUSDT", "5m", 1);

    expect(main[0].close).toBe(100);
    expect(cached).toBe(main);
    expect(test[0].close).toBe(200);
    expect(calls).toHaveLength(2);
  });

  it("数据源切换推进执行准入使用的源代际", () => {
    const client = clientWith((async () => { throw new Error("not used"); }) as typeof fetch) as BinanceFuturesClient & { sourceGeneration?: number };

    expect(client.sourceGeneration).toBe(0);
    client.setDataSource("TESTNET");
    expect(client.sourceGeneration).toBe(1);
    client.setDataSource("TESTNET");
    expect(client.sourceGeneration).toBe(1);
  });

  it("主网失败不会回退到测试网或混合两个源", async () => {
    const calls: string[] = [];
    const fetchFake = (async (input: string | URL | Request) => {
      const url = String(input);
      calls.push(url);
      if (url.startsWith("https://fapi.binance.com")) throw new Error("mainnet unavailable");
      return response(book("BTCUSDT"));
    }) as typeof fetch;
    const client = clientWith(fetchFake);

    await expect(client.getMarketSnapshot("BTCUSDT")).rejects.toThrow("mainnet unavailable");
    expect(calls.every((url) => url.startsWith("https://fapi.binance.com"))).toBe(true);
    expect(client.dataSource).toBe("MAINNET");
  });

  it("快照的盘口和标记价来自同一源并计算单源质量", async () => {
    const fetchFake = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/ticker/bookTicker")) return response(book("BTCUSDT"));
      if (url.includes("/premiumIndex")) return response(premium("BTCUSDT"));
      throw new Error(`unexpected ${url}`);
    }) as typeof fetch;

    const snapshot = await clientWith(fetchFake).getMarketSnapshot("BTCUSDT");

    expect(snapshot).toMatchObject({
      source: "MAINNET",
      symbol: "BTCUSDT",
      bid: 99,
      ask: 101,
      mid: 100,
      markPrice: 100,
      bookTime: NOW,
      markTime: NOW,
    });
    expect(snapshot.spreadBps).toBe(200);
    expect(snapshot.quality).toEqual({ valid: true, reasons: [], bookAgeMs: 0, markAgeMs: 0, candleAgeMs: null });
  });

  it.each([
    { name: "NaN", value: book("BTCUSDT", NOW, "not-a-number", "101"), reason: "盘口价格无效" },
    { name: "非正 bid", value: book("BTCUSDT", NOW, "0", "101"), reason: "盘口价格无效" },
    { name: "非正 ask", value: book("BTCUSDT", NOW, "99", "-1"), reason: "盘口价格无效" },
    { name: "交叉盘口", value: book("BTCUSDT", NOW, "102", "101"), reason: "盘口交叉" },
    { name: "陈旧盘口", value: book("BTCUSDT", NOW - 5001), reason: "盘口陈旧" },
  ])("拒绝$name盘口", async ({ value, reason }) => {
    const fetchFake = (async (input: string | URL | Request) => {
      const url = String(input);
      return response(url.includes("/ticker/bookTicker") ? value : premium("BTCUSDT"));
    }) as typeof fetch;

    const snapshot = await clientWith(fetchFake).getMarketSnapshot("BTCUSDT");

    expect(snapshot.quality.valid).toBe(false);
    expect(snapshot.quality.reasons).toContain(reason);
  });

  it("拒绝非正标记价、无效时间戳和陈旧标记价", async () => {
    const values = [
      { value: premium("BTCUSDT", NOW, "0"), reason: "标记价无效" },
      { value: premium("BTCUSDT", Number.NaN), reason: "标记价时间无效" },
      { value: premium("BTCUSDT", NOW - 5001), reason: "标记价陈旧" },
    ];
    for (const { value, reason } of values) {
      const fetchFake = (async (input: string | URL | Request) => {
        const url = String(input);
        return response(url.includes("/ticker/bookTicker") ? book("BTCUSDT") : value);
      }) as typeof fetch;
      const snapshot = await clientWith(fetchFake).getMarketSnapshot("BTCUSDT");
      expect(snapshot.quality.valid).toBe(false);
      expect(snapshot.quality.reasons).toContain(reason);
    }
  });

  it("429 后完整等待共享冷却，结束时只允许受控恢复请求", async () => {
    let now = NOW;
    const store = new InMemoryBinanceCooldownStore();
    const budget = new BinanceRequestBudget({ store, now: () => now });
    const fetchFake = vi.fn()
      .mockResolvedValueOnce(response({ code: -1003 }, 429, { "Retry-After": "120" }))
      .mockResolvedValue(response({ lastUpdateId: 1, bids: [], asks: [] }));
    const client = new BinanceFuturesClient({ fetch: fetchFake, now: () => now, budget });

    await expect(client.getOrderBook("BTCUSDT")).rejects.toMatchObject({ status: 429 });
    expect(fetchFake).toHaveBeenCalledTimes(1);
    await expect(client.getOrderBook("BTCUSDT")).rejects.toBeInstanceOf(BinanceCooldownError);
    expect(fetchFake).toHaveBeenCalledTimes(1);

    now += 119_999;
    await expect(client.getOrderBook("BTCUSDT")).rejects.toBeInstanceOf(BinanceCooldownError);
    now += 1;
    await expect(client.getOrderBook("BTCUSDT")).resolves.toMatchObject({ lastUpdateId: 1 });
    expect(fetchFake).toHaveBeenCalledTimes(2);
  });

  it("429 响应体读取失败仍先闩锁冷却，截止前不再发请求", async () => {
    let now = NOW;
    const budget = new BinanceRequestBudget({ store: new InMemoryBinanceCooldownStore(), now: () => now });
    const failedBody = {
      ok: false,
      status: 429,
      headers: new Headers({ "Retry-After": "120" }),
      text: async () => { throw new TypeError("injected body read failure"); },
    } as unknown as Response;
    const fetchFake = vi.fn()
      .mockResolvedValueOnce(failedBody)
      .mockResolvedValue(response({ lastUpdateId: 1, bids: [], asks: [] }));
    const client = new BinanceFuturesClient({ fetch: fetchFake, now: () => now, budget });

    await expect(client.getOrderBook("BTCUSDT")).rejects.toThrow("injected body read failure");
    await expect(client.getOrderBook("BTCUSDT")).rejects.toBeInstanceOf(BinanceCooldownError);
    now += 119_999;
    await expect(client.getOrderBook("BTCUSDT")).rejects.toBeInstanceOf(BinanceCooldownError);
    expect(fetchFake).toHaveBeenCalledTimes(1);

    now += 1;
    await expect(client.getOrderBook("BTCUSDT")).resolves.toMatchObject({ lastUpdateId: 1 });
    expect(fetchFake).toHaveBeenCalledTimes(2);
  });
});

describe("七天已收盘基线", () => {
  it("按 1500 + 516 分页取得 2016 根 5M 已收盘 K 线", async () => {
    const calls: { limit: number; endTime: number }[] = [];
    const fetchFake = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      const limit = Number(url.searchParams.get("limit"));
      const endTime = Number(url.searchParams.get("endTime"));
      calls.push({ limit, endTime });
      const lastOpen = Math.floor(endTime / INTERVAL_MS) * INTERVAL_MS;
      const rows = Array.from({ length: limit }, (_, index) => candleRow(lastOpen - (limit - 1 - index) * INTERVAL_MS));
      return response(rows);
    }) as typeof fetch;

    const candles = await clientWith(fetchFake).getBaselineCandles("BTCUSDT");

    expect(candles).toHaveLength(2016);
    expect(calls).toEqual([
      { limit: 1500, endTime: NOW - 1 },
      { limit: 516, endTime: NOW - 1500 * INTERVAL_MS - 1 },
    ]);
    expect(candles[0].time).toBe((NOW - 2016 * INTERVAL_MS) / 1000);
    expect(candles.at(-1)?.closeTime).toBe(NOW - 1);
    expect(candles.every((candle) => candle.closeTime < NOW)).toBe(true);
  });

  it("非 5M 对齐时间也能在两页内取得完整基线而不无限翻页", async () => {
    const now = NOW + 42_123;
    const calls: number[] = [];
    const fetchFake = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      const limit = Number(url.searchParams.get("limit"));
      const endTime = Number(url.searchParams.get("endTime"));
      calls.push(limit);
      const lastOpen = Math.floor(endTime / INTERVAL_MS) * INTERVAL_MS;
      return response(Array.from({ length: limit }, (_, index) => candleRow(lastOpen - (limit - 1 - index) * INTERVAL_MS)));
    }) as typeof fetch;
    const candles = await clientWith(fetchFake, "MAINNET", now).getBaselineCandles("BTCUSDT");
    expect(candles).toHaveLength(2016);
    expect(calls).toEqual([1500, 517]);
    expect(candles[0].time).toBe(Math.floor((now - 2016 * INTERVAL_MS) / INTERVAL_MS) * INTERVAL_MS / 1000);
    expect(candles.at(-1)?.closeTime).toBe(Math.floor(now / INTERVAL_MS) * INTERVAL_MS - 1);
  });
});

describe("组合回测历史数据", () => {
  it("通用历史 K 线按固定终点向前分页且不返回未来数据", async () => {
    const calls: { limit: number; endTime: number }[] = [];
    const fetchFake = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      const limit = Number(url.searchParams.get("limit"));
      const endTime = Number(url.searchParams.get("endTime"));
      calls.push({ limit, endTime });
      const lastOpen = Math.floor(endTime / INTERVAL_MS) * INTERVAL_MS;
      return response(Array.from({ length: limit }, (_, index) => candleRow(lastOpen - (limit - 1 - index) * INTERVAL_MS)));
    }) as typeof fetch;

    const result = await clientWith(fetchFake).getHistoricalCandles("BTCUSDT", "5m", 1501, NOW - 1);

    expect(result).toHaveLength(1501);
    expect(result[0].closeTime).toBe(NOW - 1500 * INTERVAL_MS - 1);
    expect(result.at(-1)?.closeTime).toBe(NOW - 1);
    expect(calls).toEqual([
      { limit: 1500, endTime: NOW - 1 },
      { limit: 1, endTime: NOW - 1500 * INTERVAL_MS - 1 },
    ]);
  });

  it("历史资金费使用显式时间范围并按时间排序", async () => {
    const fetchFake = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      expect(url.pathname).toBe("/fapi/v1/fundingRate");
      expect(url.searchParams.get("startTime")).toBe("1000");
      expect(url.searchParams.get("endTime")).toBe("2000");
      return response([
        { symbol: "BTCUSDT", fundingRate: "0.0002", fundingTime: 2000 },
        { symbol: "BTCUSDT", fundingRate: "-0.0001", fundingTime: 1000 },
      ]);
    }) as typeof fetch;

    const result = await clientWith(fetchFake).getFundingRates("BTCUSDT", 1000, 2000);

    expect(result).toEqual([
      { symbol: "BTCUSDT", fundingTime: 1000, fundingRate: -0.0001 },
      { symbol: "BTCUSDT", fundingTime: 2000, fundingRate: 0.0002 },
    ]);
  });
});

describe("精确范围 K 线", () => {
  it("按 startTime/endTime 向前分页，去重且不缓存受控恢复结果", async () => {
    const calls: { startTime: number; endTime: number; limit: number }[] = [];
    const startTime = NOW - 3 * INTERVAL_MS;
    const endTime = NOW - 1;
    const fetchFake = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      const pageStart = Number(url.searchParams.get("startTime"));
      const pageEnd = Number(url.searchParams.get("endTime"));
      const limit = Number(url.searchParams.get("limit"));
      calls.push({ startTime: pageStart, endTime: pageEnd, limit });
      const rows = Array.from({ length: Math.min(limit, Math.floor((pageEnd - pageStart + 1) / INTERVAL_MS)) },
        (_, index) => candleRow(pageStart + index * INTERVAL_MS));
      return response(rows);
    }) as typeof fetch;
    const client = clientWith(fetchFake);

    const result = await client.getCandlesRange("BTCUSDT", "5m", startTime, endTime, 2);

    expect(result.map(candle => candle.time)).toEqual([
      startTime / 1000,
      (startTime + INTERVAL_MS) / 1000,
      (startTime + 2 * INTERVAL_MS) / 1000,
    ]);
    expect(calls).toEqual([
      { startTime, endTime, limit: 2 },
      { startTime: startTime + 2 * INTERVAL_MS, endTime, limit: 2 },
    ]);
  });

  it("范围分页的每个请求都经过共享权重预算", async () => {
    const sleeps: number[] = [];
    const budget = new BinanceRequestBudget({
      store: new InMemoryBinanceCooldownStore(),
      now: () => NOW,
      sleep: async milliseconds => { sleeps.push(milliseconds); },
      weightLimitPerMinute: 10,
    });
    const startTime = NOW - 3 * INTERVAL_MS;
    const fetchFake = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      const pageStart = Number(url.searchParams.get("startTime"));
      const limit = Number(url.searchParams.get("limit"));
      const remaining = Math.floor((NOW - 1 - pageStart + 1) / INTERVAL_MS);
      return response(Array.from({ length: Math.min(limit, remaining) },
        (_, index) => candleRow(pageStart + index * INTERVAL_MS)));
    }) as typeof fetch;
    const client = new BinanceFuturesClient({ fetch: fetchFake, now: () => NOW, budget });

    await client.getCandlesRange("BTCUSDT", "5m", startTime, NOW - 1, 2);

    expect(sleeps).toEqual([60_000]);
  });

  it.each([
    ["倒置范围", NOW, NOW - 1, 100],
    ["非整数起点", 1.5, NOW, 100],
    ["超限 limit", 0, NOW, 1501],
  ])("拒绝%s且不发送请求", async (_name, startTime, endTime, limit) => {
    const fetchFake = vi.fn();
    const client = clientWith(fetchFake as typeof fetch);

    await expect(client.getCandlesRange("BTCUSDT", "5m", startTime, endTime, limit))
      .rejects.toThrow(/invalid candle range/i);
    expect(fetchFake).not.toHaveBeenCalled();
  });
});
