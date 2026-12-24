import { afterAll, expect, test } from "bun:test";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";

let root: string | undefined;
let entry: Promise<string> | undefined;

afterAll(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

async function runner() {
  if (!entry) {
    entry = (async () => {
      root = mkdtempSync(
        join(resolve(import.meta.dir, "../.."), ".worker-schedules-test-"),
      );
      const result = await Bun.build({
        entrypoints: [join(import.meta.dir, "../index.ts")],
        outdir: root,
        target: "node",
        format: "esm",
        naming: "cli.mjs",
        external: [
          "undici",
          "@openai/agents",
          "acorn",
          "busboy",
          "jsonc-parser",
          "smol-toml",
          "zod",
        ],
      });
      if (!result.success) throw new Error(result.logs.join("\n"));
      return join(root, "cli.mjs");
    })();
  }
  return entry;
}

async function run(args: string[], host: string) {
  const file = await runner();
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/API[_-]?KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|PRIVATE[_-]?KEY/i.test(key)) {
      delete env[key];
    }
  }
  env.XAPI_KEY = "synthetic-schedules-key";
  env.XAPI_API_HOST = host;
  return new Promise<{ code: number | null; stdout: string; stderr: string }>(
    (resolveResult, reject) => {
      const child = spawn("node", [file, "workers", ...args], {
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolveResult({ code, stdout, stderr });
      });
    },
  );
}

async function fixture() {
  const calls: Array<{ method: string | undefined; path: string; body: string }> =
    [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      calls.push({ method: req.method, path: req.url!, body });
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "sched-1", ...JSON.parse(body) }));
    });
  });
  await new Promise<void>((resolveListen) =>
    server.listen(0, "127.0.0.1", resolveListen),
  );
  return {
    calls,
    host: `127.0.0.1:${(server.address() as any).port}`,
    close: () =>
      new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
        server.closeAllConnections();
      }),
  };
}

test("workers schedules create omits maxRetries when --max-retries is not provided", async () => {
  const f = await fixture();
  try {
    const result = await run(
      [
        "schedules",
        "create",
        "worker-1",
        "--name",
        "heartbeat",
        "--cron",
        "*/15 * * * *",
        "--env",
        "production",
        "--path",
        "/cron",
      ],
      f.host,
    );
    expect(result.code).toBe(0);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0].method).toBe("POST");
    expect(f.calls[0].path).toEndWith("/worker-1/schedules");
    const payload = JSON.parse(f.calls[0].body);
    expect(payload).toEqual({
      name: "heartbeat",
      cron: "*/15 * * * *",
      environment: "production",
      path: "/cron",
      timezone: "UTC",
      method: "POST",
      timeoutMs: 30000,
    });
    expect("maxRetries" in payload).toBe(false);
  } finally {
    await f.close();
  }
}, 30_000);

test("workers schedules create forwards explicit --max-retries 0 and integer values", async () => {
  const f = await fixture();
  try {
    for (const value of ["0", "3"]) {
      const result = await run(
        [
          "schedules",
          "create",
          "worker-1",
          "--name",
          "heartbeat",
          "--cron",
          "*/15 * * * *",
          "--env",
          "preview",
          "--path",
          "/cron",
          "--max-retries",
          value,
          "--timeout-ms",
          "45000",
        ],
        f.host,
      );
      expect(result.code).toBe(0);
    }
    expect(f.calls).toHaveLength(2);
    expect(JSON.parse(f.calls[0].body).maxRetries).toBe(0);
    expect(JSON.parse(f.calls[1].body)).toMatchObject({
      maxRetries: 3,
      timeoutMs: 45000,
    });
  } finally {
    await f.close();
  }
}, 30_000);

test("workers schedules create rejects invalid --max-retries and --timeout-ms before HTTP", async () => {
  const f = await fixture();
  try {
    for (const extra of [
      ["--max-retries", ""],
      ["--max-retries", "abc"],
      ["--max-retries", "-1"],
      ["--max-retries", "6"],
      ["--timeout-ms", ""],
      ["--timeout-ms", "500"],
    ]) {
      const result = await run(
        [
          "schedules",
          "create",
          "worker-1",
          "--name",
          "heartbeat",
          "--cron",
          "*/15 * * * *",
          "--env",
          "preview",
          "--path",
          "/cron",
          ...extra,
        ],
        f.host,
      );
      expect(result.code).toBe(1);
    }
    expect(f.calls).toHaveLength(0);
  } finally {
    await f.close();
  }
}, 30_000);
