import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFile } from "node:fs/promises";
import type { Candle } from "@contracts/trading";

const mocks = vi.hoisted(() => ({
  restCandles: vi.fn(),
  localCandles: vi.fn(),
  formingCandle: vi.fn(),
  candleHealth: vi.fn(),
  scan: vi.fn(),
  cooldown: vi.fn(),
}));

vi.mock("./services/binance", () => ({
  binance: {
    dataSource: "MAINNET",
    sourceLabel: "主网",
    isConnected: true,
    getCandles: mocks.restCandles,
  },
}));

vi.mock("./services/candleProvider", () => ({
  candleService: {
    getCandles: mocks.localCandles,
    getFormingCandle: mocks.formingCandle,
    getHealth: mocks.candleHealth,
  },
}));

vi.mock("./services/binanceRequestBudget", () => ({
  binanceRequestBudget: { getCooldown: mocks.cooldown },
}));

vi.mock("./services/engine", () => ({
  engine: { scan: mocks.scan },
  ManualScanNotReadyError: class ManualScanNotReadyError extends Error {
    constructor(readonly state: string, readonly reasons: string[]) {
      super(`本地K线未就绪（${state}）：${reasons.join("；")}`);
      this.name = "ManualScanNotReadyError";
    }
  },
}));

vi.mock("./services/executionCoordinator", () => ({ executionCoordinator: {} }));
vi.mock("./queries/connection", () => ({ getDb: vi.fn() }));
vi.mock("./queries/trading", () => ({
  getSettings: vi.fn(),
  getAccount: vi.fn(),
  saveSettings: vi.fn(),
  getRecentTrades: vi.fn(),
  getRecentOrders: vi.fn(),
  getRecentEvents: vi.fn(),
  getEquityHistory: vi.fn(),
}));

const { tradingRouter } = await import("./tradingRouter");
const { ManualScanNotReadyError } = await import("./services/engine");
const { CandleNotReadyError } = await import("./services/candleService");

const closed: Candle = {
  time: 1_767_225_600,
  closeTime: 1_767_226_499_999,
  open: 100,
  high: 102,
  low: 99,
  close: 101,
  volume: 12,
};
const forming: Candle = {
  time: 1_767_226_500,
  closeTime: 1_767_227_399_999,
  open: 101,
  high: 104,
  low: 100,
  close: 103,
  volume: 3,
};
const health = {
  symbol: "BTCUSDT",
  source: "MAINNET" as const,
  sourceGeneration: 4,
  state: "LIVE_STREAMING" as const,
  errorReason: null,
  lastAggregateTradeId: 88,
  lastTradeTime: 1_767_227_000_000,
  lastClosedTime: 1_767_226_499_999,
  lastReconciledTime: 1_767_226_500_000,
  recoveryCount: 2,
  bufferedTrades: 0,
};

function caller() {
  return tradingRouter.createCaller({
    req: new Request("http://localhost/api/trpc"),
    resHeaders: new Headers(),
  });
}

describe("本地实时图表入口", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.candleHealth.mockReturnValue(health);
  });

  it("candles 只读 CandleService，并将已收盘与 forming bar 分开返回", async () => {
    mocks.localCandles.mockResolvedValue([closed]);
    mocks.formingCandle.mockReturnValue(forming);

    const result = await caller().candles({ symbol: "BTCUSDT", interval: "15m" });

    expect(result).toEqual({ closed: [closed], forming, health });
    expect(mocks.localCandles).toHaveBeenCalledWith("BTCUSDT", "15m", 300);
    expect(mocks.formingCandle).toHaveBeenCalledWith("BTCUSDT", "15m");
    expect(mocks.restCandles).not.toHaveBeenCalled();
  });

  it("RECOVERING 读取返回完整可见健康状态和真实原因，不回退到 REST", async () => {
    const recovering = {
      ...health,
      state: "RECOVERING" as const,
      errorReason: "BTCUSDT REST seam mismatch",
      bufferedTrades: 4,
    };
    mocks.candleHealth.mockReturnValue(recovering);
    mocks.localCandles.mockRejectedValue(new CandleNotReadyError("BTCUSDT", "RECOVERING"));

    const result = await caller().candles({ symbol: "BTCUSDT", interval: "15m" });

    expect(result).toEqual({ closed: [], forming: null, health: recovering });
    expect(result.health).toMatchObject({
      state: "RECOVERING",
      errorReason: "BTCUSDT REST seam mismatch",
      lastTradeTime: 1_767_227_000_000,
      lastClosedTime: 1_767_226_499_999,
      lastReconciledTime: 1_767_226_500_000,
      recoveryCount: 2,
      bufferedTrades: 4,
    });
    expect(mocks.restCandles).not.toHaveBeenCalled();
  });

  it("手动扫描未就绪保留具体状态与合约原因", async () => {
    mocks.scan.mockRejectedValue(new ManualScanNotReadyError("RECOVERING", ["BTCUSDT 正在验证 REST 接缝"]));

    await expect(caller().scan()).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: "本地K线未就绪（RECOVERING）：BTCUSDT 正在验证 REST 接缝",
    });
  });
});

describe("回测公开入口", () => {
  it("新单标的回测委托修正后的组合引擎，旧结果仍由统一查询读取", async () => {
    const source = await readFile(new URL("./tradingRouter.ts", import.meta.url), "utf8");

    expect(source).not.toContain("runHistoricalBacktest");
    expect(source).toMatch(/runBacktest:[\s\S]*?runPortfolioBacktest\(\[input\.symbol\], input\.timeframe, input\.bars\)/);
    expect(source).toMatch(/backtests:[\s\S]*?JSON\.parse\(row\.resultJson\)/);
  });
});
