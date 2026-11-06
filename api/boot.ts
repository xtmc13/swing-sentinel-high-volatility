import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { HttpBindings } from "@hono/node-server";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { appRouter } from "./router";
import { createContext } from "./context";
import { env } from "./lib/env";
import { log } from "./lib/logger";
import { handleClientLog } from "./lib/clientlog";
import { REQUEST_ID_HEADER, runWithRequestId } from "./lib/requestcontext";
import { installProductionShutdown } from "./lib/processShutdown";
import { credentialBodyLimit } from "./lib/httpLimits";
import { stopProductionLiveServices } from "./live/productionSingleton";
import { engine, startAutomation } from "./services/engine";
import { binanceRequestBudget } from "./services/binanceRequestBudget";
import {
  isLoopbackRemoteAddress,
  type MomentumCandidate,
  type MomentumFeatureFrame,
} from "./services/momentum";

startAutomation();

const app = new Hono<{ Bindings: HttpBindings }>();

// One middleware for both halves of request observability, because they need the
// same scope and the same id:
//   - G3 correlation: mint a request id, echo it on the response header (what the
//     browser logger reads), and run the rest of the request inside it so every
//     server log line carries it.
//   - G4 access log: one line per request with method/path/status/duration, so
//     "who called what and how long did it take" is answerable. Until now only
//     failures were logged at all, and success left no trace.
// /api/log is skipped: it is the browser's log sink, and an access line per
// POSTed batch would be self-amplifying noise in the very file it writes.
app.use("*", async (c, next) => {
  const requestId = crypto.randomUUID();
  if (c.req.path === "/api/log") {
    await next();
    return;
  }
  const start = Date.now();
  await runWithRequestId(requestId, async () => {
    await next();
    // Set the header AFTER next(): the tRPC route hands Hono a raw Response
    // built by fetchRequestHandler, which carries its own headers, so a
    // c.header() called before dispatch is dropped on that path. Setting it on
    // the resolved c.res covers every route, including the tRPC one.
    c.res.headers.set(REQUEST_ID_HEADER, requestId);
    // Only /api/* is logged. In production serveStaticFiles() registers a
    // catch-all AFTER this middleware, so a page load pulls in every asset as
    // its own request — logging those would bury the API calls the agent reads
    // this file for, and inflate the log for no diagnostic gain.
    if (!c.req.path.startsWith("/api/")) return;
    log.info("request", {
      method: c.req.method,
      path: c.req.path,
      status: c.res.status,
      durationMs: Date.now() - start,
    });
  });
});

app.post(
  "/v1/momentum/candidate",
  bodyLimit({ maxSize: 64 * 1024, onError: (c) => c.body(null, 413) }),
  async (c) => {
    if (!isLoopbackRemoteAddress(c.env?.incoming?.socket?.remoteAddress)) {
      return c.json({ ok: false, reason: "仅允许回环候选接收" }, 403);
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ ok: false, reason: "候选 JSON 无效" }, 400);
    }
    return c.json(await engine.receiveMomentumCandidate(body as MomentumCandidate));
  },
);

app.post(
  "/v1/momentum/frame",
  bodyLimit({ maxSize: 64 * 1024, onError: (c) => c.body(null, 413) }),
  async (c) => {
    if (!isLoopbackRemoteAddress(c.env?.incoming?.socket?.remoteAddress)) {
      return c.json({ ok: false, reason: "仅允许回环特征接收" }, 403);
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ ok: false, reason: "特征 JSON 无效" }, 400);
    }
    await engine.receiveMomentumFrame(body as MomentumFeatureFrame);
    return c.json({ ok: true });
  },
);

app.post(
  "/internal/binance/cooldown",
  bodyLimit({ maxSize: 16 * 1024, onError: (c) => c.body(null, 413) }),
  async (c) => {
    if (!isLoopbackRemoteAddress(c.env?.incoming?.socket?.remoteAddress)) {
      return c.json({ error: "Loopback only" }, 403);
    }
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

app.get("/internal/binance/cooldown", async (c) => {
  if (!isLoopbackRemoteAddress(c.env?.incoming?.socket?.remoteAddress)) {
    return c.json({ error: "Loopback only" }, 403);
  }
  const source = c.req.query("source");
  if (source !== "MAINNET" && source !== "TESTNET") {
    return c.json({ error: "Invalid Binance data source" }, 400);
  }
  c.header("Cache-Control", "no-store");
  return c.json(await binanceRequestBudget.getCooldown(source));
});

// Scoped to the tRPC route, NOT global: on the dev server (@hono/vite-dev-server)
// a global bodyLimit breaks bodyless requests. Hono's bodyLimit reads any truthy
// request stream to the end and then rebuilds the Request with `new Request(raw,
// { body, duplex: "half" })`; the dev server's Response/Request class makes that
// rebuild throw `TypeError: Cannot read private member #state ...`, so every
// bodyless request (DELETE/PATCH on the app's own REST routes) 500s at dispatch.
// /api/log keeps its own 64KB caps in lib/clientlog.ts, so it needs no middleware.
app.use("/api/trpc/*", credentialBodyLimit);
app.use("/api/trpc/*", bodyLimit({ maxSize: 50 * 1024 * 1024 }));
app.use("/api/trpc/*", async (c) => {
  return fetchRequestHandler({
    endpoint: "/api/trpc",
    req: c.req.raw,
    router: appRouter,
    createContext,
  });
});
// Browser-side log sink (see lib/clientlog.ts). Must be registered before the
// /api/* 404 catch-all below. bodyLimit guards it too: lib/clientlog.ts caps the
// body itself, but only AFTER Hono has read it into memory, and this route sits
// on the public preview URL — the cap has to bite before the read.
app.post(
  "/api/log",
  bodyLimit({ maxSize: 64 * 1024, onError: (c) => c.body(null, 413) }),
  handleClientLog,
);
app.all("/api/*", (c) => c.json({ error: "Not Found" }, 404));

// Unhandled request errors must reach /tmp/kimi-logs/app.log, not just stdout:
// that file is what the building agent reads when a preview 500s, and without
// this the log looks clean while the request actually failed. Response stays a
// generic 500 (no stack leaked to the caller); the detail goes to the log only.
app.onError((err, c) => {
  log.error("unhandled request error", {
    method: c.req.method,
    path: c.req.path,
    error: err instanceof Error ? err.message : String(err),
    stack: err instanceof Error ? err.stack : undefined,
  });
  return c.json({ error: "Internal Server Error" }, 500);
});

export default app;

if (env.isProduction) {
  installProductionShutdown(process, stopProductionLiveServices, (code) => process.exit(code));
  const { serve } = await import("@hono/node-server");
  const { serveStaticFiles } = await import("./lib/vite");
  serveStaticFiles(app);

  const port = parseInt(process.env.PORT || "3000");
  serve({ fetch: app.fetch, port }, () => {
    log.info(`Server running on http://localhost:${port}/`);
  });
}
