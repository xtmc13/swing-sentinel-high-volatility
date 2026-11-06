import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { binanceRequestBudget } from "./binanceRequestBudget";

export const BINANCE_COOLDOWN_HOST = "127.0.0.1";
export const BINANCE_COOLDOWN_PORT = 3100;

const internalApp = new Hono();

internalApp.post(
  "/internal/binance/cooldown",
  bodyLimit({ maxSize: 16 * 1024, onError: (c) => c.body(null, 413) }),
  async (c) => {
    let input: { source?: unknown; status?: unknown; headers?: unknown; body?: unknown };
    try {
      input = await c.req.json();
    } catch {
      return c.json({ error: "Invalid cooldown report" }, 400);
    }
    const { source, status } = input;
    if ((source !== "MAINNET" && source !== "TESTNET") || (status !== 418 && status !== 429)
      || typeof input.headers !== "object" || input.headers === null || Array.isArray(input.headers)) {
      return c.json({ error: "Invalid cooldown report" }, 400);
    }
    const headers = new Headers();
    try {
      for (const [name, value] of Object.entries(input.headers)) {
        if (typeof value !== "string") throw new Error("Invalid header");
        headers.set(name, value);
      }
    } catch {
      return c.json({ error: "Invalid cooldown report" }, 400);
    }
    await binanceRequestBudget.recordResponse(source, status, headers, input.body);
    c.header("Cache-Control", "no-store");
    return c.json({ ok: true });
  },
);

internalApp.get("/internal/binance/cooldown", async (c) => {
  const source = c.req.query("source");
  if (source !== "MAINNET" && source !== "TESTNET") {
    return c.json({ error: "Invalid Binance data source" }, 400);
  }
  c.header("Cache-Control", "no-store");
  return c.json(await binanceRequestBudget.getCooldown(source));
});

export function startBinanceCooldownServer() {
  return serve({
    fetch: internalApp.fetch,
    hostname: BINANCE_COOLDOWN_HOST,
    port: BINANCE_COOLDOWN_PORT,
  });
}
