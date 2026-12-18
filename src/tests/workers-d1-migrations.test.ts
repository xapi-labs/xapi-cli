import { afterEach, expect, test } from "bun:test";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  planD1Migrations,
  publicD1MigrationPlan,
  applyD1Migrations,
  D1MigrationError,
  MAX_D1_SQL_STATEMENT_BYTES,
  splitSqlStatements,
} from "../workers-d1-migrations.ts";
import { nativeDeploymentPlan } from "../workers-native-deployment.ts";
import { importWranglerProject } from "../workers-wrangler-import.ts";
import { loadWorkerProject } from "../workers-project.ts";
import { HttpError } from "../client.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});
function fixture(extra: Record<string, unknown> = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "xapi-d1-explicit-")));
  roots.push(root);
  writeFileSync(
    join(root, "wrangler.jsonc"),
    JSON.stringify({
      name: "d1-explicit",
      main: "worker.js",
      d1_databases: [
        { binding: "DB", migrations_dir: "preview-sql", ...extra },
      ],
      env: {
        production: {
          d1_databases: [
            {
              binding: "DB",
              migrations_dir: "production-sql",
              migrations_table: "prod_migrations",
            },
          ],
        },
      },
    }),
  );
  writeFileSync(
    join(root, "worker.js"),
    "export default {fetch(){return new Response('ok')}}",
  );
  const imported = importWranglerProject({
    cwd: root,
    wranglerPath: "wrangler.jsonc",
  });
  expect(imported.wrote).toBe(true);
  return { root, project: loadWorkerProject(root) };
}
function sql(root: string, directory: string, name: string, content: string) {
  mkdirSync(join(root, directory), { recursive: true });
  writeFileSync(join(root, directory, name), content);
}

test("deployment planning ignores missing SQL directories and unsupported migration patterns", () => {
  const { project } = fixture({ migrations_pattern: "**/*.sql" });
  expect(nativeDeploymentPlan(project, "preview").d1Migrations).toEqual([
    {
      bindingName: "DB",
      execution: "EXPLICIT_COMMAND",
      command: "xapi workers d1 migrations plan --binding DB --env preview",
    },
  ]);
  expect(() => planD1Migrations(project, "preview", "DB")).toThrow(
    "migrations_pattern",
  );
});

test("explicit plans scope files to binding/environment, freeze SQL hashes, and omit SQL publicly", () => {
  const { root, project } = fixture();
  sql(root, "preview-sql", "0002.sql", "SELECT 2;");
  sql(root, "preview-sql", "0001.sql", "SELECT 1;");
  sql(root, "production-sql", "0003.sql", "SELECT 3;");
  const preview = planD1Migrations(project, "preview", "DB");
  expect(preview.migrations.map((item) => item.name)).toEqual([
    "0001.sql",
    "0002.sql",
  ]);
  expect(preview.migrations[0].sha256).toBe(
    createHash("sha256").update("SELECT 1;").digest("hex"),
  );
  expect(publicD1MigrationPlan(preview).remoteStatus).toBe("NOT_CHECKED");
  expect(publicD1MigrationPlan(preview).migrations[0]).not.toHaveProperty(
    "sql",
  );
  expect(planD1Migrations(project, "production", "DB").migrations).toEqual([
    expect.objectContaining({
      name: "0003.sql",
      table: "prod_migrations",
      sql: "SELECT 3;",
    }),
  ]);
  expect(() => planD1Migrations(project, "preview", "OTHER")).toThrow(
    "Expected one Wrangler D1 binding",
  );
});

test("explicit plan validates SQL paths, but normal deployment does not parse SQL", () => {
  const { root, project } = fixture();
  sql(root, "preview-sql", "0001.sql", "");
  expect(() => nativeDeploymentPlan(project, "preview")).not.toThrow();
  expect(() => planD1Migrations(project, "preview", "DB")).toThrow(
    "Empty D1 migration",
  );
  rmSync(join(root, "preview-sql", "0001.sql"));
  const outside = realpathSync(mkdtempSync(join(tmpdir(), "xapi-d1-outside-")));
  roots.push(outside);
  writeFileSync(join(outside, "0001.sql"), "SELECT 1;");
  symlinkSync(join(outside, "0001.sql"), join(root, "preview-sql", "0001.sql"));
  expect(() => planD1Migrations(project, "preview", "DB")).toThrow();
});

test("apply keeps remote receipts and original HTTP status, stops without retrying uncertain SQL", async () => {
  const { root, project } = fixture();
  sql(root, "production-sql", "0001.sql", "SELECT 1;");
  sql(root, "production-sql", "0002.sql", "SELECT 2;");
  const calls: string[] = [];
  const first = { status: "ALREADY_APPLIED", remote: true, sha256: null };
  const failure = new HttpError(409, "d1_migration_result_unconfirmed");
  try {
    await applyD1Migrations(
      {
        async listWorkerResources(_options, worker, env) {
          expect(worker).toBe("worker");
          expect(env).toBe("production");
          return [
            {
              id: "prod-db",
              type: "D1_DATABASE",
              bindingName: "DB",
              status: "ACTIVE",
            },
          ];
        },
        async applyWorkerD1Migration(_options, _worker, env, id, input) {
          expect(env).toBe("production");
          expect(id).toBe("prod-db");
          calls.push(String(input.name));
          if (calls.length === 2) throw failure;
          return first;
        },
      },
      { apiHost: "api.test.xapi.to", apiKey: "test" },
      "worker",
      planD1Migrations(project, "production", "DB"),
    );
    throw new Error("expected failure");
  } catch (error) {
    expect(error).toBeInstanceOf(D1MigrationError);
    const migrationError = error as D1MigrationError;
    expect(migrationError.cause).toBe(failure);
    expect(migrationError.details).toMatchObject({
      httpStatus: 409,
      failedMigration: "0002.sql",
      completed: [first],
    });
  }
  expect(calls).toEqual(["0001.sql", "0002.sql"]);
});

test("CLI local plan works without credentials, Worker ID, build, or API access", () => {
  const { root } = fixture();
  sql(root, "preview-sql", "0001.sql", "SELECT 1;");
  const config = readFileSync(join(root, "xapi.worker.json"), "utf8");
  writeFileSync(join(root, "custom.worker.json"), config);
  rmSync(join(root, "xapi.worker.json"));
  const entry = join(import.meta.dir, "..", "index.ts");
  const result = spawnSync(
    process.execPath,
    [
      entry,
      "workers",
      "d1",
      "migrations",
      "plan",
      "--binding",
      "DB",
      "--env",
      "preview",
      "--config",
      "custom.worker.json",
    ],
    {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        XAPI_KEY: "",
        XAPI_API_KEY: "",
        XAPI_API_HOST: "127.0.0.1:1",
        HOME: root,
      },
    },
  );
  expect(result.status).toBe(0);
  const plan = JSON.parse(result.stdout);
  expect(plan.remoteStatus).toBe("NOT_CHECKED");
  expect(plan.migrations).toHaveLength(1);
  expect(readFileSync(join(root, "custom.worker.json"), "utf8")).not.toContain(
    "workerId",
  );
});

test("apply refuses absent, initializing, or ambiguous bindings without sending SQL", async () => {
  const { root, project } = fixture();
  sql(root, "preview-sql", "0001.sql", "SELECT 1;");
  const plan = planD1Migrations(project, "preview", "DB");
  const resource = {
    id: "db",
    bindingName: "DB",
    type: "D1_DATABASE",
    status: "ACTIVE",
  };
  let writes = 0;
  for (const resources of [
    [],
    [{ ...resource, status: "PROVISIONING" }],
    [resource, { ...resource, id: "other" }],
  ]) {
    await expect(
      applyD1Migrations(
        {
          async listWorkerResources() {
            return resources;
          },
          async applyWorkerD1Migration() {
            writes++;
          },
        },
        { apiHost: "api.test.xapi.to", apiKey: "test" },
        "worker",
        plan,
      ),
    ).rejects.toThrow("Exactly one ACTIVE D1 binding");
  }
  expect(writes).toBe(0);
});

test("apply returns remote receipts in order using the frozen SQL snapshot", async () => {
  const { root, project } = fixture();
  sql(root, "preview-sql", "0001.sql", "SELECT 1;");
  sql(root, "preview-sql", "0002.sql", "SELECT 2;");
  const plan = planD1Migrations(project, "preview", "DB");
  sql(root, "preview-sql", "0001.sql", "SELECT 999;");
  const statements: unknown[] = [];
  const receipts = [
    { status: "ALREADY_APPLIED", remote: true },
    { status: "APPLIED", remote: true },
  ];
  const result = await applyD1Migrations(
    {
      async listWorkerResources() {
        return [
          {
            id: "db",
            bindingName: "DB",
            type: "D1_DATABASE",
            status: "ACTIVE",
          },
        ];
      },
      async applyWorkerD1Migration(_o, _w, _e, _r, input) {
        statements.push(input.sql);
        return receipts[statements.length - 1];
      },
    },
    { apiHost: "api.test.xapi.to", apiKey: "test" },
    "worker",
    plan,
  );
  expect(statements).toEqual(["SELECT 1;", "SELECT 2;"]);
  expect(result.completed).toEqual(receipts);
});

function hash(text: string) {
  return createHash("sha256").update(text).digest("hex");
}
const activeDb = [{ id: "db", type: "D1_DATABASE", bindingName: "DB", status: "ACTIVE" }];

test("apply reads the remote ledger once and sends only files that still need the backend", async () => {
  const { root, project } = fixture();
  for (const [name, body] of [["0001.sql", "SELECT 1;"], ["0002.sql", "SELECT 2;"], ["0003.sql", "SELECT 3;"], ["0004.sql", "SELECT 4;"], ["0005.sql", "SELECT 5;"]])
    sql(root, "preview-sql", name, body);
  const sent: string[] = [];
  const listed: string[] = [];
  const result = await applyD1Migrations(
    {
      async listWorkerResources() { return activeDb; },
      async listWorkerD1Migrations(_o, worker, env, id, table) {
        listed.push(`${worker}/${env}/${id}/${table}`);
        return {
          applied: [
            { name: "0001.sql", sha256: hash("SELECT 1;") },
            { name: "0002.sql", sha256: null },
            { name: "0003.sql", sha256: "edited-since" },
            { name: "0004.sql", sha256: hash("SELECT 4;") },
          ],
          unsettled: ["0004.sql"],
        };
      },
      async applyWorkerD1Migration(_o, _w, _e, _r, input) {
        sent.push(String(input.name));
        return { name: input.name, status: "APPLIED", remote: true };
      },
    },
    { apiHost: "api.test.xapi.to", apiKey: "test" },
    "worker",
    planD1Migrations(project, "preview", "DB"),
  );
  expect(listed).toEqual(["worker/preview/db/d1_migrations"]);
  // Same hash and a Wrangler row are skipped; a changed file and an open attempt still go.
  expect(sent).toEqual(["0003.sql", "0004.sql", "0005.sql"]);
  expect(result).toMatchObject({ remoteLedger: "CHECKED", skipped: 2 });
  expect(result.completed.map((item: any) => item.name)).toEqual(["0001.sql", "0002.sql", "0003.sql", "0004.sql", "0005.sql"]);
});

test("apply falls back to sending every file when the backend has no ledger route", async () => {
  const { root, project } = fixture();
  sql(root, "preview-sql", "0001.sql", "SELECT 1;");
  sql(root, "preview-sql", "0002.sql", "SELECT 2;");
  const sent: string[] = [];
  const result = await applyD1Migrations(
    {
      async listWorkerResources() { return activeDb; },
      async listWorkerD1Migrations() { throw new HttpError(404, "Cannot GET"); },
      async applyWorkerD1Migration(_o, _w, _e, _r, input) {
        sent.push(String(input.name));
        return { name: input.name, status: "ALREADY_APPLIED", remote: true };
      },
    },
    { apiHost: "api.test.xapi.to", apiKey: "test" },
    "worker",
    planD1Migrations(project, "preview", "DB"),
  );
  expect(sent).toEqual(["0001.sql", "0002.sql"]);
  expect(result).toMatchObject({ remoteLedger: "UNAVAILABLE", skipped: 0 });
});

test("apply resends after a dropped connection and waits out a pending earlier attempt", async () => {
  const previous = process.env.XAPI_RETRY_BASE_MS;
  process.env.XAPI_RETRY_BASE_MS = "1";
  try {
    const { root, project } = fixture();
    sql(root, "preview-sql", "0001.sql", "SELECT 1;");
    sql(root, "preview-sql", "0002.sql", "SELECT 2;");
    const answers: Array<() => unknown> = [
      () => { throw new TypeError("fetch failed"); },
      () => ({ name: "0001.sql", status: "APPLIED", remote: true }),
      () => { throw new HttpError(409, "pending", undefined, { code: "d1_migration_result_pending" }); },
      () => { throw new HttpError(409, "busy", undefined, { code: "worker_control_operation_pending" }); },
      () => ({ name: "0002.sql", status: "ALREADY_APPLIED", remote: true }),
    ];
    const result = await applyD1Migrations(
      {
        async listWorkerResources() { return activeDb; },
        async applyWorkerD1Migration() { return answers.shift()!(); },
      },
      { apiHost: "api.test.xapi.to", apiKey: "test" },
      "worker",
      planD1Migrations(project, "preview", "DB"),
    );
    expect(answers).toHaveLength(0);
    expect(result.completed).toEqual([
      { name: "0001.sql", status: "APPLIED", remote: true, retries: 1 },
      { name: "0002.sql", status: "ALREADY_APPLIED", remote: true, retries: 2 },
    ]);
  } finally {
    if (previous === undefined) delete process.env.XAPI_RETRY_BASE_MS;
    else process.env.XAPI_RETRY_BASE_MS = previous;
  }
});

test("apply gives up after three transient failures and never retries an unconfirmed result", async () => {
  const previous = process.env.XAPI_RETRY_BASE_MS;
  process.env.XAPI_RETRY_BASE_MS = "1";
  try {
    const { root, project } = fixture();
    sql(root, "preview-sql", "0001.sql", "SELECT 1;");
    let calls = 0;
    await expect(applyD1Migrations(
      {
        async listWorkerResources() { return activeDb; },
        async applyWorkerD1Migration() { calls++; throw new HttpError(503, "unavailable"); },
      },
      { apiHost: "api.test.xapi.to", apiKey: "test" },
      "worker",
      planD1Migrations(project, "preview", "DB"),
    )).rejects.toBeInstanceOf(D1MigrationError);
    expect(calls).toBe(4);
    calls = 0;
    await expect(applyD1Migrations(
      {
        async listWorkerResources() { return activeDb; },
        async applyWorkerD1Migration() {
          calls++;
          throw new HttpError(409, "unconfirmed", undefined, { code: "d1_migration_result_unconfirmed" });
        },
      },
      { apiHost: "api.test.xapi.to", apiKey: "test" },
      "worker",
      planD1Migrations(project, "preview", "DB"),
    )).rejects.toBeInstanceOf(D1MigrationError);
    expect(calls).toBe(1);
  } finally {
    if (previous === undefined) delete process.env.XAPI_RETRY_BASE_MS;
    else process.env.XAPI_RETRY_BASE_MS = previous;
  }
});

test("conflict waits do not consume transient retry attempts in applyD1Migrations", async () => {
  const previous = process.env.XAPI_RETRY_BASE_MS;
  process.env.XAPI_RETRY_BASE_MS = "1";
  try {
    const { root, project } = fixture();
    sql(root, "preview-sql", "0001.sql", "SELECT 1;");
    const answers: Array<() => unknown> = [
      () => { throw new HttpError(409, "busy-1", undefined, { code: "worker_control_operation_pending" }); },
      () => { throw new HttpError(409, "busy-2", undefined, { code: "worker_control_operation_pending" }); },
      () => { throw new HttpError(409, "busy-3", undefined, { code: "worker_control_operation_pending" }); },
      () => { throw new HttpError(409, "busy-4", undefined, { code: "d1_migration_result_pending" }); },
      () => { throw new HttpError(503, "transient-1"); },
      () => { throw new HttpError(503, "transient-2"); },
      () => ({ name: "0001.sql", status: "APPLIED", remote: true }),
    ];
    const result = await applyD1Migrations(
      {
        async listWorkerResources() { return activeDb; },
        async applyWorkerD1Migration() { return answers.shift()!(); },
      },
      { apiHost: "api.test.xapi.to", apiKey: "test" },
      "worker",
      planD1Migrations(project, "preview", "DB"),
    );
    expect(answers).toHaveLength(0);
    expect(result.completed).toEqual([
      { name: "0001.sql", status: "APPLIED", remote: true, retries: 6 },
    ]);
  } finally {
    if (previous === undefined) delete process.env.XAPI_RETRY_BASE_MS;
    else process.env.XAPI_RETRY_BASE_MS = previous;
  }
});

test("splitSqlStatements respects quotes, comments, and CREATE TRIGGER BEGIN...END blocks", () => {
  const script = `
    -- leading comment; not a statement
    INSERT INTO notes(body) VALUES ('semi;colon''s ok');
    /* block ; comment */
    CREATE TRIGGER trg_audit AFTER INSERT ON notes
    BEGIN
      INSERT INTO log(msg) VALUES (CASE WHEN NEW.body = '' THEN 'empty;' ELSE NEW.body END);
      UPDATE stats SET count = count + 1;
    END;
    SELECT 1;
  `;
  const statements = splitSqlStatements(script);
  expect(statements).toHaveLength(3);
  expect(statements[0]).toContain("'semi;colon''s ok'");
  expect(statements[1]).toContain("CREATE TRIGGER trg_audit");
  expect(statements[1]).toContain("UPDATE stats SET count = count + 1;");
  expect(statements[2]).toBe("SELECT 1");
});

test("planD1Migrations rejects single SQL statements over 100 KB while allowing multi-statement files over 100 KB", () => {
  const { root, project } = fixture();
  const oversized = `INSERT INTO t(v) VALUES ('${"a".repeat(MAX_D1_SQL_STATEMENT_BYTES)}');`;
  sql(root, "preview-sql", "0001_big.sql", oversized);
  expect(() => planD1Migrations(project, "preview", "DB")).toThrow(
    "exceeding Cloudflare D1's 100 KB",
  );

  // Multiple 40 KB statements totaling ~120 KB remain valid per Cloudflare D1 limits.
  const chunk = `INSERT INTO t(v) VALUES ('${"b".repeat(40 * 1024)}');\n`;
  sql(root, "preview-sql", "0001_big.sql", chunk.repeat(3));
  const plan = planD1Migrations(project, "preview", "DB");
  expect(plan.migrations[0].statementCount).toBe(3);
  expect(plan.migrations[0].sizeBytes).toBeGreaterThan(MAX_D1_SQL_STATEMENT_BYTES);
});

test("apply captures preMigrationBookmark once before first pending migration and preserves it on failure", async () => {
  const { root, project } = fixture();
  sql(root, "preview-sql", "0001.sql", "SELECT 1;");
  sql(root, "preview-sql", "0002.sql", "SELECT 2;");
  const plan = planD1Migrations(project, "preview", "DB");
  const events: string[] = [];
  const result = await applyD1Migrations(
    {
      async listWorkerResources() { return activeDb; },
      async listWorkerD1Migrations() {
        return { applied: [{ name: "0001.sql", sha256: plan.migrations[0].sha256 }], unsettled: [] };
      },
      async getWorkerD1TimeTravelBookmark() {
        events.push("bookmark");
        return { bookmark: "bm-pre-migration" };
      },
      async applyWorkerD1Migration(_o, _w, _e, _r, input) {
        events.push(`apply:${input.name}`);
        return { status: "APPLIED", remote: true };
      },
    },
    { apiHost: "api.test.xapi.to", apiKey: "test" },
    "worker",
    plan,
  );
  expect(events).toEqual(["bookmark", "apply:0002.sql"]);
  expect(result.skipped).toBe(1);
  expect(result.preMigrationBookmark).toBe("bm-pre-migration");
  expect(result.restoreCommand).toContain("--bookmark bm-pre-migration");

  try {
    await applyD1Migrations(
      {
        async listWorkerResources() { return activeDb; },
        async getWorkerD1TimeTravelBookmark() {
          return { bookmark: "bm-before-fail" };
        },
        async applyWorkerD1Migration() {
          throw new HttpError(400, "syntax error");
        },
      },
      { apiHost: "api.test.xapi.to", apiKey: "test" },
      "worker",
      plan,
    );
    throw new Error("expected failure");
  } catch (error) {
    expect(error).toBeInstanceOf(D1MigrationError);
    expect((error as D1MigrationError).details).toMatchObject({
      preMigrationBookmark: "bm-before-fail",
      restoreCommand: expect.stringContaining("--bookmark bm-before-fail"),
    });
  }
});

test("apply skips bookmark fetch when all migrations are skipped and degrades cleanly on 404 legacy backend", async () => {
  const { root, project } = fixture();
  sql(root, "preview-sql", "0001.sql", "SELECT 1;");
  const plan = planD1Migrations(project, "preview", "DB");
  let bookmarkCalls = 0;
  const skippedRes = await applyD1Migrations(
    {
      async listWorkerResources() { return activeDb; },
      async listWorkerD1Migrations() {
        return { applied: [{ name: "0001.sql", sha256: plan.migrations[0].sha256 }], unsettled: [] };
      },
      async getWorkerD1TimeTravelBookmark() {
        bookmarkCalls++;
        return { bookmark: "should-not-be-called" };
      },
      async applyWorkerD1Migration() {
        throw new Error("should not apply");
      },
    },
    { apiHost: "api.test.xapi.to", apiKey: "test" },
    "worker",
    plan,
  );
  expect(bookmarkCalls).toBe(0);
  expect(skippedRes.skipped).toBe(1);
  expect(skippedRes.preMigrationBookmark).toBeNull();

  const legacyRes = await applyD1Migrations(
    {
      async listWorkerResources() { return activeDb; },
      async getWorkerD1TimeTravelBookmark() {
        throw new HttpError(404, "Cannot GET .../d1/time-travel/bookmark");
      },
      async applyWorkerD1Migration() {
        return { status: "APPLIED", remote: true };
      },
    },
    { apiHost: "api.test.xapi.to", apiKey: "test" },
    "worker",
    plan,
  );
  expect(legacyRes.preMigrationBookmark).toBeNull();
  expect(legacyRes.completed).toHaveLength(1);
});
