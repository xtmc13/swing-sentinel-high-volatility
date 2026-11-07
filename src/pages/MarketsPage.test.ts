import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS } from "@contracts/trading";

const view = vi.hoisted(() => ({ healthMissing: false }));

vi.mock("react-router", () => ({ useNavigate: () => vi.fn() }));
vi.mock("@/components/VolatilityBadge", () => ({ default: () => null }));
vi.mock("@/components/terminal-context", () => ({
  useTerminal: () => ({
    data: {
      settings: DEFAULT_SETTINGS,
      markets: [{
        symbol: "BTCUSDT", baseAsset: "BTC", eligible: true, quoteVolume: 1_000_000,
        spreadBps: 1, change24h: 0, liquidityScore: 90, price: 100, markPrice: 100,
        fundingRate: 0, maxLeverage: 20, filterReason: "",
      }],
      volatilityStates: [{
        symbol: "BTCUSDT", mode: "NORMAL",
        metrics: { atrQuantile: null, tickSigma: null, spreadRatio: null },
      }],
      marketQuality: {},
      candleHealth: view.healthMissing ? [] : [{
        symbol: "BTCUSDT",
        source: "MAINNET",
        sourceGeneration: 4,
        state: "RECOVERING",
        errorReason: "REST seam validation",
        lastAggregateTradeId: 88,
        lastTradeTime: Date.UTC(2026, 0, 2, 0, 1),
        lastClosedTime: Date.UTC(2026, 0, 2, 0, 0, 59, 999),
        lastReconciledTime: Date.UTC(2026, 0, 2, 0, 0, 50),
        recoveryCount: 2,
        bufferedTrades: 3,
      }],
    },
    setSelectedSymbol: vi.fn(),
  }),
}));

import MarketsPage from "./MarketsPage";

describe("MarketsPage 不可用数值", () => {
  beforeEach(() => {
    view.healthMissing = false;
  });

  it("使用固定零值而不是横线或 NaN", () => {
    const html = renderToStaticMarkup(createElement(MarketsPage));

    expect(html).toContain("P0.0");
    expect(html).toContain("0.00σ");
    expect(html).toContain("0.00×");
    expect(html).toContain("0 ms");
    expect(html).not.toContain("—");
    expect(html).not.toContain("NaN");
  });

  it("展示每币恢复、最后成交、最近收盘和 REST 对账状态并保留横向滚动键盘区域", () => {
    const html = renderToStaticMarkup(createElement(MarketsPage));

    expect(html).toContain("RECOVERING");
    expect(html).toContain("REST seam validation");
    expect(html).toContain("恢复 2 次");
    expect(html).toContain("缓冲 3 条");
    expect(html).toContain("最后成交");
    expect(html).toContain("最近收盘");
    expect(html).toContain("REST 对账");
    expect(html).toContain("overflow-x-auto");
    expect(html).toContain("tabindex=\"0\"");
  });

  it("每币健康记录缺失时显示固定 0，不虚构 STOPPED", () => {
    view.healthMissing = true;

    const html = renderToStaticMarkup(createElement(MarketsPage));

    expect(html).toContain("<div class=\"data-warning\">0</div>");
    expect(html).not.toContain("STOPPED");
  });
});
