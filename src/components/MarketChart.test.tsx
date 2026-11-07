import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const view = vi.hoisted(() => ({
  data: null as unknown,
  isLoading: false,
  error: null as { message: string } | null,
}));

vi.mock("@/providers/trpc", () => ({
  trpc: {
    trading: {
      candles: {
        useQuery: () => ({
          data: view.data,
          isLoading: view.isLoading,
          error: view.error,
          refetch: vi.fn(),
        }),
      },
    },
  },
}));

import MarketChart from "./MarketChart";

const closed = {
  time: 1_767_225_600,
  closeTime: 1_767_226_499_999,
  open: 100,
  high: 102,
  low: 99,
  close: 101,
  volume: 12,
};
const forming = {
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
  source: "MAINNET",
  sourceGeneration: 4,
  state: "LIVE_STREAMING",
  errorReason: null,
  lastAggregateTradeId: 88,
  lastTradeTime: 1_767_227_000_000,
  lastClosedTime: 1_767_226_499_999,
  lastReconciledTime: 1_767_226_500_000,
  recoveryCount: 2,
  bufferedTrades: 0,
};

function renderChart() {
  return renderToStaticMarkup(createElement(MarketChart, {
    symbol: "BTCUSDT",
    interval: "15m",
    onIntervalChange: vi.fn(),
  }));
}

describe("MarketChart 本地实时状态", () => {
  beforeEach(() => {
    view.data = null;
    view.isLoading = false;
    view.error = null;
  });

  it("明确标记 forming bar 未收盘，并展示最近收盘价和完整恢复对账状态", () => {
    view.data = { closed: [closed], forming, health };

    const html = renderChart();

    expect(html).toContain("FORMING");
    expect(html).toContain("未收盘");
    expect(html).toContain("最近收盘");
    expect(html).toContain("101.000");
    expect(html).toContain("最后成交");
    expect(html).toContain("REST 对账");
    expect(html).toContain("恢复 2 次");
    expect(html).toContain("LIVE_STREAMING");
    expect(html).toContain("aria-pressed=\"true\"");
  });

  it("RECOVERING 直接展示真实原因且不把空数据画成已收盘", () => {
    view.data = {
      closed: [],
      forming: null,
      health: {
        ...health,
        state: "RECOVERING",
        errorReason: "BTCUSDT REST seam mismatch",
        bufferedTrades: 4,
      },
    };

    const html = renderChart();

    expect(html).toContain("RECOVERING");
    expect(html).toContain("BTCUSDT REST seam mismatch");
    expect(html).toContain("本地K线未就绪");
    expect(html).toContain("缓冲 4 条");
    expect(html).not.toContain("FORMING");
    expect(html).not.toContain("K线加载失败");
  });

  it("健康记录缺失时显示固定 0，不虚构 STOPPED 或未就绪状态", () => {
    view.data = { closed: [], forming: null, health: null };

    const html = renderChart();

    expect(html).toMatch(/本地K线 <b[^>]*>0<\/b>/);
    expect(html).toContain("15m · 0");
    expect(html).not.toContain("STOPPED");
    expect(html).not.toContain("本地K线未就绪");
  });

  it("does not announce two-second telemetry counters through a live region", () => {
    view.data = { closed: [closed], forming, health };

    expect(renderChart()).not.toContain("aria-live");
  });
});
