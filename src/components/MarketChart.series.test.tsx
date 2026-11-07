import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => ({
  data: null as unknown,
  refs: [] as { current: unknown }[],
  effects: [] as (() => unknown)[],
  series: [] as {
    definition: unknown;
    options: Record<string, unknown>;
    setData: ReturnType<typeof vi.fn>;
  }[],
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useRef: (initial: unknown) => {
      const ref = { current: initial };
      harness.refs.push(ref);
      return ref;
    },
    useEffect: (effect: () => unknown) => {
      harness.effects.push(effect);
    },
  };
});

vi.mock("lightweight-charts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("lightweight-charts")>();
  return {
    ...actual,
    createChart: () => ({
      addSeries: (definition: unknown, options: Record<string, unknown>) => {
        const series = { definition, options, setData: vi.fn() };
        harness.series.push(series);
        return series;
      },
      priceScale: () => ({ applyOptions: vi.fn() }),
      timeScale: () => ({ scrollToRealTime: vi.fn() }),
      applyOptions: vi.fn(),
      remove: vi.fn(),
    }),
  };
});

vi.mock("@/providers/trpc", () => ({
  trpc: {
    trading: {
      candles: {
        useQuery: () => ({ data: harness.data, isLoading: false, error: null, refetch: vi.fn() }),
      },
    },
  },
}));

import { CandlestickSeries } from "lightweight-charts";
import MarketChart from "./MarketChart";

const closed = [
  { time: 60, closeTime: 119_999, open: 90, high: 105, low: 89, close: 100, volume: 4 },
  { time: 120, closeTime: 179_999, open: 100, high: 115, low: 98, close: 110, volume: 6 },
];
const forming = { time: 180, closeTime: 239_999, open: 110, high: 510, low: 108, close: 500, volume: 9 };
const health = {
  symbol: "BTCUSDT",
  source: "MAINNET",
  sourceGeneration: 4,
  state: "LIVE_STREAMING",
  errorReason: null,
  lastAggregateTradeId: 88,
  lastTradeTime: 180_000,
  lastClosedTime: 179_999,
  lastReconciledTime: 179_000,
  recoveryCount: 0,
  bufferedTrades: 0,
};

function renderAndUpdateChart() {
  renderToStaticMarkup(createElement(MarketChart, {
    symbol: "BTCUSDT",
    interval: "1m" as never,
    onIntervalChange: vi.fn(),
  }));
  expect(harness.effects).toHaveLength(2);
  harness.refs[0].current = { clientWidth: 800, clientHeight: 420 };
  harness.effects[0]();
  harness.effects[1]();
}

describe("MarketChart Lightweight Charts series", () => {
  beforeEach(() => {
    harness.data = { closed, forming, health };
    harness.refs.splice(0);
    harness.effects.splice(0);
    harness.series.splice(0);
    vi.stubGlobal("ResizeObserver", class {
      observe() {}
      disconnect() {}
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("creates a visually distinct forming candle series instead of reusing closed styling", () => {
    renderAndUpdateChart();

    const candleSeries = harness.series.filter((series) => series.definition === CandlestickSeries);
    expect(candleSeries).toHaveLength(2);
    expect(candleSeries[0].options).toMatchObject({ upColor: "#34d399", downColor: "#f87171" });
    expect(candleSeries[1].options).toMatchObject({
      upColor: "rgba(251,191,36,.35)",
      downColor: "rgba(251,191,36,.35)",
      wickUpColor: "#fbbf24",
      wickDownColor: "#fbbf24",
      borderUpColor: "#fbbf24",
      borderDownColor: "#fbbf24",
      borderVisible: true,
    });
  });

  it("updates forming separately and keeps closed candles, EMA and volume closed-only", () => {
    renderAndUpdateChart();

    expect(harness.series).toHaveLength(5);
    const [closedSeries, formingSeries, ema20Series, ema50Series, volumeSeries] = harness.series;
    const closedCandles = closed.map((candle) => ({
      time: candle.time,
      open: candle.open,
      high: candle.high,
      low: candle.low,
      close: candle.close,
    }));
    expect(closedSeries.setData).toHaveBeenCalledWith(closedCandles);
    expect(formingSeries.setData).toHaveBeenCalledWith([{
      time: 180,
      open: 110,
      high: 510,
      low: 108,
      close: 500,
    }]);
    const ema20Data = ema20Series.setData.mock.calls[0][0] as { time: number; value: number }[];
    expect(ema20Data).toHaveLength(2);
    expect(ema20Data[0]).toEqual({ time: 60, value: 100 });
    expect(ema20Data[1].time).toBe(120);
    expect(ema20Data[1].value).toBeCloseTo(2120 / 21, 10);
    const ema50Data = ema50Series.setData.mock.calls[0][0] as { time: number; value: number }[];
    expect(ema50Data).toHaveLength(2);
    expect(ema50Data[0]).toEqual({ time: 60, value: 100 });
    expect(ema50Data[1].time).toBe(120);
    expect(ema50Data[1].value).toBeCloseTo(5120 / 51, 10);
    expect(volumeSeries.setData).toHaveBeenCalledWith([
      { time: 60, value: 4, color: "rgba(52,211,153,.25)" },
      { time: 120, value: 6, color: "rgba(52,211,153,.25)" },
    ]);
    for (const series of [closedSeries, ema20Series, ema50Series, volumeSeries]) {
      expect(series.setData.mock.calls[0][0]).not.toContainEqual(expect.objectContaining({ time: 180 }));
    }
  });
});
