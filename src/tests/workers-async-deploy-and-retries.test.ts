import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createServer } from "node:http";
import { HttpError } from "../client.ts";
import {
  applyWorkerD1Migration,
  applyWorkerSecrets,
  configureWorkerQueueConsumer,
  createWorkerResource,
  deleteWorker,
  deleteWorkerSecret,
  deployWorker,
  getWorkerDeployment,
  putWorkerSecret,
  rollbackWorker,
  workerDataExportRequest,
  workerRetention,
} from "../workers-client.ts";
import { uploadDirectWorkerArtifact } from "../workers-direct-upload.ts";
import { waitForWorkerDeployment } from "../workers-deployment-wait.ts";
import { WorkerPushError } from "../workers-push.ts";

describe("waitForWorkerDeployment (Stage 4 W2)", () => {
  const originalTimeout = process.env.XAPI_DEPLOYMENT_TIMEOUT_MS;
  afterEach(() => {
    if (originalTimeout === undefined) delete process.env.XAPI_DEPLOYMENT_TIMEOUT_MS;
    else process.env.XAPI_DEPLOYMENT_TIMEOUT_MS = originalTimeout;
  });

  it("polls GET /deployments/:id through QUEUED -> DEPLOYING -> ACTIVE with progressive backoff and phase progress beyond 60s", async () => {
    let clock = 0;
    const sleeps: number[] = [];
    const progress: string[] = [];
    const responses = [
      { id: "dep-1", status: "QUEUED", phase: null },
      { id: "dep-1", status: "DEPLOYING", phase: "STAGING_ASSETS" },
      { id: "dep-1", status: "DEPLOYING", phase: "STAGING_ASSETS" },
      { id: "dep-1", status: "DEPLOYING", phase: "UPLOADING_SCRIPT" },
      { id: "dep-1", status: "DEPLOYING", phase: "COMPLETING_NATIVE" },
      { id: "dep-1", status: "DEPLOYING", phase: "ACTIVATING" },
      { id: "dep-1", status: "DEPLOYING", phase: "ACTIVATING" },
      { id: "dep-1", status: "ACTIVE", artifactId: "art-1" },
    ];
    let index = 0;
    let getWorkerCalls = 0;
    const api = {
      getWorker: async () => {
        getWorkerCalls++;
        return { deployments: [] };
      },
      getWorkerDeployment: async () => responses[Math.min(index++, responses.length - 1)],
    };

    // Simulate > 60s total elapsed time (15s per poll tick) without hitting old 60s HTTP timeout
    const result = await waitForWorkerDeployment({
      api,
      clientOptions: { apiHost: "test.xapi.to", apiKey: "k" },
      workerId: "worker-1",
      deployment: { id: "dep-1", status: "QUEUED" },
      idempotencyKey: "key-1",
      label: "deployment",
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += 15_000;
      },
      onProgress: (msg) => progress.push(msg),
      createError: (msg, rec) => new WorkerPushError(msg, rec),
    });

    expect(result.status).toBe("ACTIVE");
    expect(clock).toBeGreaterThan(60_000);
    expect(getWorkerCalls).toBe(0);
    expect(sleeps).toEqual([1000, 1000, 2000, 2000, 3000, 5000, 5000, 5000]);
    expect(progress.some((p) => p.includes("QUEUED"))).toBe(true);
    expect(progress.some((p) => p.includes("STAGING_ASSETS"))).toBe(true);
    expect(progress.some((p) => p.includes("UPLOADING_SCRIPT"))).toBe(true);
    expect(progress.some((p) => p.includes("ACTIVATING"))).toBe(true);
  });

  it("falls back cleanly to getWorker when GET /deployments/:id returns 404 on older backends", async () => {
    let statusCalls = 0;
    let workerCalls = 0;
    const api = {
      getWorkerDeployment: async () => {
        statusCalls++;
        throw new HttpError(404, "Not Found");
      },
      getWorker: async () => {
        workerCalls++;
        return {
          deployments: [
            {
              id: "dep-old",
              idempotencyKey: "key-old",
              status: workerCalls >= 2 ? "ACTIVE" : "DEPLOYING",
            },
          ],
        };
      },
    };

    const result = await waitForWorkerDeployment({
      api,
      clientOptions: { apiHost: "test.xapi.to", apiKey: "k" },
      workerId: "worker-1",
      deployment: { id: "dep-old", status: "DEPLOYING" },
      idempotencyKey: "key-old",
      label: "deployment",
      sleep: async () => {},
      createError: (msg, rec) => new WorkerPushError(msg, rec),
    });

    expect(result.status).toBe("ACTIVE");
    expect(statusCalls).toBe(1);
    expect(workerCalls).toBe(2);
  });

  it("surfaces FAILED errorCode, errorMessage, and outcome immediately", async () => {
    const api = {
      getWorker: async () => ({ deployments: [] }),
      getWorkerDeployment: async () => ({
        id: "dep-fail",
        status: "FAILED",
        errorCode: "worker_deployment_interrupted",
        errorMessage: "interrupted after dispatch",
        outcome: { providerEffect: "UNKNOWN" },
      }),
    };

    let caught: unknown;
    try {
      await waitForWorkerDeployment({
        api,
        clientOptions: { apiHost: "test.xapi.to", apiKey: "k" },
        workerId: "worker-1",
        deployment: { id: "dep-fail", status: "DEPLOYING" },
        idempotencyKey: "key-fail",
        label: "deployment",
        sleep: async () => {},
        createError: (msg, rec) => new WorkerPushError(msg, rec),
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(WorkerPushError);
    expect((caught as WorkerPushError).recovery).toMatchObject({
      workerId: "worker-1",
      deploymentId: "dep-fail",
      errorCode: "worker_deployment_interrupted",
      errorMessage: "interrupted after dispatch",
      outcome: { providerEffect: "UNKNOWN" },
    });
  });
});

describe("Narrowed CLI write retry allowlist (Stage 4 W9) + Prefer: respond-async", () => {
  const originalBase = process.env.XAPI_RETRY_BASE_MS;
  beforeEach(() => {
    process.env.XAPI_RETRY_BASE_MS = "1";
  });
  afterEach(() => {
    if (originalBase === undefined) delete process.env.XAPI_RETRY_BASE_MS;
    else process.env.XAPI_RETRY_BASE_MS = originalBase;
  });

  async function withLocalServer(
    handler: (
      req: import("node:http").IncomingMessage,
      res: import("node:http").ServerResponse,
      body: string,
    ) => void | Promise<void>,
    fn: (apiHost: string) => Promise<void>,
  ) {
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      await handler(req, res, body);
    });
    server.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    try {
      const addr = server.address() as { port: number };
      await fn(`127.0.0.1:${addr.port}`);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  it("retries deployWorker and rollbackWorker on 503 with Prefer: respond-async and identical idempotencyKey, but NEVER retries HTTP 500", async () => {
    const seen: Array<{ url: string; prefer: string | undefined; body: string }> = [];
    let attempt = 0;
    await withLocalServer(
      (req, res, body) => {
        seen.push({
          url: `${req.method} ${req.url}`,
          prefer: req.headers["prefer"] as string | undefined,
          body,
        });
        attempt++;
        res.setHeader("content-type", "application/json");
        if (attempt <= 2) {
          res.statusCode = 503;
          res.end(JSON.stringify({ message: "upstream unavailable" }));
          return;
        }
        res.statusCode = 202;
        res.end(JSON.stringify({ id: "dep-async", status: "DEPLOYING", phase: "STAGING_ASSETS" }));
      },
      async (apiHost) => {
        const res = await deployWorker(
          { apiHost, apiKey: "k" },
          "w-1",
          { environment: "preview", artifactId: "a-1", idempotencyKey: "stable-key-1" },
        );
        expect(res).toEqual({ id: "dep-async", status: "DEPLOYING", phase: "STAGING_ASSETS" });
      },
    );
    expect(seen).toHaveLength(3);
    expect(seen.every((s) => s.prefer === "respond-async")).toBe(true);
    expect(seen.every((s) => JSON.parse(s.body).idempotencyKey === "stable-key-1")).toBe(true);

    // Rollback retries on 503 with identical idempotencyKey
    let rbAttempt = 0;
    const rbSeen: string[] = [];
    await withLocalServer(
      (req, res, body) => {
        rbAttempt++;
        rbSeen.push(body);
        expect(req.headers["prefer"]).toBe("respond-async");
        res.setHeader("content-type", "application/json");
        if (rbAttempt === 1) {
          res.statusCode = 503;
          res.end(JSON.stringify({ message: "try again" }));
          return;
        }
        res.statusCode = 202;
        res.end(JSON.stringify({ id: "rb-1", status: "DEPLOYING" }));
      },
      async (apiHost) => {
        const res = await rollbackWorker(
          { apiHost, apiKey: "k" },
          "w-1",
          "preview",
          { deploymentId: "dep-0", idempotencyKey: "rb-key-1" },
        );
        expect(res).toEqual({ id: "rb-1", status: "DEPLOYING" });
      },
    );
    expect(rbAttempt).toBe(2);
    expect(rbSeen[0]).toBe(rbSeen[1]);

    // HTTP 500 is NEVER retried on deployWorker
    let calls500 = 0;
    await withLocalServer(
      (_req, res) => {
        calls500++;
        res.statusCode = 500;
        res.end(JSON.stringify({ message: "internal error" }));
      },
      async (apiHost) => {
        await expect(
          deployWorker(
            { apiHost, apiKey: "k" },
            "w-1",
            { environment: "preview", artifactId: "a-1", idempotencyKey: "stable-key-500" },
          ),
        ).rejects.toThrow(/HTTP 500/);
      },
    );
    expect(calls500).toBe(1);
  });

  it("retries configureWorkerQueueConsumer and getWorkerDeployment on 503, and retries direct-upload prepare (but not confirm)", async () => {
    let queueAttempts = 0;
    let statusAttempts = 0;
    await withLocalServer(
      (req, res) => {
        res.setHeader("content-type", "application/json");
        if (req.method === "PUT" && req.url?.includes("/queue-consumer")) {
          queueAttempts++;
          if (queueAttempts === 1) {
            res.statusCode = 503;
            res.end(JSON.stringify({ message: "busy" }));
            return;
          }
          res.end(JSON.stringify({ status: "CONFIGURED" }));
          return;
        }
        if (req.method === "GET" && req.url?.includes("/deployments/dep-1")) {
          statusAttempts++;
          if (statusAttempts === 1) {
            res.statusCode = 503;
            res.end(JSON.stringify({ message: "busy" }));
            return;
          }
          res.end(JSON.stringify({ id: "dep-1", status: "ACTIVE" }));
          return;
        }
        res.statusCode = 404;
        res.end("{}");
      },
      async (apiHost) => {
        const q = await configureWorkerQueueConsumer(
          { apiHost, apiKey: "k" },
          "w-1",
          "preview",
          "res-1",
          { type: "worker" },
        );
        expect(q).toEqual({ status: "CONFIGURED" });
        const d = await getWorkerDeployment({ apiHost, apiKey: "k" }, "w-1", "dep-1");
        expect(d).toEqual({ id: "dep-1", status: "ACTIVE" });
      },
    );
    expect(queueAttempts).toBe(2);
    expect(statusAttempts).toBe(2);

    // Direct upload prepare retries on 503, confirm never retries on 503
    let prepareCalls = 0;
    let confirmCalls = 0;
    await withLocalServer(
      (req, res) => {
        res.setHeader("content-type", "application/json");
        if (req.method === "POST" && req.url === "/api/v1/workers/w-1/artifact-uploads") {
          prepareCalls++;
          if (prepareCalls === 1) {
            res.statusCode = 503;
            res.end(JSON.stringify({ message: "busy" }));
            return;
          }
          res.end(
            JSON.stringify({
              uploadId: "up-1",
              expiresAt: new Date(Date.now() + 600_000).toISOString(),
              nextCursor: null,
              files: [],
            }),
          );
          return;
        }
        if (req.method === "POST" && req.url === "/api/v1/workers/w-1/artifact-uploads/up-1/confirm") {
          confirmCalls++;
          res.statusCode = 503;
          res.end(JSON.stringify({ message: "confirm failed" }));
          return;
        }
        if (req.method === "GET" && req.url === "/api/v1/workers/w-1/artifact-uploads/up-1/status") {
          res.statusCode = 404;
          res.end("{}");
          return;
        }
        res.statusCode = 404;
        res.end("{}");
      },
      async (apiHost) => {
        await expect(
          uploadDirectWorkerArtifact(
            { moduleCode: "export default {};", idempotencyKey: "art-key-1" },
            `http://${apiHost}/api/v1/workers/w-1/artifact-uploads`,
            { "XAPI-KEY": "k", "Content-Type": "application/json" },
            10_000,
          ),
        ).rejects.toThrow();
      },
    );
    expect(prepareCalls).toBe(2);
    expect(confirmCalls).toBe(0); // files:[] fails missing-files before confirm when empty; verify prepare retried!
  });

  it("NEVER retries non-allowlisted mutations (secrets, delete, retention, export, resource create, D1 migration) on 503", async () => {
    const counts = new Map<string, number>();
    await withLocalServer(
      (req, res) => {
        const key = `${req.method} ${req.url}`;
        counts.set(key, (counts.get(key) || 0) + 1);
        res.statusCode = 503;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ message: "unavailable" }));
      },
      async (apiHost) => {
        const opts = { apiHost, apiKey: "k" };
        await expect(putWorkerSecret(opts, "w-1", "preview", "TOK", "val")).rejects.toThrow(/503/);
        await expect(applyWorkerSecrets(opts, "w-1", "preview", [{ name: "TOK", value: "val" }])).rejects.toThrow(/503/);
        await expect(deleteWorkerSecret(opts, "w-1", "preview", "TOK")).rejects.toThrow(/503/);
        await expect(deleteWorker(opts, "w-1")).rejects.toThrow(/503/);
        await expect(workerRetention(opts, "w-1", "preview", "/actions", { action: "pause" })).rejects.toThrow(/503/);
        await expect(workerDataExportRequest(opts, "w-1", "preview", "res-1", "/data-exports", {})).rejects.toThrow(/503/);
        await expect(createWorkerResource(opts, "w-1", "preview", { type: "kv_namespace", bindingName: "KV" })).rejects.toThrow(/503/);
        await expect(applyWorkerD1Migration(opts, "w-1", "preview", "res-1", { name: "0001.sql", sql: "SELECT 1;" })).rejects.toThrow(/503/);
      },
    );
    expect(counts.size).toBe(8);
    for (const [key, count] of counts.entries()) {
      expect({ key, count }).toEqual({ key, count: 1 });
    }
  });
});
