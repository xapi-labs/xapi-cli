import { workerCli, workerProfileArgs } from "./workers-follow-up.ts";
import { NativeDeploymentError, applyNativeDeploymentPhase, type NativeDeploymentClient } from './workers-native-deployment.ts';
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { HttpError, isRetryableRequestError } from "./client.ts";
import {
  type LoadedWorkerArtifact,
  type WorkerArtifactUploadRequest,
} from "./workers-artifact.ts";
import type { WorkersClientOptions } from "./workers-client.ts";
import * as workersClient from "./workers-client.ts";
import {
  type LoadedWorkerProject,
  WorkerProjectConfigError,
  loadWorkerProject,
  readWorkerProject,
  replaceWorkerConfig,
  withWorkerConfigLock,
  workerEnvironmentContainers,
  workerProjectConfigSchema,
} from "./workers-project.ts";
import {
  prepareWorkerPlan,
  type PlanClient,
  type WorkerDeploymentPlan,
} from "./workers-plan.ts";
import { readWranglerDeploymentSettings } from "./workers-wrangler-import.ts";
import { WorkerArtifactConfirmationPendingError, WorkerArtifactObjectUploadError } from "./workers-direct-upload.ts";
import {
  remoteWorkerResourceState,
  resourceReadyForDeployment,
  r2ReadinessPending,
  r2CreationRetryable,
} from "./workers-resource-state.ts";
import { deploymentPrefix, deploymentKey, currentMatchingDeployment, safeDeploymentRetryKey, deploymentBindingResources } from "./workers-deployment-state.ts";
import {
  inspectWorker,
  type WorkerInspection,
} from "./workers-inspect.ts";
import {
  WorkerProjectBuildError,
  type WorkerProjectBuildRunner,
} from "./workers-project-build.ts";

const WORKER_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DEPLOYMENT_TIMEOUT_MS = 3 * 60_000;
const HEALTH_ATTEMPTS = 10;
const HEALTH_INTERVAL_MS = 1_000;
const HEALTH_TIMEOUT_MS = 75_000;
const HEALTH_AUTHORIZATION_ATTEMPTS = 75;
const HEALTH_ERROR_BODY_BYTES = 8_192;
const POSTPAID_STATE_UNAVAILABLE = "workers_postpaid_state_unavailable";

type UnknownRecord = Record<string, unknown>;

export interface DeploymentClient {
  recoverWorkerControlOperation?: typeof workersClient.recoverWorkerControlOperation;
  workerControlOperations?: typeof workersClient.workerControlOperations;
  listWorkerResources(options: WorkersClientOptions, id: string, environment: string): Promise<unknown>;
  listWorkerSecrets(options: WorkersClientOptions, id: string, environment: string): Promise<unknown>;
  getWorker(options: WorkersClientOptions, id: string): Promise<unknown>;
  deployWorker(
    options: WorkersClientOptions,
    id: string,
    input: Record<string, unknown>,
  ): Promise<unknown>;
}

export interface PushClient extends PlanClient, DeploymentClient, NativeDeploymentClient {
  workerRetention?: typeof workersClient.workerRetention;
  listWorkerDomains(
    options: WorkersClientOptions,
    id: string,
  ): Promise<unknown>;
  workerBillingQuery(
    options: WorkersClientOptions,
    id: string,
    environment: string,
    kind: "prices" | "overview",
  ): Promise<unknown>;
  createWorker(
    options: WorkersClientOptions,
    input: Record<string, unknown>,
  ): Promise<unknown>;
  updateWorkerEnvironment(
    options: WorkersClientOptions,
    id: string,
    environment: string,
    input: { dailyBudgetUsd?: number | null; defaultResourceLocation?: string; placementMode?: string },
  ): Promise<unknown>;
  createWorkerResource(
    options: WorkersClientOptions,
    id: string,
    environment: string,
    input: {
      type: string;
      bindingName: string;
      className?: string;
      location?: string;
      readReplication?: string;
      retentionPriceVersion?: string;
    },
  ): Promise<unknown>;
  listWorkerArtifacts(
    options: WorkersClientOptions,
    id: string,
  ): Promise<unknown>;
  uploadWorkerArtifact(
    options: WorkersClientOptions,
    id: string,
    input: WorkerArtifactUploadRequest,
  ): Promise<unknown>;
}

export interface ManagedResourceClient {
  listWorkerResources(
    options: WorkersClientOptions,
    id: string,
    environment: string,
  ): Promise<unknown>;
  createWorkerResource(
    options: WorkersClientOptions,
    id: string,
    environment: string,
    input: {
      type: string;
      bindingName: string;
      className?: string;
      location?: string;
      readReplication?: string;
      retentionPriceVersion?: string;
    },
  ): Promise<unknown>;
}

export interface PushWorkerProjectOptions {
  cwd?: string;
  configPath?: string;
  environment: "preview";
  clientOptions: WorkersClientOptions;
  nonInteractive?: boolean;
  retentionPriceVersion?: string;
  client?: PushClient;
  confirm?: (plan: WorkerDeploymentPlan) => Promise<boolean>;
  onPlan?: (plan: WorkerDeploymentPlan) => void;
  onProgress?: (message: string) => void;
  runBuild?: WorkerProjectBuildRunner;
  buildTimeoutMs?: number;
  fetchPublic?: typeof fetch;
  sleep?: (milliseconds: number) => Promise<void>;
}

export interface WorkerPushResult {
  schemaVersion: 1;
  status: "ACTIVE";
  initialPlan: WorkerDeploymentPlan;
  worker: { id: string; created: boolean; configLinked: boolean };
  resources: { created: string[]; unchanged: string[] };
  events?: {queueConsumers:string[]; crons:string[]};
  artifact: { id: string; contentSha256: string; sizeBytes: number };
  deployment: { id: string; status: "ACTIVE"; idempotencyKey: string; containerRollout?: Record<string,unknown> };
  nativeReceipts: unknown[];
  publicUrl: string;
  routing?: { mode?: string; webAppReady: boolean; publicOrigin?: string; publicBasePath?: string };
  health: { url: string; status: number; attempts: number };
  healthReady: boolean;
  inspection: WorkerInspection;
  commands: { inspect: string; logs: string; promote: string };
}

export class WorkerPushError extends Error {
  constructor(
    message: string,
    public readonly recovery: Record<string, unknown> = {},
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "WorkerPushError";
  }
}

function record(value: unknown, label: string): UnknownRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new WorkerPushError(`xAPI returned an invalid ${label} response`);
  }
  return value as UnknownRecord;
}

function records(value: unknown, label: string): UnknownRecord[] {
  const raw = Array.isArray(value)
    ? value
    : Array.isArray(
          value && typeof value === "object"
            ? (value as UnknownRecord).items
            : undefined,
        )
      ? ((value as UnknownRecord).items as unknown[])
      : undefined;
  if (!raw)
    throw new WorkerPushError(`xAPI returned an invalid ${label} response`);
  return raw.map((item) => record(item, `${label} item`));
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function amount(value: unknown): number | undefined {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function stableKey(...parts: string[]): string {
  return sha256(parts.join("\0"));
}

/**
 * A write carrying a stable idempotency key must reconcile after any 5xx.
 * The server may have committed the write before returning an internal error;
 * a read determines whether the same key should be reused safely.
 */
export function shouldReconcileWrite(error: unknown): boolean {
  return (
    isRetryableRequestError(error) ||
    (error instanceof HttpError && error.status >= 500)
  );
}

async function terminalConfirm(): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new WorkerPushError(
      "Interactive confirmation requires a TTY; review workers plan and rerun with --non-interactive in CI",
    );
  }
  const prompt = createInterface({
    input: process.stdin,
    output: process.stderr,
  });
  try {
    const answer = await prompt.question("Apply this preview plan? [y/N] ");
    return /^(?:y|yes)$/i.test(answer.trim());
  } finally {
    prompt.close();
  }
}

function environmentOf(
  worker: UnknownRecord,
  environment: "preview" | "production",
): UnknownRecord {
  const environments = records(worker.environments, "Worker environments");
  const selected = environments.find(
    (item) => text(item.name)?.toLowerCase() === environment,
  );
  if (!selected || !text(selected.id)) {
    throw new WorkerPushError(`xAPI Worker is missing ${environment}`);
  }
  return selected;
}

function validateWorkerId(value: unknown): string {
  const id = text(value);
  if (!id || !WORKER_ID.test(id)) {
    throw new WorkerPushError("xAPI returned an invalid Worker ID");
  }
  return id;
}

function persistWorkerId(
  project: LoadedWorkerProject,
  original: string,
  workerId: string,
): void {
  try {
    withWorkerConfigLock(project.configPath, original, () => {
      const candidate = workerProjectConfigSchema.parse({ ...JSON.parse(original), workerId });
      replaceWorkerConfig(project.configPath, JSON.stringify(candidate, null, 2) + "\n");
    });
  } catch (error) {
    const reason = error instanceof WorkerProjectConfigError ? error.message : "Could not save the project link.";
    throw new WorkerPushError(`Worker was created, but linking failed. ${reason}`, {
      workerId,
      configPath: project.configPath,
      repair: `Verify with ${workerCli("get")} ${workerId} and review the current project link before editing workerId. Do not create another Worker.`,
    }, { cause: error });
  }
}

async function ensureWorker(
  project: LoadedWorkerProject,
  initialConfig: string,
  api: Pick<PushClient, "getWorker" | "createWorker" | "listWorkers">,
  options: WorkersClientOptions,
  priorWorkerIds?: ReadonlySet<string> | null,
): Promise<{ worker: UnknownRecord; id: string; created: boolean }> {
  if (project.config.workerId) {
    const worker = record(
      await api.getWorker(options, project.config.workerId),
      "Worker",
    );
    const id = validateWorkerId(worker.id);
    if (id !== project.config.workerId) {
      throw new WorkerPushError(
        "xAPI returned a different Worker than requested",
      );
    }
    return { worker, id, created: false };
  }
  const desired = project.config;
  // Avoid a create when an edit is already visible. Release the lock for HTTP
  // and recheck the same snapshot at commit in case another writer won.
  withWorkerConfigLock(project.configPath, initialConfig);
  let created: UnknownRecord | undefined;
  try {
    created = record(
      await api.createWorker(options, {
        name: desired.worker.name,
        slug: desired.worker.slug,
        description: desired.worker.description,
        template: desired.worker.template,
        previewDailyBudgetUsd: desired.environments.preview.dailyBudgetUsd,
        productionDailyBudgetUsd:
          desired.environments.production.dailyBudgetUsd,
        ...(desired.environments.preview.defaultResourceLocation
          ? { defaultResourceLocation: desired.environments.preview.defaultResourceLocation }
          : {}),
        ...(desired.environments.preview.placementMode
          ? { placementMode: desired.environments.preview.placementMode }
          : {}),
      }),
      "created Worker",
    );
  } catch (error) {
    if (!shouldReconcileWrite(error) || priorWorkerIds === null) throw error;
    const matches = records(
      await api.listWorkers(options),
      "Workers list",
    ).filter(
      (item) =>
        item.slug === desired.worker.slug && item.name === desired.worker.name &&
        (!priorWorkerIds || !priorWorkerIds.has(String(item.id))),
    );
    if (matches.length !== 1) throw error;
    created = matches[0];
  }
  const id = validateWorkerId(created.id);
  persistWorkerId(project, initialConfig, id);
  return { worker: created, id, created: true };
}

async function readPriorWorkerIds(
  project: LoadedWorkerProject,
  api: Pick<PushClient, "listWorkers">,
  clientOptions: WorkersClientOptions,
): Promise<Set<string> | null | undefined> {
  if (project.config.workerId) return undefined;
  try {
    return new Set(
      records(await api.listWorkers(clientOptions), "Workers list").map(
        (worker) => validateWorkerId(worker.id),
      ),
    );
  } catch {
    // Listing is not a prerequisite for a successful create. Without a
    // baseline, an uncertain result must not adopt another existing Worker.
    return null;
  }
}

/** Create/link the project record only; no build, resource provisioning or publish. */
export async function createLinkedWorkerProject(options: {
  cwd?: string;
  configPath: string;
  clientOptions: WorkersClientOptions;
  client?: Pick<PushClient, "getWorker" | "createWorker" | "listWorkers">;
}): Promise<UnknownRecord> {
  const { project, content } = readWorkerProject(options.cwd, options.configPath);
  const api = options.client || workersClient;
  const priorWorkerIds = await readPriorWorkerIds(project, api, options.clientOptions);
  const result = await ensureWorker(project, content, api, options.clientOptions, priorWorkerIds);
  return {
    ...result.worker,
    project: { configPath: project.configPath, linked: true, created: result.created },
    next: [
      "If an environment requires Secrets, set values for that environment explicitly.",
      `Preview: ${workerCli("secrets apply")} ${result.id} --env preview --env-file .env.preview`,
      `Production: ${workerCli("secrets apply")} ${result.id} --env production --env-file .env.production`,
      "These file names are examples; select the file containing values for the target environment.",
      "Then plan/push preview or promote to production.",
    ].join("\n"),
  };
}

async function ensureEnvironment(
  api: PushClient,
  options: WorkersClientOptions,
  workerId: string,
  desired: LoadedWorkerProject["config"]["environments"]["preview"],
): Promise<void> {
  let worker = record(await api.getWorker(options, workerId), "Worker");
  let environment = environmentOf(worker, "preview");
  const matches = () =>
    (desired.dailyBudgetUsd === null ? environment.dailyBudgetUsd === null : Math.abs((amount(environment.dailyBudgetUsd) ?? NaN) - desired.dailyBudgetUsd) <= 0.00005) &&
    (!desired.defaultResourceLocation || text(environment.defaultResourceLocation) === desired.defaultResourceLocation) &&
    (!desired.placementMode || (text(environment.placementMode) || "off") === desired.placementMode);
  if (matches()) {
    return;
  }
  try {
    await api.updateWorkerEnvironment(options, workerId, "preview", {
      dailyBudgetUsd: desired.dailyBudgetUsd,
      ...(desired.defaultResourceLocation ? { defaultResourceLocation: desired.defaultResourceLocation } : {}),
      ...(desired.placementMode ? { placementMode: desired.placementMode } : {}),
    });
  } catch (error) {
    if (!shouldReconcileWrite(error)) throw error;
    worker = record(await api.getWorker(options, workerId), "Worker");
    environment = environmentOf(worker, "preview");
    if (!matches()) {
      throw error;
    }
  }
}

export function resourceMatches(
  remote: UnknownRecord,
  desired: UnknownRecord,
): boolean {
  const state = remoteWorkerResourceState(remote);
  const remoteLocation = state.requestedLocation || state.effectiveLocation;
  return (
    state.type === desired.type &&
    (!["durable_object", "workflow"].includes(String(desired.type)) || state.className === desired.className) &&
    (desired.workflowName === undefined || state.workflowName === desired.workflowName) &&
    (!desired.location || remoteLocation === desired.location) &&
    (!desired.readReplication ||
      state.readReplication === desired.readReplication)
  );
}

export async function ensureManagedResources(
  api: ManagedResourceClient,
  options: WorkersClientOptions,
  workerId: string,
  environment: "preview" | "production",
  desired: LoadedWorkerProject["config"]["environments"]["preview"]["resources"],
  retentionPriceVersion?: string,
  wait: {
    sleep?: (milliseconds: number) => Promise<void>;
    onProgress?: (message: string) => void;
  } = {},
): Promise<{ created: string[]; unchanged: string[] }> {
  let remote = records(
    await api.listWorkerResources(options, workerId, environment),
    "managed resources",
  );
  const remoteBindings = new Set<string>();
  for (const item of remote) {
    const bindingName = text(item.bindingName);
    if (!bindingName) {
      throw new WorkerPushError(
        "xAPI returned a managed resource without bindingName",
        {
          workerId,
        },
      );
    }
    if (remoteBindings.has(bindingName)) {
      throw new WorkerPushError(
        `xAPI returned duplicate managed resource binding ${bindingName}`,
        { workerId, bindingName },
      );
    }
    remoteBindings.add(bindingName);
  }
  const created: string[] = [];
  const unchanged: string[] = [];
  for (const resource of [...desired].sort((a, b) =>
    a.bindingName.localeCompare(b.bindingName),
  )) {
    let existing = remote.find(
      (item) => item.bindingName === resource.bindingName,
    );
    if (existing) {
      if (!resourceMatches(existing, resource)) {
        throw new WorkerPushError(
          `Binding ${resource.bindingName} already exists with incompatible state`,
          { workerId, bindingName: resource.bindingName },
        );
      }
      if (resourceReadyForDeployment(remoteWorkerResourceState(existing))) {
        unchanged.push(resource.bindingName);
        continue;
      }
      if (!r2ReadinessPending(existing) && !r2CreationRetryable(existing)) {
        throw new WorkerPushError(
          `Resource ${resource.bindingName} is ${existing.status}; it is not ready for deployment`,
          { workerId },
        );
      }
    }
    const wasExisting = Boolean(existing);
    let resourceId = text(existing?.id);
    let providerId = text(existing?.providerResourceId);
    const deadline = performance.now() + 600_000;
    const sleep =
      wait.sleep ||
      ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    const pendingTimeout = () => new WorkerPushError(
      `R2 ${resource.bindingName} initialization is still pending; no code was uploaded or deployed`,
      {
        workerId, resourceId, bindingName: resource.bindingName,
        code: "R2_EVENT_CAPTURE_NOT_READY", status: "PENDING",
        next: "Rerun the same xapi workers push command to continue this bucket; do not destroy or recreate it",
      },
    );
    for (let attempt = 0; ; attempt++) {
      if (attempt > 0 && performance.now() >= deadline) throw pendingTimeout();
      let failure: unknown;
      let retryDelay = 5_000;
      let continuableResponse = false;
      try {
        const created = await api.createWorkerResource(options, workerId, environment, {
          ...resource,
          ...(retentionPriceVersion ? { retentionPriceVersion } : {}),
        });
        const result = record(created, "created resource");
        const initialization = result.initialization === undefined
          ? undefined
          : record(result.initialization, "R2 initialization");
        continuableResponse = initialization?.automaticProbeRetry !== false;
        if (
          typeof initialization?.retryAfterSeconds === "number" &&
          Number.isFinite(initialization.retryAfterSeconds)
        ) {
          retryDelay = Math.max(5_000, initialization.retryAfterSeconds * 1000);
        }
      } catch (error) {
        if (!shouldReconcileWrite(error)) throw error;
        failure = error;
        if (error instanceof HttpError && error.status === 503) {
          try {
            const body = JSON.parse(error.message.slice("HTTP 503: ".length));
            continuableResponse =
              body.code === "R2_EVENT_CAPTURE_NOT_READY" &&
              body.automaticProbeRetry !== false;
            if (
              typeof body.retryAfterSeconds === "number" &&
              Number.isFinite(body.retryAfterSeconds)
            ) {
              retryDelay = Math.max(5_000, body.retryAfterSeconds * 1000);
            }
          } catch {
            /* An unrecognized response is not permission to replay. */
          }
        }
      }
      remote = records(
        await api.listWorkerResources(options, workerId, environment),
        "managed resources",
      );
      existing = remote.find(
        (item) => item.bindingName === resource.bindingName,
      );
      if (
        !existing ||
        !resourceMatches(existing, resource) ||
        (resourceId && existing.id !== resourceId) ||
        (providerId && existing.providerResourceId !== providerId)
      ) {
        throw (
          failure ||
          new WorkerPushError(
            `Resource ${resource.bindingName} changed during initialization`,
            { workerId },
          )
        );
      }
      resourceId = text(existing.id);
      providerId = text(existing.providerResourceId);
      if (resourceReadyForDeployment(remoteWorkerResourceState(existing)))
        break;
      if (!continuableResponse || !r2ReadinessPending(existing)) {
        throw (
          failure ||
          new WorkerPushError(`Resource ${resource.bindingName} is not ready`, {
            workerId,
            status: existing.status,
          })
        );
      }
      if (attempt >= 120 || performance.now() + retryDelay >= deadline) {
        throw pendingTimeout();
      }
      wait.onProgress?.(
        `R2 ${resource.bindingName}: waiting for metering events; continuing the existing bucket (up to 600s)`,
      );
      await sleep(retryDelay);
    }
    (wasExisting ? unchanged : created).push(resource.bindingName);
  }
  return { created: created.sort(), unchanged: unchanged.sort() };
}

async function missingSecrets(
  api: PushClient,
  options: WorkersClientOptions,
  workerId: string,
  desired: string[],
): Promise<string[]> {
  const remote = records(
    await api.listWorkerSecrets(options, workerId, "preview"),
    "Secret metadata",
  );
  const existing = new Set(remote.map((item) => text(item.bindingName)));
  return desired.filter((name) => !existing.has(name)).sort();
}

async function ensureArtifact(
  api: PushClient,
  options: WorkersClientOptions,
  workerId: string,
  bundle: LoadedWorkerArtifact,
  sleep: (milliseconds: number) => Promise<void>,
): Promise<UnknownRecord> {
  const idempotencyKey = stableKey(
    "xapi-worker-artifact-v1",
    workerId,
    bundle.contentSha256,
  );
  const validate = (artifact: UnknownRecord) => {
    if (!text(artifact.id) || artifact.contentSha256 !== bundle.contentSha256 ||
        artifact.sizeBytes !== bundle.sizeBytes ||
        (artifact.workerId !== undefined && artifact.workerId !== workerId)) {
      throw new WorkerPushError("xAPI Artifact identity does not match the local bundle", {
        artifactId: text(artifact.id),
      });
    }
    return artifact;
  };
  const find = async () => {
    const artifact = records(await api.listWorkerArtifacts(options, workerId), "Artifacts").find(
      (item) => item.contentSha256 === bundle.contentSha256,
    );
    return artifact ? validate(artifact) : undefined;
  };
  const prior = await find();
  if (prior) return prior;
  try {
    return validate(record(
      await api.uploadWorkerArtifact(options, workerId, {
        ...bundle.upload,
        idempotencyKey,
      }),
      "Artifact",
    ));
  } catch (error) {
    if (error instanceof WorkerArtifactObjectUploadError)
      throw new WorkerPushError(error.message, {workerId, ...error.recovery});
    if (error instanceof WorkerArtifactConfirmationPendingError) {
      const reconciled = await find();
      if (reconciled) return reconciled;
      throw new WorkerPushError(error.message, { workerId, ...error.recovery });
    }
    if (error instanceof HttpError && error.status === 413 && "bundle" in bundle.upload) {
      throw new WorkerPushError(
        "The xAPI control plane rejected the complete-project upload before Artifact creation",
        {
          errorCode: "worker_artifact_ingress_too_small",
          endpoint: `/api/v1/workers/${workerId}/artifacts/bundle`,
          expectedIngressLimitMiB: 128,
          next: "Deploy the control-plane multipart Artifact endpoint and its scoped 128 MiB ingress route, then rerun workers push",
        },
      );
    }
    if (!shouldReconcileWrite(error)) throw error;
    // Confirmation may still be committing after a proxy/transport timeout.
    // Brief reads let that write settle before reusing the same immutable key.
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await sleep(attempt * 250);
      const reconciled = await find();
      if (reconciled) return reconciled;
    }
    try {
      return validate(record(
        await api.uploadWorkerArtifact(options, workerId, {
          ...bundle.upload,
          idempotencyKey,
        }),
        "Artifact",
      ));
    } catch (retryError) {
      if (retryError instanceof WorkerArtifactObjectUploadError)
        throw new WorkerPushError(retryError.message, {workerId, ...retryError.recovery});
      if (retryError instanceof WorkerArtifactConfirmationPendingError) {
        const reconciled = await find();
        if (reconciled) return reconciled;
        throw new WorkerPushError(retryError.message, { workerId, ...retryError.recovery });
      }
      if (!shouldReconcileWrite(retryError) &&
          !(retryError instanceof Error && retryError.message === "Worker upload has missing files")) throw retryError;
      const reconciled = await find();
      if (reconciled) return reconciled;
      throw retryError;
    }
  }
}

async function deploymentFromWorker(
  api: DeploymentClient,
  options: WorkersClientOptions,
  workerId: string,
  idempotencyKey: string,
): Promise<UnknownRecord | undefined> {
  const worker = record(await api.getWorker(options, workerId), "Worker");
  return records(worker.deployments || [], "Deployments").find(
    (item) => item.idempotencyKey === idempotencyKey,
  );
}

async function waitForActiveDeployment(
  api: DeploymentClient,
  options: WorkersClientOptions,
  workerId: string,
  deployment: UnknownRecord,
  idempotencyKey: string,
  sleep: (milliseconds: number) => Promise<void>,
): Promise<UnknownRecord> {
  const started = Date.now();
  let current = deployment;
  while (true) {
    const status = text(current.status);
    if (status === "ACTIVE") return current;
    if (status === "FAILED") {
      throw new WorkerPushError("Worker deployment failed", {
        workerId,
        deploymentId: text(current.id),
        errorCode: text(current.errorCode),
        errorMessage: text(current.errorMessage),
      });
    }
    if (status !== "DEPLOYING") {
      throw new WorkerPushError(
        `Worker deployment returned status ${status || "UNKNOWN"}`,
        {
          workerId,
          deploymentId: text(current.id),
        },
      );
    }
    if (Date.now() - started >= DEPLOYMENT_TIMEOUT_MS) {
      throw new WorkerPushError(
        "Timed out waiting for deployment to become ACTIVE",
        {
          workerId,
          deploymentId: text(current.id),
          recovery: `${workerCli("get")} ${workerId}`,
        },
      );
    }
    await sleep(1_000);
    const reconciled = await deploymentFromWorker(
      api,
      options,
      workerId,
      idempotencyKey,
    );
    if (reconciled) current = reconciled;
  }
}

export async function ensureActiveDeployment(
  api: DeploymentClient,
  options: WorkersClientOptions,
  workerId: string,
  artifactId: string,
  environment: "preview" | "production",
  compatibility: Omit<ReturnType<typeof readWranglerDeploymentSettings>, "assets">,
  sleep: (milliseconds: number) => Promise<void>,
  retentionPriceVersion?: string,
  desiredBindings?: string[],
  expectedActiveDeploymentId?: string | null,
  retrySafeFailures = false,
  containerOverrides?: import("./workers-artifact.ts").WorkerContainerInput[],
): Promise<{ deployment: UnknownRecord; idempotencyKey: string }> {
  const currentWorker = record(
    await api.getWorker(options, workerId),
    "Worker",
  );
  const environmentState = environmentOf(currentWorker, environment);
  const [resourceState, secretState] = await Promise.all([
    api.listWorkerResources(options, workerId, environment),
    api.listWorkerSecrets(options, workerId, environment),
  ]);
  const resourceRows = records(resourceState, "managed resources");
  const selected = desiredBindings ? desiredBindings.map(name => {
    const matches = resourceRows.filter(row => row.bindingName === name);
    if (matches.length !== 1 || !text(matches[0].id))
      throw new WorkerPushError(`Resource binding ${name} is missing or ambiguous; rerun plan`);
    return matches[0];
  }) : deploymentBindingResources(resourceRows);
  const resourceIds = selected.filter(row => row.type !== "CONTAINER_APPLICATION").map(row => text(row.id)!);
  const prefix = deploymentPrefix(workerId, environment, artifactId, {...compatibility, ...(containerOverrides !== undefined ? {containers:containerOverrides} : {})},
    environmentState, selected, records(secretState, "Secrets"));
  const alreadyActive = currentMatchingDeployment(records(currentWorker.deployments || [], "Deployments"),
    environmentState, artifactId, prefix);
  if (alreadyActive) {
    return { deployment: alreadyActive, idempotencyKey: text(alreadyActive.idempotencyKey)! };
  }
  if (expectedActiveDeploymentId !== undefined &&
      expectedActiveDeploymentId !== (text(environmentState.activeDeploymentId) || null))
    throw new WorkerPushError("Active deployment changed after plan; rerun plan before replacing it", {workerId});
  const baseKey = deploymentKey(prefix, environmentState);
  let idempotencyKey = baseKey;
  // The public Worker snapshot returns deployments newest first. Restrict
  // retries to this exact input fingerprint and previous activation baseline;
  // older failures need not remain in the bounded history response.
  const deployments = records(currentWorker.deployments || [], "Deployments");
  let deployment = retrySafeFailures
    ? deployments.find(item => item.environmentId === environmentState.id && item.artifactId === artifactId &&
        (item.idempotencyKey === baseKey || (typeof item.idempotencyKey === "string" &&
          item.idempotencyKey.startsWith(`${baseKey}-r`) && /^[0-9a-f]{24}$/.test(item.idempotencyKey.slice(baseKey.length + 2)))))
    : await deploymentFromWorker(api, options, workerId, idempotencyKey);
  if (deployment && retrySafeFailures) {
    idempotencyKey = text(deployment.idempotencyKey)!;
    const retryKey = safeDeploymentRetryKey(baseKey, deployment);
    if (retryKey) {
      idempotencyKey = retryKey;
      deployment = deployments.find(item => item.idempotencyKey === retryKey &&
        item.environmentId === environmentState.id && item.artifactId === artifactId);
    }
  }
  if (deployment?.status === "FAILED") {
    const outcome = deployment.outcome as UnknownRecord | undefined;
    const provider = deployment.providerResult as UnknownRecord | undefined;
    const operationId = text(outcome?.operationId) || text(provider?.controlOperationId);
    if (operationId && api.recoverWorkerControlOperation) {
      // Observation reconciles the original operation; it never replays its write.
      await api.recoverWorkerControlOperation(options, workerId, operationId);
      deployment = await deploymentFromWorker(api, options, workerId, idempotencyKey);
      if (!deployment) throw new WorkerPushError("The original deployment journal could not be reconciled; no new deployment was sent", {
        workerId, operationId, idempotencyKey, automaticReplay: false,
      });
      const observed = deployment.outcome as UnknownRecord | undefined;
      if (retrySafeFailures && deployment.status === "FAILED" &&
          observed?.providerEffect === "ALL_WRITES_CONFIRMED" &&
          (observed.observation as UnknownRecord | undefined)?.status === "MATCH") {
        idempotencyKey = `${baseKey}-r${createHash("sha256").update(JSON.stringify([
          deployment.id, operationId, "native-confirmed-explicit-publish",
        ])).digest("hex").slice(0, 24)}`;
        deployment = deployments.find(item => item.idempotencyKey === idempotencyKey &&
          item.environmentId === environmentState.id && item.artifactId === artifactId);
      }
    }
  }
  // At most one POST per invocation, even if it returns another safe failure.
  if (!deployment) {
    try {
      deployment = record(
        await api.deployWorker(options, workerId, {
          environment,
          artifactId,
          ...(desiredBindings ? {resourceIds} : {}),
          ...(expectedActiveDeploymentId !== undefined ? {expectedActiveDeploymentId} : {}),
          idempotencyKey,
          compatibilityDate: compatibility.compatibilityDate,
          compatibilityFlags: compatibility.compatibilityFlags,
          ...(compatibility.requiredSecrets !== undefined ? {requiredSecrets:compatibility.requiredSecrets} : {}),
          ...(compatibility.nativeMetadata !== undefined ? {nativeMetadata:compatibility.nativeMetadata} : {}),
          ...(compatibility.nativeMetadataIsComplete === true ? {nativeMetadataIsComplete:true} : {}),
          ...(compatibility.variables !== undefined ? {variables:compatibility.variables} : {}),
          ...(compatibility.queueBindingAliases !== undefined ? {queueBindingAliases:compatibility.queueBindingAliases} : {}),
          ...(containerOverrides !== undefined ? {containers:containerOverrides} : {}),
          ...(retentionPriceVersion ? { retentionPriceVersion } : {}),
        }),
        "Deployment",
      );
    } catch (error) {
      if (!shouldReconcileWrite(error)) throw error;
      deployment = await deploymentFromWorker(
        api,
        options,
        workerId,
        idempotencyKey,
      );
      if (!deployment) {
        throw new WorkerPushError("Deployment result is unconfirmed; inspect it or explicitly retry the command. No second publish was sent", {
          workerId, artifactId, idempotencyKey, resultUnconfirmed: true,
        });
      }
    }
  }
  return {
    deployment: await waitForActiveDeployment(
      api,
      options,
      workerId,
      deployment,
      idempotencyKey,
      sleep,
    ),
    idempotencyKey,
  };
}

// Only this structured platform error earns a longer readiness wait. Never
// buffer an arbitrary application response or include its body in diagnostics.
async function postpaidStateUnavailable(response: Response, signal: AbortSignal): Promise<boolean> {
  if (response.status !== 503 || !response.body) return false;
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const body = new Uint8Array(HEALTH_ERROR_BODY_BYTES);
    let size = 0;
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done) {
        if (signal.aborted) return false;
        const parsed = JSON.parse(new TextDecoder().decode(body.subarray(0, size)));
        return parsed?.error?.code === POSTPAID_STATE_UNAVAILABLE;
      }
      if (size + value.byteLength > body.byteLength) return false;
      body.set(value, size);
      size += value.byteLength;
    }
  } catch {
    // Invalid, truncated or unavailable bodies are ordinary health failures.
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
  return false;
}

export async function checkWorkerHealth(
  worker: UnknownRecord,
  environmentName: "preview" | "production",
  path: string,
  fetchPublic: typeof fetch,
  sleep: (milliseconds: number) => Promise<void>,
  now: () => number = () => performance.now(),
): Promise<{ url: string; status: number; attempts: number }> {
  const environment = environmentOf(worker, environmentName);
  const publicUrl = text(environment.publicUrl);
  if (!publicUrl)
    throw new WorkerPushError("ACTIVE deployment has no publicUrl");
  let target: URL;
  try {
    target = new URL(publicUrl);
    const suffix = new URL(path, "https://health-path.invalid");
    target.pathname = `${target.pathname.replace(/\/$/, "")}${suffix.pathname}`;
    target.search = suffix.search;
    target.hash = suffix.hash;
  } catch {
    throw new WorkerPushError("xAPI returned an invalid Worker publicUrl");
  }
  if (target.protocol !== "https:" && target.hostname !== "localhost") {
    throw new WorkerPushError("Worker health URL must use HTTPS");
  }
  let lastStatus = 0;
  let lastErrorCode: string | undefined;
  let attempts = 0;
  const started = now();
  const remaining = () => HEALTH_TIMEOUT_MS - (now() - started);
  // Both an elapsed-time ceiling and an attempt ceiling: slow requests cannot
  // stretch the window, and injected/no-op sleeps cannot make polling infinite.
  while (attempts < HEALTH_AUTHORIZATION_ATTEMPTS && remaining() > 0) {
    attempts += 1;
    lastStatus = 0;
    lastErrorCode = undefined;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(10_000, remaining()));
    let response: Response | undefined;
    try {
      response = await fetchPublic(target, {
        method: "GET",
        headers: { Accept: "application/json" },
        redirect: "manual",
        signal: controller.signal,
      });
      lastStatus = response.status;
      if (response.ok && !controller.signal.aborted && remaining() > 0) {
        return {
          url: target.toString(),
          status: response.status,
          attempts,
        };
      }
      if (await postpaidStateUnavailable(response, controller.signal)) {
        lastErrorCode = POSTPAID_STATE_UNAVAILABLE;
      }
    } catch {
      // Preserve an HTTP status if headers arrived before the body failed.
    } finally {
      clearTimeout(timer);
      controller.abort();
      // Do not wait for cancellation of a streaming/never-ending body.
      if (response?.body && !response.body.locked) {
        void response.body.cancel().catch(() => undefined);
      }
    }
    if (attempts >= HEALTH_ATTEMPTS && lastErrorCode !== POSTPAID_STATE_UNAVAILABLE) break;
    if (attempts >= HEALTH_AUTHORIZATION_ATTEMPTS || remaining() <= 0) break;
    await sleep(Math.min(HEALTH_INTERVAL_MS, remaining()));
  }
  throw new WorkerPushError(
    lastErrorCode === POSTPAID_STATE_UNAVAILABLE
      ? "Deployment is ACTIVE but public access authorization is not yet ready; runtime readiness is unconfirmed"
      : "Deployment is ACTIVE but its health check failed",
    {
      publicUrl,
      healthUrl: target.toString(),
      lastStatus,
      ...(lastErrorCode ? { lastErrorCode } : {}),
      attempts,
      elapsedMs: Math.max(0, Math.round(now() - started)),
      deploymentStatus: "ACTIVE",
      healthReady: false,
      recovery: lastErrorCode === POSTPAID_STATE_UNAVAILABLE
        ? `Recheck healthUrl with a read-only GET and inspect with ${workerCli("inspect")} ${text(worker.id) || "<worker-id>"} --env ${environmentName}; do not republish to retry health`
        : `${workerCli("logs")} ${text(worker.id) || "<worker-id>"} --env ${environmentName}`,
    },
  );
}

function unsafePlanBlockers(
  plan: WorkerDeploymentPlan,
  unlinked: boolean,
): string[] {
  return plan.actions
    .filter(
      (action) =>
        action.operation === "BLOCKED" ||
        (action.operation === "MANUAL" && action.kind === "resource"),
    )
    .filter(
      (action) =>
        !(
          unlinked &&
          (action.kind === "secret" || action.kind === "deployment")
        ),
    )
    .map((action) => `${action.kind}:${action.key}`);
}

export async function pushWorkerProject(
  options: PushWorkerProjectOptions,
): Promise<WorkerPushResult> {
  if (options.environment !== "preview") {
    throw new WorkerPushError(
      "workers push only accepts --env preview; use workers promote for production",
    );
  }
  const api = options.client || (workersClient as PushClient);
  let prepared: Awaited<ReturnType<typeof prepareWorkerPlan>>;
  try {
    prepared = await prepareWorkerPlan({
      cwd: options.cwd,
      configPath: options.configPath,
      environment: "preview",
      clientOptions: options.clientOptions,
      client: api,
      runBuild: options.runBuild,
      buildTimeoutMs: options.buildTimeoutMs,
    });
  } catch (error) {
    if (error instanceof WorkerProjectBuildError) {
      throw new WorkerPushError(error.message, {
        remoteChangesApplied: false,
        ...error.recovery,
      });
    }
    throw error;
  }
  const { project, content: initialConfig } = readWorkerProject(options.cwd, options.configPath);
  if (initialConfig !== prepared.configContent)
    throw new WorkerPushError("Deployment configuration changed after plan; run push again to review the new plan", { remoteChangesApplied: false });
  const compatibility = readWranglerDeploymentSettings(project, "preview");
  const initialPlan = prepared.plan;
  const bundle = prepared.bundle;
  options.onPlan?.(initialPlan);
  const blockers = unsafePlanBlockers(initialPlan, !project.config.workerId);
  if (blockers.length || (options.nonInteractive && !initialPlan.canApply)) {
    const missing = initialPlan.actions.filter(action => action.kind === "secret" && action.operation === "BLOCKED").map(action => action.key);
    const firstSetup = !project.config.workerId && missing.length > 0 && blockers.length === 0;
    throw new WorkerPushError(
      firstSetup ? "New project requires Secret setup; no changes were applied" : "Preview plan requires reconciliation and no changes were applied",
      {
        blockers:
          blockers.length > 0
            ? blockers
            : initialPlan.actions
                .filter(
                  (action) =>
                    action.operation === "BLOCKED" ||
                    (action.operation === "MANUAL" &&
                      action.kind === "resource"),
                )
                .map((action) => `${action.kind}:${action.key}`),
        details: initialPlan.actions.filter(action => action.operation === "BLOCKED" || action.operation === "MANUAL").map(action => ({ kind: action.kind, key: action.key, message: action.message })),
        ...(firstSetup ? {
          missingSecrets: missing,
          setup: { command: "xapi", args: ["workers", "create", "--config", project.configPath, ...workerProfileArgs()] },
          next: "Run setup.command with setup.args to create and save workerId without provisioning resources, set the required Secrets with secrets apply/set, then rerun the original push command",
        } : { next: `Resolve BLOCKED and MANUAL resource items, then rerun ${workerCli("plan")} --env preview` }),
      },
    );
  }
  if (!options.nonInteractive) {
    const confirmed = await (options.confirm || terminalConfirm)(initialPlan);
    if (!confirmed)
      throw new WorkerPushError(
        "Preview push cancelled; no changes were applied",
      );
  }

  let workerState: { worker: UnknownRecord; id: string; created: boolean };
  if (readFileSync(project.configPath, "utf8") !== initialConfig ||
      JSON.stringify(readWranglerDeploymentSettings(project, "preview")) !== JSON.stringify(compatibility))
    throw new WorkerPushError("Deployment configuration changed after plan; run push again to review the new plan", { remoteChangesApplied: false });
  try {
    const priorWorkerIds = await readPriorWorkerIds(
      project,
      api,
      options.clientOptions,
    );
    workerState = await ensureWorker(
      project,
      initialConfig,
      api,
      options.clientOptions,
      priorWorkerIds,
    );
  } catch (error) {
    if (error instanceof WorkerPushError) throw error;
    throw new WorkerPushError(
      error instanceof Error
        ? error.message
        : "Unable to create or read Worker",
      undefined,
      { cause: error },
    );
  }
  const linkedProject = loadWorkerProject(project.rootDir, project.configPath);
  if (linkedProject.config.workerId !== workerState.id || JSON.stringify({ ...linkedProject.config, workerId: project.config.workerId }) !== JSON.stringify(project.config))
    throw new WorkerPushError("Deployment configuration changed during Worker setup; rerun plan", { workerId: workerState.id });
  if (initialPlan.remote.activeDeploymentId !== undefined &&
      initialPlan.remote.activeDeploymentId !== (text(environmentOf(workerState.worker, "preview").activeDeploymentId) || null))
    throw new WorkerPushError("Active deployment changed after plan; rerun plan before replacing it", {workerId: workerState.id});
  const nativeReceipts: unknown[] = [];
  let releasedDeploymentId: string | undefined;
  try {
    await ensureEnvironment(
      api,
      options.clientOptions,
      workerState.id,
      linkedProject.config.environments.preview,
    );
    const resources = await ensureManagedResources(
      api,
      options.clientOptions,
      workerState.id,
      "preview",
      linkedProject.config.environments.preview.resources,
      options.retentionPriceVersion,
      { sleep: options.sleep, onProgress: options.onProgress },
    );
    const nativePlan = prepared.nativePlan;
    const missing = await missingSecrets(
      api,
      options.clientOptions,
      workerState.id,
      compatibility.requiredSecrets || [],
    );
    if (missing.length) {
      throw new WorkerPushError(
        "Worker prerequisites were saved, but required Secrets are missing; the validated local build was not uploaded or deployed",
        {
          workerId: workerState.id,
          missingSecrets: missing,
          batchCommand: `${workerCli("secrets apply")} ${workerState.id} --env preview --env-file .env.worker`,
          next: "Set the missing Secret values, then rerun the original push command; workerId is already saved in the project config",
          commands: missing.map(
            (name) =>
              `${workerCli("secrets set")} ${workerState.id} ${name} --env preview --from-env ${name}`,
          ),
        },
      );
    }
    const artifact = await ensureArtifact(
      api,
      {...options.clientOptions,artifactUploadProgress:options.onProgress},
      workerState.id,
      bundle,
      options.sleep || ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds))),
    );
    const artifactId = text(artifact.id);
    if (!artifactId)
      throw new WorkerPushError("xAPI returned an Artifact without id");
    if (artifact.contentSha256 !== bundle.contentSha256) {
      throw new WorkerPushError(
        "xAPI Artifact hash does not match the local bundle",
        {
          artifactId,
        },
      );
    }
    const deployed = await ensureActiveDeployment(
      api,
      options.clientOptions,
      workerState.id,
      artifactId,
      "preview",
      compatibility,
      options.sleep ||
        ((milliseconds) =>
          new Promise((resolve) => setTimeout(resolve, milliseconds))),
      options.retentionPriceVersion,
      linkedProject.config.environments.preview.resources.map(resource => resource.bindingName),
      initialPlan.remote.activeDeploymentId,
      true,
      workerEnvironmentContainers(linkedProject.config,"preview"),
    );
    releasedDeploymentId = text(deployed.deployment.id);
    nativeReceipts.push(...await applyNativeDeploymentPhase(api, options.clientOptions, workerState.id, "preview", nativePlan, "AFTER_CODE"));
    const deploymentId = text(deployed.deployment.id);
    if (!deploymentId) {
      throw new WorkerPushError("ACTIVE deployment response is missing id");
    }
    const finalWorker = record(
      await api.getWorker(options.clientOptions, workerState.id),
      "Worker",
    );
    const finalEnvironment = environmentOf(finalWorker, "preview");
    const health = await checkWorkerHealth(
      finalWorker,
      "preview",
      linkedProject.config.environments.preview.healthCheck,
      options.fetchPublic || fetch,
      options.sleep ||
        ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds))),
    );
    const publicUrl = text(environmentOf(finalWorker, "preview").publicUrl)!;
    const inspection = await inspectWorker({
      workerId: workerState.id,
      environment: "preview",
      clientOptions: options.clientOptions,
      client: api,
    });
    return {
      schemaVersion: 1,
      status: "ACTIVE",
      initialPlan,
      nativeReceipts,
      events: {queueConsumers:nativePlan.consumers.map(item=>item.bindingName),crons:nativePlan.crons},
      worker: {
        id: workerState.id,
        created: workerState.created,
        configLinked: linkedProject.config.workerId === workerState.id,
      },
      resources,
      artifact: {
        id: artifactId,
        contentSha256: bundle.contentSha256,
        sizeBytes: bundle.sizeBytes,
      },
      deployment: {
        ...(deployed.deployment.containerRollout ? {containerRollout:deployed.deployment.containerRollout as Record<string,unknown>} : {}),
        id: deploymentId,
        status: "ACTIVE",
        idempotencyKey: deployed.idempotencyKey,
      },
      publicUrl,
      ...("bundle" in bundle.upload && bundle.upload.bundle.assets ? { routing: {
        mode: text(finalEnvironment.routingMode),
        webAppReady: finalEnvironment.webAppReady === true,
        publicOrigin: text(finalEnvironment.publicOrigin),
        publicBasePath: text(finalEnvironment.publicBasePath),
      } } : {}),
      health,
      healthReady: true,
      inspection,
      commands: {
        inspect: `${workerCli("inspect")} ${workerState.id} --env preview`,
        logs: `${workerCli("logs")} ${workerState.id} --env preview`,
        promote: `${workerCli("promote")} --to production`,
      },
    };
  } catch (error) {
    if (error instanceof WorkerPushError) {
      throw new WorkerPushError(error.message, {
        workerId: workerState.id,
        resourcesPreserved: true,
        releasedDeploymentId,
        nativeReceipts: [...nativeReceipts, ...(error instanceof NativeDeploymentError ? error.completed : [])],
        ...(error instanceof NativeDeploymentError ? { failedPhase: error.phase } : {}),
        ...error.recovery,
      }, { cause: error });
    }
    throw new WorkerPushError(
      error instanceof Error ? error.message : "Preview push failed",
      {
        workerId: workerState.id,
        resourcesPreserved: true,
        releasedDeploymentId,
        nativeReceipts: [...nativeReceipts, ...(error instanceof NativeDeploymentError ? error.completed : [])],
        ...(error instanceof NativeDeploymentError ? { failedPhase: error.phase } : {}),
        recovery: `${workerCli("plan")} --env preview`,
      },
      { cause: error },
    );
  }
}
