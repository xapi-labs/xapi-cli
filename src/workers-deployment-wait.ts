import { HttpError } from "./client.ts";
import type { WorkersClientOptions } from "./workers-client.ts";
import { workerCli } from "./workers-follow-up.ts";

export const DEFAULT_DEPLOYMENT_TIMEOUT_MS = 15 * 60_000;
const POLL_INTERVALS_MS = [1_000, 1_000, 2_000, 2_000, 3_000, 5_000] as const;
const PROGRESS_INTERVAL_MS = 5_000;

type UnknownRecord = Record<string, unknown>;

export interface DeploymentWaitClient {
  getWorker(options: WorkersClientOptions, id: string): Promise<unknown>;
  getWorkerDeployment?(
    options: WorkersClientOptions,
    id: string,
    deploymentId: string,
  ): Promise<unknown>;
}

export interface WaitForWorkerDeploymentOptions {
  api: DeploymentWaitClient;
  clientOptions: WorkersClientOptions;
  workerId: string;
  deployment: UnknownRecord;
  idempotencyKey: string;
  label: "deployment" | "rollback deployment";
  sleep: (milliseconds: number) => Promise<void>;
  onProgress?: (message: string) => void;
  timeoutMs?: number;
  now?: () => number;
  createError: (message: string, recovery?: UnknownRecord) => Error;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function record(
  value: unknown,
  label: string,
  createError: (message: string, recovery?: UnknownRecord) => Error,
): UnknownRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw createError(`xAPI returned an invalid ${label} response`);
  }
  return value as UnknownRecord;
}

function records(
  value: unknown,
  label: string,
  createError: (message: string, recovery?: UnknownRecord) => Error,
): UnknownRecord[] {
  if (!Array.isArray(value)) {
    throw createError(`xAPI returned an invalid ${label} response`);
  }
  return value.map((item) => record(item, `${label} item`, createError));
}

export function resolveDeploymentTimeoutMs(override?: number): number {
  if (override !== undefined && Number.isFinite(override) && override > 0) {
    return override;
  }
  const envValue = Number(process.env.XAPI_DEPLOYMENT_TIMEOUT_MS);
  if (Number.isFinite(envValue) && envValue > 0) {
    return envValue;
  }
  return DEFAULT_DEPLOYMENT_TIMEOUT_MS;
}

async function pollFromWorker(
  api: DeploymentWaitClient,
  clientOptions: WorkersClientOptions,
  workerId: string,
  deploymentId: string | undefined,
  idempotencyKey: string,
  createError: (message: string, recovery?: UnknownRecord) => Error,
): Promise<UnknownRecord | undefined> {
  const worker = record(
    await api.getWorker(clientOptions, workerId),
    "Worker",
    createError,
  );
  return records(worker.deployments || [], "Worker deployments", createError).find(
    (item) =>
      (deploymentId && item.id === deploymentId) ||
      item.idempotencyKey === idempotencyKey,
  );
}

export async function waitForWorkerDeployment(
  options: WaitForWorkerDeploymentOptions,
): Promise<UnknownRecord> {
  const {
    api,
    clientOptions,
    workerId,
    idempotencyKey,
    label,
    sleep,
    onProgress,
    createError,
  } = options;
  const now = options.now || (() => Date.now());
  const timeoutMs = resolveDeploymentTimeoutMs(options.timeoutMs);
  const started = now();
  let current = options.deployment;
  let pollAttempt = 0;
  let statusEndpointSupported = typeof api.getWorkerDeployment === "function";
  let lastProgressKey = "";
  let lastProgressAt = -Infinity;

  while (true) {
    clientOptions.operationWait?.signal?.throwIfAborted();
    const status = text(current.status);
    const deploymentId = text(current.id);
    if (status === "ACTIVE") return current;
    if (status === "FAILED") {
      throw createError(`Worker ${label} failed`, {
        workerId,
        deploymentId,
        errorCode: text(current.errorCode),
        errorMessage: text(current.errorMessage),
        ...(current.outcome && typeof current.outcome === "object"
          ? { outcome: current.outcome }
          : {}),
      });
    }
    if (status !== "DEPLOYING" && status !== "QUEUED") {
      throw createError(
        `Worker ${label} returned status ${status || "UNKNOWN"}`,
        {
          workerId,
          deploymentId,
        },
      );
    }

    const phase = text(current.phase);
    const progressKey = `${status}:${phase || ""}`;
    const currentNow = now();
    if (
      onProgress &&
      (progressKey !== lastProgressKey ||
        currentNow - lastProgressAt >= PROGRESS_INTERVAL_MS)
    ) {
      lastProgressKey = progressKey;
      lastProgressAt = currentNow;
      onProgress(
        `Waiting for Worker ${label}${deploymentId ? ` ${deploymentId}` : ""}: ${status}${phase ? ` (${phase})` : ""}`,
      );
    }

    const elapsed = currentNow - started;
    if (elapsed >= timeoutMs) {
      throw createError(
        `Timed out waiting for ${label} to become ACTIVE`,
        {
          workerId,
          deploymentId,
          recovery: `${workerCli("get")} ${workerId}`,
        },
      );
    }

    const interval =
      POLL_INTERVALS_MS[Math.min(pollAttempt, POLL_INTERVALS_MS.length - 1)];
    pollAttempt += 1;
    await sleep(Math.min(interval, Math.max(1, timeoutMs - elapsed)));
    clientOptions.operationWait?.signal?.throwIfAborted();

    let reconciled: UnknownRecord | undefined;
    if (statusEndpointSupported && deploymentId && api.getWorkerDeployment) {
      try {
        reconciled = record(
          await api.getWorkerDeployment(clientOptions, workerId, deploymentId),
          "Worker deployment",
          createError,
        );
      } catch (error) {
        if (
          error instanceof HttpError &&
          (error.status === 404 || error.status === 405)
        ) {
          statusEndpointSupported = false;
        } else {
          throw error;
        }
      }
    }
    if (!reconciled) {
      reconciled = await pollFromWorker(
        api,
        clientOptions,
        workerId,
        deploymentId,
        idempotencyKey,
        createError,
      );
    }
    if (reconciled) current = reconciled;
  }
}
