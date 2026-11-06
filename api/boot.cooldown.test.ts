import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const engineMocks = vi.hoisted(() => ({
  isMomentumSourceAllowed: vi.fn(() => true),
  receiveMomentumCandidate: vi.fn(async () => ({ ok: true })),
  receiveMomentumFrame: vi.fn(async () => ({ ok: true })),
}));
vi.mock("./services/engine", () => ({ startAutomation: vi.fn(), engine: engineMocks }));

import app from "./boot";
import { binanceRequestBudget } from "./services/binanceRequestBudget";
import {
  BINANCE_COOLDOWN_HOST,
  BINANCE_COOLDOWN_PORT,
  startBinanceCooldownServer,
} from "./services/binanceCooldownHttp";

let server: ReturnType<typeof startBinanceCooldownServer>;
const endpoint = `http://${BINANCE_COOLDOWN_HOST}:${BINANCE_COOLDOWN_PORT}/internal/binance/cooldown`;

beforeAll(async () => {
  server = startBinanceCooldownServer();
  if (!server.listening) {
    await new Promise<void>((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });
  }
});

afterAll(async () => {
  if (server.listening) await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
});

describe("dedicated internal Binance cooldown listener", () => {
  it("binds only 127.0.0.1:3100 and leaves public cooldown routes at 404", async () => {
    expect(server.address()).toMatchObject({
      address: "127.0.0.1",
      port: 3100,
      family: "IPv4",
    });
    expect(BINANCE_COOLDOWN_HOST).toBe("127.0.0.1");
    expect(BINANCE_COOLDOWN_PORT).toBe(3100);

    expect((await app.request("/internal/binance/cooldown?source=MAINNET")).status).toBe(404);
    expect((await app.request("/internal/binance/cooldown", { method: "POST" })).status).toBe(404);
  });

  it("serves cooldown state and bounded reports through the real internal listener", async () => {
    await binanceRequestBudget.recordResponse(
      "MAINNET",
      429,
      new Headers({ "Retry-After": "120" }),
      { code: -1003 },
    );
    const mainnet = await fetch(`${endpoint}?source=MAINNET`);
    const testnet = await fetch(`${endpoint}?source=TESTNET`);

    expect(mainnet.status).toBe(200);
    expect(mainnet.headers.get("Cache-Control")).toBe("no-store");
    expect(await mainnet.json()).toMatchObject({ reason: "HTTP 429" });
    expect(await testnet.json()).toBeNull();

    const bannedUntil = Date.now() + 180_000;
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        source: "TESTNET",
        status: 418,
        headers: { "Retry-After": "120" },
        body: { code: -1003, msg: `IP banned until ${bannedUntil}.` },
      }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await binanceRequestBudget.getCooldown("TESTNET")).toEqual({
      blockedUntil: bannedUntil,
      reason: "HTTP 418",
    });
  });
});

describe("Rust MOMENTUM source gate", () => {
  it("rejects both HTTP ingress routes when the active source is not MAINNET", async () => {
    engineMocks.isMomentumSourceAllowed.mockReturnValue(false);
    const bindings = { incoming: { socket: { remoteAddress: "127.0.0.1" } } } as never;
    const init = {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    };

    const candidate = await app.request("/v1/momentum/candidate", init, bindings);
    const frame = await app.request("/v1/momentum/frame", init, bindings);

    expect(candidate.status).toBe(403);
    expect(frame.status).toBe(403);
    expect(await candidate.json()).toEqual({ ok: false, reason: "Rust MOMENTUM 仅支持 MAINNET" });
    expect(await frame.json()).toEqual({ ok: false, reason: "Rust MOMENTUM 仅支持 MAINNET" });
    expect(engineMocks.receiveMomentumCandidate).not.toHaveBeenCalled();
    expect(engineMocks.receiveMomentumFrame).not.toHaveBeenCalled();
  });
});
