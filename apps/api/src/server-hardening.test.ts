import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "./app.js";
import { postgresPoolConfig } from "./db/pool.js";

/** Multi-user server hardening: extension-origin policy, request correlation, and the bounded PostgreSQL pool. */
let app: FastifyInstance;
afterEach(async () => app?.close());
const preflight = (origin: string) => app.inject({ method: "OPTIONS", url: "/api/v1/report-drafts", headers: { origin, "access-control-request-method": "POST" } });

describe("extension origin policy", () => {
  it("allow-list: only the configured extension IDs may call the API from a browser; never a wildcard", async () => {
    app = buildApp({ allowedOrigins: ["chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"], extensionOriginPolicy: "allow-list" });
    for (const allowed of ["chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"]) {
      expect((await preflight(allowed)).headers["access-control-allow-origin"]).toBe(allowed);
    }
    expect((await preflight("chrome-extension://cccccccccccccccccccccccccccccccc")).headers["access-control-allow-origin"]).toBeUndefined();
    expect((await preflight("https://evil.example")).headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("default (backward compatible): any Chrome extension, but never a website, and never '*'", async () => {
    app = buildApp({});
    expect((await preflight("chrome-extension://cccccccccccccccccccccccccccccccc")).headers["access-control-allow-origin"]).toBe("chrome-extension://cccccccccccccccccccccccccccccccc");
    const site = await preflight("https://evil.example");
    expect(site.headers["access-control-allow-origin"]).toBeUndefined();
    expect(site.headers["access-control-allow-origin"]).not.toBe("*");
  });
});

describe("request correlation", () => {
  it("echoes a well-formed x-request-id and replaces a malformed one", async () => {
    app = buildApp({});
    expect((await app.inject({ method: "GET", url: "/health", headers: { "x-request-id": "run-123:attempt-2" } })).headers["x-request-id"]).toBe("run-123:attempt-2");
    const generated = (await app.inject({ method: "GET", url: "/health", headers: { "x-request-id": "bad id with spaces <script>" } })).headers["x-request-id"];
    expect(generated).toMatch(/^[0-9a-f-]{36}$/);
    expect((await app.inject({ method: "GET", url: "/health" })).headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe("PostgreSQL pool settings", () => {
  it("is bounded with timeouts by default and configurable from the environment", () => {
    expect(postgresPoolConfig("postgres://x/y", {})).toMatchObject({ max: 10, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 10_000, statement_timeout: 30_000 });
    expect(postgresPoolConfig("postgres://x/y", { PG_POOL_MAX: "15", PG_CONNECTION_TIMEOUT_MS: "5000", PG_STATEMENT_TIMEOUT_MS: "60000" })).toMatchObject({ max: 15, connectionTimeoutMillis: 5000, statement_timeout: 60000 });
    expect(postgresPoolConfig("postgres://x/y", { PG_POOL_MAX: "-3" }).max).toBe(10);
  });
});
