import { describe, expect, it, vi } from "vitest";

vi.mock("./services/engine", () => ({ startAutomation: vi.fn(), engine: {} }));

import app from "./boot";
import { binanceRequestBudget } from "./services/binanceRequestBudget";

const loopback = { incoming: { socket: { remoteAddress: "127.0.0.1" } } };

describe("internal Binance cooldown endpoint", () => {
  it("serves the active source cooldown only to loopback callers", async () => {
    await binanceRequestBudget.recordResponse(
      "MAINNET",
      429,
      new Headers({ "Retry-After": "120" }),
      { code: -1003 },
    );

    const mainnet = await app.request("/internal/binance/cooldown?source=MAINNET", {}, loopback);
    const testnet = await app.request("/internal/binance/cooldown?source=TESTNET", {}, loopback);
    const remote = await app.request(
      "/internal/binance/cooldown?source=MAINNET",
      {},
      { incoming: { socket: { remoteAddress: "10.0.0.1" } } },
    );

    expect(mainnet.status).toBe(200);
    expect(mainnet.headers.get("Cache-Control")).toBe("no-store");
    expect(await mainnet.json()).toMatchObject({ reason: "HTTP 429" });
    expect(await testnet.json()).toBeNull();
    expect(remote.status).toBe(403);
  });

  it("accepts bounded Rust 418 reports on loopback and shares the ban", async () => {
    const bannedUntil = Date.now() + 180_000;
    const report = {
      source: "TESTNET",
      status: 418,
      headers: { "Retry-After": "120" },
      body: { code: -1003, msg: `IP banned until ${bannedUntil}.` },
    };
    const response = await app.request("/internal/binance/cooldown", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(report),
    }, loopback);

    expect(response.status).toBe(200);
    expect(await binanceRequestBudget.getCooldown("TESTNET")).toEqual({
      blockedUntil: bannedUntil,
      reason: "HTTP 418",
    });
  });
});
