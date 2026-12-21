import { createInterface } from "node:readline/promises";
import { workerCli } from "./workers-follow-up.ts";
import type { WorkersClientOptions } from "./workers-client.ts";

const ISO_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const UNIX_SECONDS_RE = /^\d{9,11}$/;

export const D1_TIME_TRAVEL_LIMITATIONS =
  "D1 Time Travel overwrites the database in place, cancels in-flight queries, retains up to 30 days of history, does NOT roll back Worker code, and cannot recover deleted databases.";

export interface D1TimeTravelClient {
  listWorkerResources(
    options: WorkersClientOptions,
    id: string,
    environment: string,
  ): Promise<unknown>;
  getWorkerD1TimeTravelBookmark(
    options: WorkersClientOptions,
    id: string,
    environment: string,
    resourceId: string,
    timestamp?: string,
  ): Promise<unknown>;
  restoreWorkerD1TimeTravel(
    options: WorkersClientOptions,
    id: string,
    environment: string,
    resourceId: string,
    input: { bookmark?: string; timestamp?: string; confirm: true },
  ): Promise<unknown>;
}

/**
 * Normalize a user-supplied timestamp into ISO 8601 / RFC 3339 UTC.
 * Accepts ISO 8601 strings (with timezone) or Unix epoch seconds (9-11 digits).
 */
export function normalizeTimeTravelTimestamp(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(
      "Timestamp cannot be empty; pass an ISO 8601 timestamp (e.g. 2026-12-18T00:00:00Z) or Unix seconds (e.g. 1766000000)",
    );
  }
  if (UNIX_SECONDS_RE.test(trimmed)) {
    const seconds = Number(trimmed);
    const date = new Date(seconds * 1000);
    if (!Number.isFinite(date.getTime())) {
      throw new Error(`Invalid Unix timestamp: ${raw}`);
    }
    return date.toISOString();
  }
  if (!ISO_TIMESTAMP_RE.test(trimmed) || !Number.isFinite(Date.parse(trimmed))) {
    throw new Error(
      `Invalid timestamp "${raw}"; pass ISO 8601 / RFC 3339 with timezone (e.g. 2026-12-18T00:00:00Z) or Unix seconds (e.g. 1766000000)`,
    );
  }
  return trimmed;
}

export function buildD1TimeTravelRestoreCommand(input: {
  workerId: string;
  environment: "preview" | "production";
  bindingName: string;
  bookmark: string;
}): string {
  return `${workerCli("d1 time-travel restore")} ${input.workerId} --env ${input.environment} --binding ${input.bindingName} --bookmark ${input.bookmark}`;
}

export async function resolveActiveD1Resource(
  api: Pick<D1TimeTravelClient, "listWorkerResources">,
  options: WorkersClientOptions,
  workerId: string,
  environment: "preview" | "production",
  bindingName: string,
): Promise<{ id: string; bindingName: string; providerResourceId?: string }> {
  const response: any = await api.listWorkerResources(
    options,
    workerId,
    environment,
  );
  const resources: any[] = Array.isArray(response) ? response : response?.data;
  if (!Array.isArray(resources)) {
    throw new Error("Invalid resource list response");
  }
  const matches = resources.filter(
    (resource) =>
      resource.bindingName === bindingName &&
      String(resource.type).toLowerCase() === "d1_database" &&
      resource.status === "ACTIVE",
  );
  if (matches.length !== 1 || !matches[0].id) {
    throw new Error(
      `Exactly one ACTIVE D1 binding ${bindingName} is required in ${environment}; inspect workers resources list first`,
    );
  }
  return {
    id: String(matches[0].id),
    bindingName: String(matches[0].bindingName),
    ...(typeof matches[0].providerResourceId === "string"
      ? { providerResourceId: matches[0].providerResourceId }
      : {}),
  };
}

export interface InspectD1TimeTravelInput {
  workerId: string;
  environment: "preview" | "production";
  bindingName: string;
  timestamp?: string;
}

export async function inspectD1TimeTravel(
  api: Pick<D1TimeTravelClient, "listWorkerResources" | "getWorkerD1TimeTravelBookmark">,
  options: WorkersClientOptions,
  input: InspectD1TimeTravelInput,
) {
  const normalizedTimestamp =
    input.timestamp !== undefined
      ? normalizeTimeTravelTimestamp(input.timestamp)
      : undefined;
  const resource = await resolveActiveD1Resource(
    api,
    options,
    input.workerId,
    input.environment,
    input.bindingName,
  );
  const response: any = await api.getWorkerD1TimeTravelBookmark(
    options,
    input.workerId,
    input.environment,
    resource.id,
    normalizedTimestamp,
  );
  const bookmark =
    typeof response?.bookmark === "string" && response.bookmark.trim()
      ? response.bookmark.trim()
      : null;
  if (!bookmark) {
    throw new Error("Backend returned an invalid D1 Time Travel bookmark response");
  }
  return {
    workerId: input.workerId,
    environment: input.environment,
    bindingName: input.bindingName,
    resourceId: resource.id,
    databaseId:
      typeof response.databaseId === "string"
        ? response.databaseId
        : resource.providerResourceId ?? null,
    bookmark,
    timestamp: normalizedTimestamp ?? null,
    restoreCommand: buildD1TimeTravelRestoreCommand({
      workerId: input.workerId,
      environment: input.environment,
      bindingName: input.bindingName,
      bookmark,
    }),
    limitations: D1_TIME_TRAVEL_LIMITATIONS,
  };
}

export interface RestoreD1TimeTravelInput {
  workerId: string;
  environment: "preview" | "production";
  bindingName: string;
  bookmark?: string;
  timestamp?: string;
  yes?: boolean;
  nonInteractive?: boolean;
  isInteractive?: boolean;
  confirm?: (summary: {
    workerId: string;
    environment: "preview" | "production";
    bindingName: string;
    resourceId: string;
    targetLabel: string;
    warning: string;
  }) => Promise<boolean>;
  onWarning?: (message: string) => void;
}

async function terminalConfirmRestore(summary: {
  bindingName: string;
  environment: string;
  resourceId: string;
  targetLabel: string;
  warning: string;
}): Promise<boolean> {
  const prompt = createInterface({
    input: process.stdin,
    output: process.stderr,
  });
  try {
    const answer = await prompt.question(
      `Restore D1 binding ${summary.bindingName} (${summary.environment}, resource ${summary.resourceId}) to ${summary.targetLabel}? This overwrites data in place and cancels in-flight queries. [y/N] `,
    );
    return /^(?:y|yes)$/i.test(answer.trim());
  } finally {
    prompt.close();
  }
}

export async function restoreD1TimeTravel(
  api: Pick<D1TimeTravelClient, "listWorkerResources" | "restoreWorkerD1TimeTravel">,
  options: WorkersClientOptions,
  input: RestoreD1TimeTravelInput,
) {
  const bookmark = input.bookmark?.trim() || undefined;
  const rawTimestamp = input.timestamp?.trim() || undefined;
  if (Boolean(bookmark) === Boolean(rawTimestamp)) {
    throw new Error("Provide exactly one of --bookmark or --timestamp");
  }
  const normalizedTimestamp = rawTimestamp
    ? normalizeTimeTravelTimestamp(rawTimestamp)
    : undefined;
  const resource = await resolveActiveD1Resource(
    api,
    options,
    input.workerId,
    input.environment,
    input.bindingName,
  );
  const targetLabel = bookmark
    ? `bookmark ${bookmark}`
    : `timestamp ${normalizedTimestamp}`;
  const warning = `WARNING: Restoring D1 binding ${input.bindingName} (${input.environment}) to ${targetLabel}. ${D1_TIME_TRAVEL_LIMITATIONS}`;
  input.onWarning?.(warning);

  if (!input.yes) {
    const interactive =
      input.isInteractive ?? Boolean(process.stdin.isTTY && process.stderr.isTTY);
    if (input.nonInteractive || !interactive) {
      throw new Error(
        "Refusing to overwrite D1 database in place without explicit confirmation; rerun interactively or pass --yes",
      );
    }
    const confirmFn = input.confirm ?? terminalConfirmRestore;
    const confirmed = await confirmFn({
      workerId: input.workerId,
      environment: input.environment,
      bindingName: input.bindingName,
      resourceId: resource.id,
      targetLabel,
      warning,
    });
    if (!confirmed) {
      throw new Error("D1 Time Travel restore cancelled by user");
    }
  }

  const response: any = await api.restoreWorkerD1TimeTravel(
    options,
    input.workerId,
    input.environment,
    resource.id,
    {
      ...(bookmark ? { bookmark } : { timestamp: normalizedTimestamp }),
      confirm: true,
    },
  );
  const restoredBookmark =
    typeof response?.restoredBookmark === "string"
      ? response.restoredBookmark
      : typeof response?.bookmark === "string"
        ? response.bookmark
        : null;
  const previousBookmark =
    typeof response?.previousBookmark === "string"
      ? response.previousBookmark
      : typeof response?.previous_bookmark === "string"
        ? response.previous_bookmark
        : null;
  const undoCommand = previousBookmark
    ? buildD1TimeTravelRestoreCommand({
        workerId: input.workerId,
        environment: input.environment,
        bindingName: input.bindingName,
        bookmark: previousBookmark,
      })
    : null;
  const migrationPlanCommand = `${workerCli("d1 migrations plan")} --binding ${input.bindingName} --env ${input.environment}`;

  return {
    workerId: input.workerId,
    environment: input.environment,
    bindingName: input.bindingName,
    resourceId: resource.id,
    target: bookmark
      ? { bookmark }
      : { timestamp: normalizedTimestamp },
    restoredBookmark,
    previousBookmark,
    message: typeof response?.message === "string" ? response.message : null,
    warning:
      typeof response?.warning === "string"
        ? response.warning
        : "In-flight queries were cancelled. Worker code was not rolled back; recheck d1 migrations plan.",
    undoCommand,
    nextSteps: [
      ...(undoCommand ? [`Undo this restore with: ${undoCommand}`] : []),
      `Recheck schema alignment with: ${migrationPlanCommand}`,
    ],
  };
}
