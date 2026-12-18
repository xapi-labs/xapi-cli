import { createInterface } from "node:readline/promises";
import type { WorkersClientOptions } from "./workers-client.ts";

/** Cloudflare's current single-request bulk secret mutation limit. xAPI does not
 * impose an artificial backend cap or auto-split batches; surface an upfront warning. */
export const CLOUDFLARE_BULK_SECRETS_SOFT_LIMIT = 100;

export interface WorkerSecretApplyMutation {
  name: string;
  value?: string;
  delete?: boolean;
}

export interface WorkerSecretsApplyPlan {
  schemaVersion: 1;
  workerId: string;
  environment: "preview" | "production";
  add: string[];
  update: string[];
  delete: string[];
  noopDelete: string[];
  summary: {
    add: number;
    update: number;
    delete: number;
    noopDelete: number;
    totalMutations: number;
  };
  warnings: string[];
}

export interface WorkerSecretsPlanClient {
  listWorkerSecrets(
    options: WorkersClientOptions,
    id: string,
    environment: string,
  ): Promise<unknown>;
  applyWorkerSecrets(
    options: WorkersClientOptions,
    id: string,
    environment: string,
    secrets: WorkerSecretApplyMutation[],
  ): Promise<unknown>;
}

export interface ApplyWorkerSecretsOptions {
  workerId: string;
  environment: "preview" | "production";
  values: Record<string, string>;
  deletes: string[];
  clientOptions: WorkersClientOptions;
  client: WorkerSecretsPlanClient;
  dryRun?: boolean;
  yes?: boolean;
  nonInteractive?: boolean;
  onPlan?: (plan: WorkerSecretsApplyPlan) => void;
  confirm?: (plan: WorkerSecretsApplyPlan) => Promise<boolean>;
}

function extractSecretNames(response: unknown): Set<string> {
  const rows = Array.isArray(response)
    ? response
    : response && typeof response === "object"
      ? ((response as Record<string, unknown>).secrets ??
        (response as Record<string, unknown>).items ??
        (response as Record<string, unknown>).data)
      : undefined;
  if (!Array.isArray(rows)) {
    throw new Error("xAPI returned an invalid Worker secrets list response");
  }
  const names = new Set<string>();
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const item = row as Record<string, unknown>;
    const name =
      typeof item.bindingName === "string" && item.bindingName
        ? item.bindingName
        : typeof item.name === "string" && item.name
          ? item.name
          : undefined;
    if (name) names.add(name);
  }
  return names;
}

/** Build a value-free secret change plan comparing desired inputs with live names.
 * Secret values are never stored in or echoed by the plan object. */
export function buildWorkerSecretsPlan(input: {
  workerId: string;
  environment: "preview" | "production";
  existingNames: ReadonlySet<string>;
  setNames: readonly string[];
  deleteNames: readonly string[];
}): WorkerSecretsApplyPlan {
  const uniqueSets = [...new Set(input.setNames)].sort();
  const uniqueDeletes = [...new Set(input.deleteNames)].sort();
  const add: string[] = [];
  const update: string[] = [];
  const del: string[] = [];
  const noopDelete: string[] = [];

  for (const name of uniqueSets) {
    if (input.existingNames.has(name)) update.push(name);
    else add.push(name);
  }
  for (const name of uniqueDeletes) {
    if (input.existingNames.has(name)) del.push(name);
    else noopDelete.push(name);
  }

  const totalMutations = uniqueSets.length + uniqueDeletes.length;
  const warnings: string[] = [];
  if (totalMutations > CLOUDFLARE_BULK_SECRETS_SOFT_LIMIT) {
    warnings.push(
      `Batch contains ${totalMutations} secret mutations; Cloudflare currently accepts at most ${CLOUDFLARE_BULK_SECRETS_SOFT_LIMIT} mutations in one bulk request and xAPI does not auto-split. Split into smaller batches if rejected.`,
    );
  }
  if (noopDelete.length > 0) {
    warnings.push(
      `${noopDelete.length} delete target(s) are not currently present in ${input.environment}: ${noopDelete.join(", ")}.`,
    );
  }

  return {
    schemaVersion: 1,
    workerId: input.workerId,
    environment: input.environment,
    add,
    update,
    delete: del,
    noopDelete,
    summary: {
      add: add.length,
      update: update.length,
      delete: del.length,
      noopDelete: noopDelete.length,
      totalMutations,
    },
    warnings,
  };
}

/** Format a human-readable plan summary with zero plaintext secret values. */
export function formatWorkerSecretsPlan(plan: WorkerSecretsApplyPlan): string {
  const lines = [
    `Worker Secrets Plan · ${plan.workerId} (${plan.environment})`,
    `Summary: +${plan.summary.add} add, ~${plan.summary.update} update, -${plan.summary.delete} delete${
      plan.summary.noopDelete ? `, ${plan.summary.noopDelete} already absent` : ""
    } (${plan.summary.totalMutations} total mutations; values hidden)`,
  ];
  for (const name of plan.add) lines.push(`  + ADD    ${name}`);
  for (const name of plan.update) lines.push(`  ~ UPDATE ${name}`);
  for (const name of plan.delete) lines.push(`  - DELETE ${name}`);
  for (const name of plan.noopDelete) lines.push(`  . NOOP   ${name} (not currently set)`);
  for (const warning of plan.warnings) lines.push(`WARNING: ${warning}`);
  return lines.join("\n");
}

async function terminalConfirmSecrets(plan: WorkerSecretsApplyPlan): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error(
      "Refusing to apply secret changes non-interactively without --yes; review the plan with --dry-run and rerun with --yes",
    );
  }
  const prompt = createInterface({
    input: process.stdin,
    output: process.stderr,
  });
  try {
    const answer = await prompt.question(
      `Apply secret changes to ${plan.environment} (${plan.summary.add} add, ${plan.summary.update} update, ${plan.summary.delete} delete)? [y/N] `,
    );
    return /^(?:y|yes)$/i.test(answer.trim());
  } finally {
    prompt.close();
  }
}

export async function applyWorkerSecretsWithPlan(
  options: ApplyWorkerSecretsOptions,
): Promise<unknown> {
  const setNames = Object.keys(options.values);
  const deleteNames = [...new Set(options.deletes)];
  const existingNames = extractSecretNames(
    await options.client.listWorkerSecrets(
      options.clientOptions,
      options.workerId,
      options.environment,
    ),
  );
  const plan = buildWorkerSecretsPlan({
    workerId: options.workerId,
    environment: options.environment,
    existingNames,
    setNames,
    deleteNames,
  });

  if (options.dryRun) {
    return { dryRun: true, applied: false, plan };
  }

  options.onPlan?.(plan);

  if (!options.yes) {
    if (options.nonInteractive) {
      throw new Error(
        "Refusing to apply secret changes non-interactively without --yes; review the plan with --dry-run and rerun with --yes",
      );
    }
    const confirmed = await (options.confirm || terminalConfirmSecrets)(plan);
    if (!confirmed) {
      throw new Error("Secret apply cancelled; no changes were applied");
    }
  }

  const mutations: WorkerSecretApplyMutation[] = [
    ...Object.entries(options.values).map(([name, value]) => ({ name, value })),
    ...deleteNames.map((name) => ({ name, delete: true })),
  ];
  return options.client.applyWorkerSecrets(
    options.clientOptions,
    options.workerId,
    options.environment,
    mutations,
  );
}
