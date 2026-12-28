import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { IncomingMessage, Server } from "node:http";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { createTrackedAppRouteRequest } from "../packages/vinext/src/server/app-route-handler-runtime.js";
import { executeMiddleware } from "../packages/vinext/src/server/middleware-runtime.js";
import type { NextRequest } from "../packages/vinext/src/shims/server.js";

const IDENTITY_HANDLER_KEY = Symbol.for("vinext.test.nextRequestIdentityHandler");

type Identity = { ip: string | null; geo: NextRequest["geo"] | null };

function identityResponse(request: NextRequest): Response {
  return Response.json({ ip: request.ip ?? null, geo: request.geo ?? null });
}

function runIdentityMiddleware(request: Request) {
  return executeMiddleware({
    isProxy: false,
    module: { default: identityResponse },
    request,
  });
}

async function handleAppRequest(request: Request): Promise<Response> {
  const pathname = new URL(request.url).pathname;
  if (pathname === "/middleware") {
    const result = await runIdentityMiddleware(request);
    return result.response ?? new Response("middleware continued", { status: 500 });
  }
  if (pathname === "/route") {
    return identityResponse(createTrackedAppRouteRequest(request).request);
  }
  return new Response("not found", { status: 404 });
}

function createBuild(kind: "app" | "pages"): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `vinext-client-identity-${kind}-`));
  const distDir = path.join(root, "dist");
  fs.mkdirSync(path.join(distDir, "client"), { recursive: true });
  fs.mkdirSync(path.join(distDir, "server"), { recursive: true });
  const handler = `globalThis[Symbol.for(${JSON.stringify(IDENTITY_HANDLER_KEY.description)})]`;
  const source =
    kind === "app"
      ? [`export default (request) => ${handler}.app(request);`]
      : [
          "export const vinextConfig = {};",
          "export const hasMiddleware = true;",
          `export const runMiddleware = (request) => ${handler}.pagesMiddleware(request);`,
          "export async function renderPage() { return new Response('page'); }",
          "export async function handleApiRoute() { return new Response('api'); }",
        ];
  fs.writeFileSync(
    path.join(distDir, "server", kind === "app" ? "index.js" : "entry.js"),
    [...source, ""].join("\n"),
  );
  return root;
}

const SPOOFED_IDENTITY_HEADERS: Record<string, string> = {
  "cf-connecting-ip": "203.0.113.50",
  "x-real-ip": "203.0.113.50",
  "x-forwarded-for": "203.0.113.50, 198.51.100.23",
  "cf-ipcountry": "US",
  "cf-ipcity": "San Francisco",
  "cf-region": "California",
  "cf-iplatitude": "37.7",
  "cf-iplongitude": "-122.4",
  "x-vercel-ip-country": "US",
  "x-vercel-ip-city": "San Francisco",
  "x-vercel-ip-country-region": "CA",
  "x-vercel-ip-latitude": "37.7",
  "x-vercel-ip-longitude": "-122.4",
};

describe("NextRequest client identity on the Node production server", () => {
  const roots: string[] = [];
  const servers: Server[] = [];
  let appOrigin = "";
  let pagesOrigin = "";

  async function start(kind: "app" | "pages"): Promise<string> {
    const root = createBuild(kind);
    roots.push(root);
    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    const started = await startProdServer({
      host: "127.0.0.1",
      noCompression: true,
      outDir: path.join(root, "dist"),
      port: 0,
      silent: true,
    });
    servers.push(started.server);
    return `http://127.0.0.1:${started.port}`;
  }

  beforeAll(async () => {
    (globalThis as Record<symbol, unknown>)[IDENTITY_HANDLER_KEY] = {
      app: handleAppRequest,
      pagesMiddleware: runIdentityMiddleware,
    };
    appOrigin = await start("app");
    pagesOrigin = await start("pages");
  });

  afterAll(async () => {
    delete (globalThis as Record<symbol, unknown>)[IDENTITY_HANDLER_KEY];
    await Promise.all(
      servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
    );
    for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
  });

  async function fetchIdentity(url: string, init?: RequestInit): Promise<Identity> {
    const response = await fetch(url, init);
    expect(response.status).toBe(200);
    return (await response.json()) as Identity;
  }

  it.each([
    ["App Router middleware", () => `${appOrigin}/middleware`],
    ["App Router route handlers", () => `${appOrigin}/route`],
    ["Pages Router middleware", () => `${pagesOrigin}/`],
  ])("reports the socket peer to %s", async (_name, url) => {
    await expect(fetchIdentity(url())).resolves.toEqual({ ip: "127.0.0.1", geo: null });
  });

  it.each([
    ["App Router middleware", () => `${appOrigin}/middleware`],
    ["App Router route handlers", () => `${appOrigin}/route`],
    ["Pages Router middleware", () => `${pagesOrigin}/`],
  ])("ignores client-supplied IP and location headers in %s", async (_name, url) => {
    await expect(fetchIdentity(url(), { headers: SPOOFED_IDENTITY_HEADERS })).resolves.toEqual({
      ip: "127.0.0.1",
      geo: null,
    });
  });

  it("keeps the socket peer when middleware receives a cloned request body", async () => {
    await expect(
      fetchIdentity(`${appOrigin}/middleware`, {
        method: "POST",
        headers: SPOOFED_IDENTITY_HEADERS,
        body: "payload",
      }),
    ).resolves.toEqual({ ip: "127.0.0.1", geo: null });
  });
});

describe("resolveClientAddress", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  function incoming(headers: IncomingMessage["headers"]): IncomingMessage {
    return { headers, socket: { remoteAddress: "10.0.0.2" } } as unknown as IncomingMessage;
  }

  async function loadResolver() {
    vi.resetModules();
    const { resolveClientAddress } = await import("../packages/vinext/src/server/proxy-trust.js");
    return resolveClientAddress;
  }

  it("uses the socket peer and ignores forwarding headers without a trusted proxy", async () => {
    vi.stubEnv("VINEXT_TRUST_PROXY", "");
    vi.stubEnv("VINEXT_TRUSTED_HOSTS", "");
    const resolveClientAddress = await loadResolver();
    expect(
      resolveClientAddress(
        incoming({
          "x-forwarded-for": "203.0.113.50",
          "x-real-ip": "203.0.113.50",
          "cf-connecting-ip": "203.0.113.50",
        }),
      ),
    ).toBe("10.0.0.2");
  });

  it("uses the hop appended by a trusted proxy, not the client-supplied leftmost one", async () => {
    vi.stubEnv("VINEXT_TRUST_PROXY", "1");
    const resolveClientAddress = await loadResolver();
    expect(
      resolveClientAddress(
        incoming({
          "x-forwarded-for": "203.0.113.50, 198.51.100.23",
          "cf-connecting-ip": "203.0.113.50",
        }),
      ),
    ).toBe("198.51.100.23");
    expect(resolveClientAddress(incoming({}))).toBe("10.0.0.2");
  });

  it("treats VINEXT_TRUSTED_HOSTS as a trusted proxy", async () => {
    vi.stubEnv("VINEXT_TRUSTED_HOSTS", "example.com");
    const resolveClientAddress = await loadResolver();
    expect(
      resolveClientAddress(incoming({ "x-forwarded-for": "203.0.113.50, 198.51.100.23" })),
    ).toBe("198.51.100.23");
  });
});
