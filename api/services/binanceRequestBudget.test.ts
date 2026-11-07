import { describe, expect, it, vi } from "vitest";
import {
  BinanceCooldownError,
  BinanceRequestBudget,
  InMemoryBinanceCooldownStore,
} from "./binanceRequestBudget";

const NOW = 1_800_000_000_000;

describe("BinanceRequestBudget", () => {
  it("persists the full 429 Retry-After cooldown and isolates sources", async () => {
    let now = NOW;
    const store = new InMemoryBinanceCooldownStore();
    const budget = new BinanceRequestBudget({ store, now: () => now });

    await budget.recordResponse("MAINNET", 429, new Headers({ "Retry-After": "120" }), { code: -1003 });

    await expect(budget.beforeRequest("MAINNET", 1)).rejects.toMatchObject({
      name: "BinanceCooldownError",
      blockedUntil: NOW + 120_000,
      retryable: false,
    });
    await expect(budget.beforeRequest("TESTNET", 1)).resolves.toBeUndefined();

    const afterRestart = new BinanceRequestBudget({ store, now: () => now });
    expect(await afterRestart.getCooldown("MAINNET")).toEqual({
      blockedUntil: NOW + 120_000,
      reason: "HTTP 429",
    });

    now = NOW + 119_999;
    await expect(afterRestart.beforeRequest("MAINNET", 1)).rejects.toBeInstanceOf(BinanceCooldownError);
    now = NOW + 120_000;
    await expect(afterRestart.beforeRequest("MAINNET", 1)).resolves.toBeUndefined();
    expect(await afterRestart.getCooldown("MAINNET")).toBeNull();
  });

  it("uses banned-until as the earliest 418 recovery and honors a later Retry-After", async () => {
    const now = NOW;
    const store = new InMemoryBinanceCooldownStore();
    const budget = new BinanceRequestBudget({ store, now: () => now });
    const bannedUntil = NOW + 180_000;

    await budget.recordResponse(
      "MAINNET",
      418,
      new Headers({ "Retry-After": "120" }),
      JSON.stringify({ code: -1003, msg: `IP banned until ${bannedUntil}.` }),
    );

    expect(await budget.getCooldown("MAINNET")).toEqual({ blockedUntil: bannedUntil, reason: "HTTP 418" });
    await budget.recordResponse(
      "MAINNET",
      418,
      new Headers({ "Retry-After": "240" }),
      { msg: `banned-until=${bannedUntil}` },
    );
    expect((await budget.getCooldown("MAINNET"))?.blockedUntil).toBe(NOW + 240_000);
  });

  it("fails closed with a conservative cooldown when rate-limit timing is missing", async () => {
    const budget = new BinanceRequestBudget({
      store: new InMemoryBinanceCooldownStore(),
      now: () => NOW,
    });

    await budget.recordResponse("MAINNET", 429, new Headers(), {});

    expect((await budget.getCooldown("MAINNET"))?.blockedUntil).toBe(NOW + 60_000);
  });

  it("queues endpoint weight conservatively and uses exchange weight headers", async () => {
    let now = NOW;
    const sleep = vi.fn(async (milliseconds: number) => { now += milliseconds; });
    const budget = new BinanceRequestBudget({
      store: new InMemoryBinanceCooldownStore(),
      now: () => now,
      sleep,
      weightLimitPerMinute: 100,
    });

    await budget.beforeRequest("MAINNET", 60);
    await budget.beforeRequest("MAINNET", 41);

    expect(sleep).toHaveBeenCalledWith(60_000);
    expect(now).toBe(NOW + 60_000);

    await budget.recordResponse("MAINNET", 200, new Headers({ "X-MBX-USED-WEIGHT-1M": "99" }));
    await budget.beforeRequest("MAINNET", 2);
    expect(sleep).toHaveBeenLastCalledWith(60_000);
  });

  it("keeps blocking locally when cooldown persistence fails", async () => {
    const budget = new BinanceRequestBudget({
      store: {
        read: async () => null,
        write: async () => { throw new Error("database offline"); },
      },
      now: () => NOW,
    });

    await expect(budget.recordResponse("MAINNET", 429, new Headers({ "Retry-After": "120" })))
      .rejects.toThrow("database offline");
    await expect(budget.beforeRequest("MAINNET", 1)).rejects.toMatchObject({
      name: "BinanceCooldownError",
      blockedUntil: NOW + 120_000,
    });
  });

  it("exposes real used-weight, limit and window telemetry", async () => {
    const budget = new BinanceRequestBudget({
      store: new InMemoryBinanceCooldownStore(),
      now: () => NOW,
      weightLimitPerMinute: 100,
    });
    await budget.beforeRequest("MAINNET", 7);
    await budget.recordResponse("MAINNET", 200, new Headers({ "X-MBX-USED-WEIGHT-1M": "42" }));

    expect(budget.getTelemetry("MAINNET")).toEqual({
      source: "MAINNET",
      usedWeight: 42,
      weightLimit: 100,
      windowStartedAt: NOW,
      windowMs: 60_000,
    });
  });
});
