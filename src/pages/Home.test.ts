import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS } from "@contracts/trading";

const view = vi.hoisted(() => ({
  executionMode: "PAPER" as "PAPER" | "LIVE_MAINNET",
  valuationValid: true,
  dailyLocked: false,
  scanError: null as { message: string } | null,
  restCooldown: null as { blockedUntil: number; reason: string } | null,
  restBudget: null as { usedWeight: number; weightLimit: number; windowStartedAt: number; windowMs: number } | null,
}));

vi.mock("@/components/terminal-context", () => ({
  useTerminal: () => ({
    data: {
      source: "MAINNET",
      restCooldown: view.restCooldown,
      restBudget: view.restBudget,
      lastScanAt: null,
      settings: { ...DEFAULT_SETTINGS, executionMode: view.executionMode },
      account: {
        equity: view.valuationValid ? 100_000 : Number.NaN,
        availableMargin: 0,
        usedMargin: 0,
        todayPnl: 0,
        todayPnlPct: 0,
        valuationValid: view.valuationValid,
        valuationIssues: view.valuationValid ? [] : ["交易所账户接口不可用"],
        dailyLocked: view.dailyLocked,
      },
      markets: [],
      opportunities: [],
      positions: [],
      events: [],
      portfolioRisk: { totalRisk: 0, totalRiskPct: 0, remainingTotalRisk: 0, correlatedLimit: 0, positions: [] },
      monitor: {
        running: false,
        sourceHealthy: false,
        connections: 0,
        openConnections: 0,
        reconnects: 0,
        messages: 0,
        malformedMessages: 0,
        missedMessages: null,
        rateLimits: 0,
        degradedSymbols: 0,
        lastMessageAt: null,
        averageLatencyMs: null,
        maxLatencyMs: null,
      },
    },
    selectedSymbol: "",
    setSelectedSymbol: vi.fn(),
    refresh: vi.fn(),
  }),
}));

vi.mock("@/components/MarketChart", () => ({ default: () => null }));
vi.mock("@/providers/trpc", () => ({
  trpc: {
    trading: {
      scan: { useMutation: () => ({ mutate: vi.fn(), isPending: false, error: view.scanError }) },
      closePosition: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
    },
  },
}));

import Home from "./Home";

describe("Home 主账户指标", () => {
  beforeEach(() => {
    view.executionMode = "PAPER";
    view.valuationValid = true;
    view.dailyLocked = false;
    view.scanError = null;
    view.restCooldown = null;
    view.restBudget = null;
  });

  it.each(["PAPER", "LIVE_MAINNET"] as const)("%s 使用统一的账户权益标签", (executionMode) => {
    view.executionMode = executionMode;
    const html = renderToStaticMarkup(createElement(Home));

    expect(html).toContain("账户权益");
    expect(html).not.toContain("模拟账户权益");
    expect(html).not.toContain("真实账户权益");
  });

  it("LIVE 账户接口不可用时显示固定标签和零值，并保留真实日损锁定警告", () => {
    view.executionMode = "LIVE_MAINNET";
    view.valuationValid = false;
    view.dailyLocked = true;
    const html = renderToStaticMarkup(createElement(Home));

    expect(html).toContain("账户权益");
    expect(html).toContain("0.00");
    expect(html).toContain("USDT");
    expect(html).toContain("+0.00%");
    expect(html).toContain("% 权益");
    expect(html).toContain("当日亏损熔断已锁存");
    expect(html).not.toContain("当日已锁定");
    expect(html).not.toContain("估值不可用");
    expect(html).not.toContain("交易所账户接口不可用");
    expect(html).not.toContain("100,000");
    expect(html).not.toContain("NaN");
    expect(html).not.toContain("N/A");
    expect(html).not.toContain("—");
  });

  it("手动诊断扫描直接展示本地未就绪的真实原因", () => {
    view.scanError = { message: "本地K线未就绪（RECOVERING）：BTCUSDT 正在验证 REST 接缝" };

    const html = renderToStaticMarkup(createElement(Home));

    expect(html).toContain("本地诊断扫描");
    expect(html).toContain("role=\"alert\"");
    expect(html).toContain("BTCUSDT 正在验证 REST 接缝");
  });

  it("展示真实 418/429 cooldown；无检测能力时不伪造丢包数", () => {
    view.restCooldown = { blockedUntil: Date.UTC(2026, 0, 2, 0, 2), reason: "HTTP 429" };

    const html = renderToStaticMarkup(createElement(Home));

    expect(html).toContain("418/429 cooldown");
    expect(html).toContain("HTTP 429");
    expect(html).toContain("00:02:00");
    expect(html).toContain("未检测");
    expect(html).not.toContain("丢包</dt><dd class=\"mt-1\">0 条");
  });

  it("shows the actual REST used-weight limit and one-minute budget window", () => {
    view.restBudget = { usedWeight: 321, weightLimit: 1920, windowStartedAt: Date.UTC(2026, 0, 1), windowMs: 60_000 };

    const html = renderToStaticMarkup(createElement(Home));

    expect(html).toContain("REST 权重");
    expect(html).toContain("321/1920");
    expect(html).toContain("60s");
  });
});
