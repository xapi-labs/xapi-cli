import { createHash } from "node:crypto";
import {
  existsSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import { relative, resolve } from "node:path";
import { z } from "zod";
import {
  HttpError,
  RETRY_AFTER_MAX_WAIT_MS,
  RequestTimeoutError,
  backoffDelayMs,
  isRetryableRequestError,
} from "./client.ts";
import {
  type LoadedWorkerProject,
  resolveWorkerProjectPath,
} from "./workers-project.ts";
import { readWranglerEventConfig } from "./workers-wrangler-import.ts";
import type { WorkersClientOptions } from "./workers-client.ts";
import { buildD1TimeTravelRestoreCommand } from "./workers-d1-time-travel.ts";

/** Cloudflare D1 enforces a 100 KB limit on each individual SQL statement. */
export const MAX_D1_SQL_STATEMENT_BYTES = 100 * 1024;

/** Split a SQLite migration script into non-empty statements while respecting
 * quoted literals/identifiers, line/block comments, and CREATE TRIGGER BEGIN...END blocks. */
export function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let start = 0;
  let i = 0;
  const len = sql.length;
  let inTriggerHeader = false;
  let triggerBlockDepth = 0;
  let hasNonCommentToken = false;
  const words: string[] = [];

  const pushStatement = (end: number) => {
    const trimmed = sql.slice(start, end).trim();
    if (trimmed && hasNonCommentToken) statements.push(trimmed);
    start = end + 1;
    inTriggerHeader = false;
    triggerBlockDepth = 0;
    hasNonCommentToken = false;
    words.length = 0;
  };

  while (i < len) {
    const ch = sql[i];
    const next = sql[i + 1];
    // Line comment: -- ...\n
    if (ch === "-" && next === "-") {
      i += 2;
      while (i < len && sql[i] !== "\n") i++;
      continue;
    }
    // Block comment: /* ... */
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < len && !(sql[i] === "*" && sql[i + 1] === "/")) i++;
      i = i < len ? i + 2 : len;
      continue;
    }
    // Single-quoted string or double/backtick-quoted identifier
    if (ch === "'" || ch === '"' || ch === "`") {
      hasNonCommentToken = true;
      const quote = ch;
      i++;
      while (i < len) {
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    // SQLite bracketed identifier [...]
    if (ch === "[") {
      hasNonCommentToken = true;
      i++;
      while (i < len && sql[i] !== "]") i++;
      if (i < len) i++;
      continue;
    }
    // Word token (track CREATE [TEMP|TEMPORARY] TRIGGER ... BEGIN ... END and nested CASE ... END)
    if (/[A-Za-z_]/.test(ch)) {
      hasNonCommentToken = true;
      const wordStart = i;
      i++;
      while (i < len && /[A-Za-z0-9_$]/.test(sql[i])) i++;
      const upper = sql.slice(wordStart, i).toUpperCase();
      if (words.length < 4) words.push(upper);
      if (
        !inTriggerHeader &&
        triggerBlockDepth === 0 &&
        words[0] === "CREATE" &&
        (words[1] === "TRIGGER" ||
          ((words[1] === "TEMP" || words[1] === "TEMPORARY") &&
            words[2] === "TRIGGER"))
      ) {
        inTriggerHeader = true;
      } else if (inTriggerHeader && upper === "BEGIN") {
        inTriggerHeader = false;
        triggerBlockDepth = 1;
      } else if (triggerBlockDepth > 0) {
        if (upper === "CASE") triggerBlockDepth++;
        else if (upper === "END") triggerBlockDepth--;
      }
      continue;
    }
    if (ch === ";" && triggerBlockDepth === 0) {
      pushStatement(i);
      i++;
      continue;
    }
    if (!/\s/.test(ch)) hasNonCommentToken = true;
    i++;
  }
  pushStatement(len);
  return statements;
}

/** Parse SQL only for an explicit D1 command, never as part of Worker publication. */
export function planD1Migrations(
  project: LoadedWorkerProject,
  environment: "preview" | "production",
  bindingName: string,
) {
  const source = readWranglerEventConfig(project, environment);
  const databases = source.databases.filter(
    (database) => database.binding === bindingName,
  );
  if (databases.length !== 1)
    throw new Error(
      `Expected one Wrangler D1 binding ${bindingName} in ${environment}`,
    );
  if (
    !project.config.environments[environment].resources.some(
      (resource) =>
        resource.type === "d1_database" && resource.bindingName === bindingName,
    )
  )
    throw new Error(
      `Missing managed D1 binding ${bindingName} in ${environment}; update the project resource configuration`,
    );
  const migrations: Array<{
    bindingName: string;
    table: string;
    name: string;
    sql: string;
    sha256: string;
    sizeBytes: number;
    statementCount: number;
  }> = [];
  for (const database of databases) {
    if (database.migrations_pattern !== undefined)
      throw new Error(
        "migrations_pattern needs an explicit supported file-discovery mapping; no migration was executed",
      );
    const path = resolve(
      source.directory,
      String(database.migrations_dir ?? "migrations"),
    );
    if (!existsSync(path) && database.migrations_dir === undefined) continue;
    const directory = resolveWorkerProjectPath(
      project,
      relative(project.rootDir, path),
      "D1 migrations",
    );
    const realDirectory = realpathSync(directory);
    resolveWorkerProjectPath(
      project,
      relative(project.rootDir, realDirectory),
      "D1 migrations real path",
    );
    const table = z
      .string()
      .regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/)
      .parse(database.migrations_table ?? "d1_migrations");
    if (table.toLowerCase() === "__xapi_migration_hashes")
      throw new Error("Reserved D1 migration table");
    for (const name of readdirSync(directory)
      .filter((name) => name.endsWith(".sql"))
      .sort()) {
      const file = resolveWorkerProjectPath(
        project,
        relative(project.rootDir, resolve(directory, name)),
        "D1 migration file",
      );
      resolveWorkerProjectPath(
        project,
        relative(project.rootDir, realpathSync(file)),
        "D1 migration real path",
      );
      if (!statSync(file).isFile())
        throw new Error(`Migration is not a file: ${name}`);
      const sql = readFileSync(file, "utf8");
      if (!sql.trim()) throw new Error(`Empty D1 migration: ${name}`);
      const statements = splitSqlStatements(sql);
      if (!statements.length) throw new Error(`Empty D1 migration: ${name}`);
      for (const [index, statement] of statements.entries()) {
        const statementBytes = Buffer.byteLength(statement, "utf8");
        if (statementBytes > MAX_D1_SQL_STATEMENT_BYTES) {
          throw new Error(
            `D1 migration ${name} statement #${index + 1} is ${statementBytes} bytes, exceeding Cloudflare D1's 100 KB (${MAX_D1_SQL_STATEMENT_BYTES} bytes) per-statement limit; split it into smaller statements before applying`,
          );
        }
      }
      migrations.push({
        bindingName: String(database.binding),
        table,
        name,
        sql,
        sha256: createHash("sha256").update(sql).digest("hex"),
        sizeBytes: Buffer.byteLength(sql, "utf8"),
        statementCount: statements.length,
      });
    }
  }
  return { environment, bindingName, migrations };
}

export type D1MigrationPlan = {
  environment: "preview" | "production";
  bindingName: string;
  migrations: Array<{
    bindingName: string;
    table: string;
    name: string;
    sql: string;
    sha256: string;
    sizeBytes?: number;
    statementCount?: number;
  }>;
};
export function publicD1MigrationPlan(plan: D1MigrationPlan) {
  return {
    ...plan,
    remoteStatus: "NOT_CHECKED" as const,
    migrations: plan.migrations.map(({ sql: _sql, ...migration }) => migration),
    note: "Local files only; apply checks the remote ledger. Code deployment and rollback do not execute or undo SQL.",
  };
}

export interface D1MigrationClient {
  listWorkerResources(
    options: WorkersClientOptions,
    id: string,
    environment: string,
  ): Promise<unknown>;
  applyWorkerD1Migration(
    options: WorkersClientOptions,
    id: string,
    environment: string,
    resourceId: string,
    input: Record<string, unknown>,
  ): Promise<unknown>;
  /** Optional: older backends lack it, and every file is then sent as before. */
  listWorkerD1Migrations?(
    options: WorkersClientOptions,
    id: string,
    environment: string,
    resourceId: string,
    table: string,
  ): Promise<unknown>;
  getWorkerD1TimeTravelBookmark?(
    options: WorkersClientOptions,
    id: string,
    environment: string,
    resourceId: string,
    timestamp?: string,
  ): Promise<unknown>;
}

/** Another write on this database, or an earlier attempt of this file, is still running. */
const WAITABLE_CONFLICTS = ["worker_control_operation_pending", "d1_migration_result_pending"];
const TRANSIENT_RETRIES = 3;
const CONFLICT_WAIT_MS = 120_000;

function conflictCode(error: unknown) {
  if (!(error instanceof HttpError) || error.status !== 409) return undefined;
  const body = error.responseBody as { code?: unknown; message?: { code?: unknown } } | undefined;
  const code = body?.code ?? body?.message?.code;
  return typeof code === "string" ? code : WAITABLE_CONFLICTS.find((item) => error.message.includes(item));
}

/** The backend never replays SQL whose result is uncertain, so a resend is safe:
 * it reads the remote ledger first and answers ALREADY_APPLIED or a pending conflict. */
async function sendMigration(send: () => Promise<unknown>) {
  const deadline = Date.now() + CONFLICT_WAIT_MS;
  let transientRetries = 0;
  let conflictWaits = 0;
  for (;;) {
    try {
      return { result: await send(), retries: transientRetries + conflictWaits };
    } catch (error) {
      const waiting = WAITABLE_CONFLICTS.includes(conflictCode(error) ?? "");
      const transient = !waiting && isRetryableRequestError(error) && transientRetries < TRANSIENT_RETRIES;
      if ((!waiting && !transient) || Date.now() >= deadline) throw error;
      const retryAfter = error instanceof HttpError ? error.retryAfterMs : undefined;
      if (!waiting && retryAfter !== undefined && retryAfter > RETRY_AFTER_MAX_WAIT_MS) throw error;
      const delayMs = waiting
        ? Math.min(5_000, backoffDelayMs(Math.min(conflictWaits + 1, 4), retryAfter))
        : backoffDelayMs(Math.min(transientRetries, 4), retryAfter);
      if (waiting) conflictWaits++;
      else transientRetries++;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

async function remoteLedger(
  api: D1MigrationClient,
  options: WorkersClientOptions,
  workerId: string,
  environment: string,
  resourceId: string,
  table: string,
) {
  if (!api.listWorkerD1Migrations) return undefined;
  try {
    const body: any = await api.listWorkerD1Migrations(options, workerId, environment, resourceId, table);
    const applied = Array.isArray(body?.applied) ? body.applied : undefined;
    if (!applied) return undefined;
    return {
      applied: new Map<string, string | null>(applied
        .filter((row: any) => typeof row?.name === "string")
        .map((row: any) => [row.name, typeof row.sha256 === "string" ? row.sha256 : null])),
      unsettled: new Set<string>(Array.isArray(body.unsettled) ? body.unsettled.map(String) : []),
    };
  } catch (error) {
    // An older backend has no listing route: fall back to sending each file.
    if (error instanceof HttpError && [404, 405].includes(error.status)) return undefined;
    throw error;
  }
}

export class D1MigrationError extends Error {
  constructor(
    message: string,
    public readonly completed: unknown[],
    public readonly failedMigration: string | undefined,
    public readonly cause: unknown,
    public readonly preMigrationBookmark: string | null = null,
    public readonly restoreCommand?: string,
  ) {
    super(message);
    this.name = "D1MigrationError";
  }
  get details() {
    return {
      completed: this.completed,
      failedMigration: this.failedMigration,
      preMigrationBookmark: this.preMigrationBookmark,
      ...(this.restoreCommand ? { restoreCommand: this.restoreCommand } : {}),
      ...(this.cause instanceof HttpError
        ? { httpStatus: this.cause.status }
        : {}),
      ...(this.cause instanceof RequestTimeoutError
        ? { timeoutMs: this.cause.timeoutMs }
        : {}),
      next: this.restoreCommand
        ? `Inspect the error and remote migration ledger before retrying uncertain SQL. Completed files are not rolled back automatically; to restore D1 to its pre-migration state run: ${this.restoreCommand}`
        : "Inspect the error and remote migration ledger before retrying uncertain SQL. Completed files are not rolled back; Worker deployment remains a separate operation.",
    };
  }
}

async function capturePreMigrationBookmark(
  api: D1MigrationClient,
  options: WorkersClientOptions,
  workerId: string,
  environment: "preview" | "production",
  resourceId: string,
): Promise<string | null> {
  if (typeof api.getWorkerD1TimeTravelBookmark !== "function") return null;
  try {
    const response: any = await api.getWorkerD1TimeTravelBookmark(
      options,
      workerId,
      environment,
      resourceId,
    );
    return typeof response?.bookmark === "string" && response.bookmark.trim()
      ? response.bookmark.trim()
      : null;
  } catch (error) {
    // Gracefully degrade when an older backend does not expose Time Travel
    // (404/405), when an alpha D1 database does not support Time Travel (400),
    // or when CF cannot provide an initial bookmark before the first write.
    if (
      error instanceof HttpError &&
      [400, 404, 405, 502, 503].includes(error.status)
    ) {
      return null;
    }
    throw error;
  }
}

export async function applyD1Migrations(
  api: D1MigrationClient,
  options: WorkersClientOptions,
  workerId: string,
  plan: D1MigrationPlan,
) {
  const completed: unknown[] = [];
  let failedMigration: string | undefined;
  let preMigrationBookmark: string | null = null;
  let restoreCommand: string | undefined;
  try {
    const response: any = await api.listWorkerResources(
      options,
      workerId,
      plan.environment,
    );
    const resources: any[] = Array.isArray(response)
      ? response
      : response?.data;
    if (!Array.isArray(resources))
      throw new Error("Invalid resource list response");
    const matches = resources.filter(
      (resource) =>
        resource.bindingName === plan.bindingName &&
        String(resource.type).toLowerCase() === "d1_database" &&
        resource.status === "ACTIVE",
    );
    if (matches.length !== 1 || !matches[0].id)
      throw new Error(
        `Exactly one ACTIVE D1 binding ${plan.bindingName} is required in ${plan.environment}; inspect workers resources list and reuse the existing resource if present`,
      );
    const resourceId = matches[0].id;
    const ledgers = new Map<string, Awaited<ReturnType<typeof remoteLedger>>>();
    for (const table of new Set(plan.migrations.map((migration) => migration.table)))
      ledgers.set(table, await remoteLedger(api, options, workerId, plan.environment, resourceId, table));
    let skipped = 0;
    let bookmarkAttempted = false;
    for (const migration of plan.migrations) {
      failedMigration = migration.name;
      const ledger = ledgers.get(migration.table);
      const recorded = ledger?.applied.get(migration.name);
      // Skip only what the backend would answer ALREADY_APPLIED for without work:
      // same hash, or a Wrangler row without one. Changed files and open attempts still go.
      if (ledger && recorded !== undefined && !ledger.unsettled.has(migration.name) &&
          (recorded === null || recorded === migration.sha256)) {
        completed.push({ name: migration.name, status: "ALREADY_APPLIED", sha256: recorded, remote: true });
        skipped++;
        continue;
      }
      if (!bookmarkAttempted) {
        bookmarkAttempted = true;
        preMigrationBookmark = await capturePreMigrationBookmark(
          api,
          options,
          workerId,
          plan.environment,
          resourceId,
        );
        if (preMigrationBookmark) {
          restoreCommand = buildD1TimeTravelRestoreCommand({
            workerId,
            environment: plan.environment,
            bindingName: plan.bindingName,
            bookmark: preMigrationBookmark,
          });
        }
      }
      const { result, retries }: { result: any; retries: number } = await sendMigration(() =>
        api.applyWorkerD1Migration(
          options,
          workerId,
          plan.environment,
          resourceId,
          { table: migration.table, name: migration.name, sql: migration.sql },
        ),
      );
      if (
        !["APPLIED", "ALREADY_APPLIED"].includes(result?.status) ||
        result.remote !== true
      )
        throw new Error(`Remote migration receipt missing: ${migration.name}`);
      completed.push(retries ? { ...result, retries } : result);
    }
    return {
      workerId,
      environment: plan.environment,
      bindingName: plan.bindingName,
      remoteLedger: [...ledgers.values()].every(Boolean) ? "CHECKED" : "UNAVAILABLE",
      skipped,
      preMigrationBookmark,
      ...(restoreCommand ? { restoreCommand } : {}),
      completed,
    };
  } catch (error) {
    throw new D1MigrationError(
      error instanceof Error ? error.message : "D1 migration failed",
      completed,
      failedMigration,
      error,
      preMigrationBookmark,
      restoreCommand,
    );
  }
}
