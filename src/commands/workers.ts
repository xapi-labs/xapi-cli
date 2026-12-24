import {pullWorkerDeploymentConfiguration} from '../workers-pull.ts';
import { workerBuildTimeout } from '../worker-build-timeout.ts';
import { randomUUID } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";
import { XAPI_ACTION_HOST, XAPI_API_HOST, getConfig, requireApiKey } from "../config.ts";
import { err, getFormat, output, type OutputFormat } from "../format.ts";
import { reportApiKeyAccessError } from "../api-key-access-error.ts";
import * as client from "../workers-client.ts";
import {WorkerArtifactObjectUploadError} from '../workers-direct-upload.ts';
import {
  initWorkerProject,
  type WorkerStarterTemplate,
} from "../workers-init.ts";
import { listWorkerTemplates } from "../workers-templates.ts";
import { importWranglerProject } from "../workers-wrangler-import.ts";
import {
  prepareWorkerPlan,
  type PlanClient,
  type WorkerDeploymentPlan,
} from "../workers-plan.ts";
import {
  formatWorkerPlan,
  useHumanWorkerPlanOutput,
} from "../workers-plan-output.ts";
import { pushWorkerProject, createLinkedWorkerProject, WorkerPushError } from "../workers-push.ts";
import {
  formatWorkerPushResult,
  useHumanWorkerPushOutput,
} from "../workers-push-output.ts";
import { promoteWorkerProject } from "../workers-promote.ts";
import { rollbackWorkerProject } from "../workers-rollback.ts";
import { readWorkerLogs, tailWorkerLogs } from "../workers-logs.ts";
import {
  addProjectResource,
  destroyProjectResource,
  pullProjectResources,
  removeProjectResource,
  updateProjectResource,
} from "../workers-project-resources.ts";
import { collectWorkerBillingLedger } from "../workers-billing-ledger.ts";
import { formatWorkerMetering } from "../workers-metering-output.ts";
import {
  loadWorkerArtifactInput,
  WorkerArtifactError,
} from "../workers-artifact.ts";
import {
  printWorkerBillingResponse,
  workerBillingOutputMode,
} from "../workers-billing-output.ts";
import { bindXdomainWorker } from "../workers-domain-bind.ts";
import { readWorkerDomainChallenge } from "../workers-domain-challenge.ts";
import { formatWorkerRetentionGuidance, type WorkerRetentionGuidanceOptions } from "../workers-operation-guidance.ts";
import { inspectWorker } from "../workers-inspect.ts";
import {
  formatWorkerInspection,
  useHumanWorkerInspectionOutput,
} from "../workers-inspect-output.ts";
import { loadWorkerProject, WorkerProjectConfigError } from "../workers-project.ts";
import { WorkerProjectBuildError } from "../workers-project-build.ts";
import { wranglerCronPauseWarning } from "../workers-native-events.ts";
import { planD1Migrations, publicD1MigrationPlan, applyD1Migrations, D1MigrationError } from "../workers-d1-migrations.ts";
import { applyWorkerSecretsWithPlan, formatWorkerSecretsPlan } from "../workers-secrets-plan.ts";
import { inspectD1TimeTravel, restoreD1TimeTravel } from "../workers-d1-time-travel.ts";
import { exportWorkerData, DataExportError } from '../workers-data-export.ts';

export const WORKERS_HELP = `xapi-to workers - Deploy and manage xAPI-hosted Cloudflare Workers

USAGE
  xapi-to workers <command> [args] [flags]

NORMAL PROJECT WORKFLOW (recommended)
  templates
  init [directory] --template TEMPLATE
  create --config xapi.worker.json     Create/link only; set Secrets before first push
  plan --env preview|production [--local]
                                       --local: build and plan a new, unlinked project
                                       without an API key or any remote read
  push --env preview
  pull --env preview|production [--output deployment-snapshot.json]
  promote --to production [--artifact ARTIFACT_ID]
  rollback --env preview|production (--to previous | --deployment DEPLOYMENT_ID)

INSPECTION AND OPERATIONS
  d1 export [worker-id] --env preview|production --binding NAME --output fresh.sql
    [--config PATH] [--export-id ID] (resume an existing job; poll at most 600s)
  r2 export [worker-id] --env preview|production --binding NAME --output fresh-directory
    [--config PATH] (live object listing, private manifest.jsonl; up to 4 downloads)
    Requires workers:write, or workers:read plus workers:data:read (read-only backup).
    workers:read alone cannot export. Fresh output only.
  d1 migrations plan --binding NAME --env preview|production [--config PATH]
  d1 migrations apply --binding NAME --env preview|production [--config PATH]
    plan lists local SQL only; apply explicitly changes the selected remote D1.
    push/promote do not execute SQL. Code rollback does not undo database changes.
  d1 time-travel info [worker-id] --env preview|production --binding NAME [--timestamp ISO|UNIX] [--config PATH]
  d1 time-travel restore [worker-id] --env preview|production --binding NAME (--bookmark BM | --timestamp ISO|UNIX) [--yes] [--non-interactive] [--config PATH]
    Point-in-time restore overwrites D1 in place, cancels in-flight queries, retains
    up to 30 days of history, and does not roll back Worker code.
  list
  get <worker-id>
  inspect [worker-id] --env preview|production
  audit <worker-id>
  invocations <worker-id> --env preview|production
  logs <worker-id> --env preview|production [--tail] [--since 10m]
  usage <worker-id> [--env preview|production]
  metering <worker-id> --env preview|production [--json]

ADVANCED ARTIFACT PRIMITIVES (custom CI and recovery only)
  operations <worker-id> [--cursor CURSOR] [--limit 20]
  create --name NAME --slug SLUG [--preview-budget USD|none] [--production-budget USD|none]

  upload <worker-id> --file dist/index.mjs|dist/ [--main worker.js]
  artifacts <worker-id>
  upload-status <worker-id> --upload UPLOAD_ID
  build <worker-id> --project . --entrypoint src/index.ts --command "npm run build"
  builds <worker-id>
  deploy <worker-id> --artifact ARTIFACT_ID --env preview|production

RESOURCES, BILLING, AND LIFECYCLE
  budget <worker-id> <environment> --daily-usd USD|none
  environment <worker-id> <environment> [--daily-usd USD] [--data-location apac] [--placement smart]
  billing-status
  billing ledger <worker-id> --env ENV [--all] [--snapshot-time ISO] [--json]
  retention show|quote|accept|resume|delete <worker-id> --env ENV
  billing prices|overview|usage|ledger|forecast|risk|lifecycle <worker-id> --env preview|production
  domains list <worker-id>
  domains challenge <worker-id> --env ENV --hostname HOSTNAME --format json
  domains attach <worker-id> --env ENV --xdomain-domain-id ID [--subdomain @]
  domains attach <worker-id> --env ENV --challenge-file challenge.json
  domains detach <worker-id> <domain-id> --yes
  domains retry <worker-id> <domain-id>
  schedules list <worker-id>
  schedules create <worker-id> --name NAME --cron "*/15 * * * *" --env preview --path /cron
  schedules runs <worker-id> <schedule-id>
  schedules run <worker-id> <schedule-id>
  schedules pause|resume <worker-id> <schedule-id>
  schedules delete <worker-id> <schedule-id> --yes
  bindings
  resources add --env preview|production|both --type TYPE --binding NAME
  resources update --env preview|production|both --type TYPE --binding NAME
  resources pull --env preview|production|both
  resources remove --env preview|production|both --binding NAME
  resources destroy --env preview|production --binding NAME --yes
  secrets list <worker-id> --env preview|production
  secrets status <worker-id> --env preview|production
  secrets set <worker-id> <NAME> --env ENV (--from-env VARIABLE | --stdin | --env-file .env)
  secrets apply <worker-id> --env ENV [--env-file .env] [--delete OLD_NAME,OTHER_NAME] [--dry-run] [--yes] [--non-interactive]
  secrets delete <worker-id> <NAME> --env ENV --yes
  provider-status
  capabilities
  artifact-provider-status
  build-provider-status
  delete <worker-id> --yes

CHOOSING A WORKFLOW
  Normal application: init -> plan -> push -> promote
  Required Secrets in CI: init -> create --config xapi.worker.json -> secrets apply -> plan -> push
  Read-only review: inspect; use plan when comparing local desired state
  workers plan runs the local build and validates the exact Artifact, then
  compares it with live state. It never writes to the xAPI control plane.
  workers build creates an Artifact in a managed Sandbox; it does not deploy.
  workers deploy activates an existing Artifact; it does not build or converge project state.

INSPECT FLAGS
  --env preview|production              Environment to inspect (required)
  --config PATH                         Locate workerId from xapi.worker.json
  --format json                         Emit the complete machine-readable report

CREATE FLAGS
  --template worker|agent       Official starter type (default: worker)
  --description TEXT
  --preview-budget USD|none    Explicit preview daily budget
  --production-budget USD|none Explicit production daily budget
  --data-location REGION        Default for new D1/R2: wnam|enam|weur|eeur|apac|oc
  --placement MODE              Worker execution placement: off|smart

INIT FLAGS
  --template TEMPLATE                   worker|agent|chat|webhook|persistent-agent
  --from-wrangler PATH                  Import an existing wrangler.jsonc or wrangler.toml
                                       Cannot combine with target directory, --template, --name, --slug, or --framework
  --accept-partial                      Write only after explicitly accepting unsupported fields
  --build-command COMMAND               Override the imported project build command
  --build-output PATH                   Override the deployable bundle/module path
  --build-main PATH                     Entrypoint inside a build-output directory
  --name NAME                           Worker display name
  --slug SLUG                           Stable lowercase Worker slug
  --preview-budget USD|none            New agent/chat: 0.25; other templates/imports: none
  --production-budget USD|none         Default: none
  --data-location REGION                Default for newly created D1/R2 resources
  --placement off|smart                 Cloudflare Worker placement metadata
  --force                               Overwrite template-managed files only
  --framework auto|react|vite|vue|next  Override existing package detection

PLAN FLAGS
  --env preview|production              Environment to compare (required)
  --config PATH                         Explicit xapi.worker.json path
  Interactive terminals show a review view by default; use --format json for CI

PUSH FLAGS
  --env preview                         Required; production uses workers promote
  --config PATH                         Explicit xapi.worker.json path
  --non-interactive                     CI mode; never bypasses BLOCKED checks
  --retention-price-version VERSION     Current freeze quote; no separate policy acceptance required

PROMOTE FLAGS
  --to production                       Required explicit production target
  --artifact ARTIFACT_ID                ACTIVE preview Artifact (default: latest)
  --config PATH                         Explicit xapi.worker.json path
  --non-interactive                     CI mode after all production preflights pass
  --retention-price-version VERSION     Explicit accepted freeze quote for new production resources

ROLLBACK FLAGS
  --env preview|production              Environment whose code will be rolled back
  --to previous                         Select the latest different successful version
  --deployment DEPLOYMENT_ID            Select an explicit historical deployment
  --config PATH                         Explicit xapi.worker.json path
  --non-interactive                     Explicit CI confirmation for production

LOG FLAGS
  --tail                                Poll continuously; Ctrl-C stops cleanly
  --since 30s|10m|2h                    Include only recent log events
  --level debug|info|log|warn|error     Filter by exact log level
  --request-id ID                       Filter one xAPI request trace
  --deployment DEPLOYMENT_ID            Filter by the derived deployment timeline

BILLING FLAGS
  --env preview|production              Environment to inspect (required)
  --json                                Emit the public API schema unchanged
  --snapshot-time ISO                   Reuse one coherent Backend snapshot
  --from ISO --to ISO                   Usage range on five-minute boundaries
  --metric NAME --resource-id ID        Filter usage or ledger
  --cursor OPAQUE --limit 1..100        Page ledger without decoding its cursor

UPLOAD FLAGS
  --file PATH                   Single ES module or code-module directory (required)
  --main PATH                   Entrypoint relative to --file when it is a directory
  --idempotency-key KEY         Stable retry key (generated when omitted)

OPTIONAL SANDBOX BUILD FLAGS
  --project PATH                Project directory (default: current directory)
  --entrypoint PATH             Source entrypoint inside the project (required)
  --command COMMAND             Sandbox build command (required)
  --output PATH                 Bundled ES module path (default: dist/index.mjs)
  --idempotency-key KEY         Stable retry key (generated when omitted)

DEPLOY FLAGS
  --artifact ARTIFACT_ID        Immutable uploaded or built artifact (required)
  --env preview|production      Target environment (default: preview)
  --compatibility-date YYYY-MM-DD
  --compatibility-flags a,b
  --idempotency-key KEY         Stable retry key (generated when omitted)

RESOURCE FLAGS
  --env preview|production|both Project resource environment
  --config PATH                 Explicit xapi.worker.json path
  --type kv|d1|r2|do|queue|workflow
  --class-name NAME             Exported Durable Object or native Workflow class
  --workflow-name NAME          Optional native Workflow name
  --location REGION             D1/R2 placement: wnam|enam|weur|eeur|apac|oc
  --read-replication MODE       D1 replicas: auto|disabled
  --binding NAME                Uppercase env binding, for example STATE or FILES
  --yes                         Required for physical resource destruction

CONTAINERS
  Declare prebuilt Container images in Wrangler and xapi.worker.json. Each
  Container class must have a Durable Object resource in preview and production.
  Container Applications are reconciled by plan/push; do not create them with
  workers resources create.

ADVANCED REMOTE RESOURCE COMMANDS
  These recovery/debug commands mutate live state without updating xapi.worker.json.
  resources list <worker-id> --env preview|production
  resources create <worker-id> --env ENV --type TYPE --binding NAME
  resources queue-messages <pull|ack> <worker-id> <resource-id> --env ENV --body JSON
  resources queue-consumer <configure|disable> <worker-id> <resource-id> --env ENV [--body JSON]
  resources delete <worker-id> <resource-id> --env ENV --yes

SECRET FLAGS
  --from-env VARIABLE           Read value from a local environment variable
  --stdin                       Read one value from stdin without shell history
  --env-file PATH               Read one named value or apply all entries in memory
  --delete NAME,NAME            Delete names in the same batch apply

AUTHORIZATION
  API keys need workers:read for reads and workers:write for mutations.
  D1/R2 exports need workers:write, or workers:read plus workers:data:read.
  workers:write includes export because a deployed Worker can read its bindings.
  XAPI_KEY overrides XAPI_API_KEY, the default profile and ~/.xapi/config.json.
  Unset both key variables before using --profile <name> or XAPI_PROFILE.

EXAMPLES
  xapi-to workers templates
  xapi-to workers init my-agent --template persistent-agent
  xapi-to workers init . --framework vite
  xapi-to workers init --from-wrangler ./wrangler.jsonc
  xapi-to workers plan --env preview --format json
  xapi-to workers push --env preview
  xapi-to workers promote --to production
  xapi-to workers rollback --env production --to previous
  xapi-to workers create --name "Daily agent" --slug daily-agent \
    --preview-budget 0.25 --production-budget 2
  xapi-to workers upload <id> --file dist/index.mjs
  xapi-to workers upload <id> --file dist/ --main worker.js
  xapi-to workers deploy <id> --artifact <artifact-id> --env preview
  xapi-to workers billing overview <id> --env production
  xapi-to workers billing usage <id> --env production --json
  xapi-to workers build <id> --entrypoint src/index.ts --command "npm run build" [--build-timeout 30m]
  xapi-to workers resources add --env both --type d1 --binding DB
  xapi-to workers resources update --env preview --type d1 --binding DB --location weur
  xapi-to workers resources pull --env preview
  DEEPSEEK_KEY=... xapi-to workers secrets set <id> MODEL_KEY \
    --env preview --from-env DEEPSEEK_KEY
  xapi-to workers list --format table
`;

export const WORKERS_INIT_HELP = `xapi-to workers init - Initialize an xAPI Worker project

USAGE
  xapi-to workers init [directory] [flags]

STARTING POINTS
  New Worker
    xapi workers init my-agent --template persistent-agent

  Existing React, Vite, Vue, or static Next.js package
    cd app && xapi workers init
    Detection preserves existing dev, build, and test scripts.

  Existing Worker with Wrangler
    xapi workers init --from-wrangler ./wrangler.jsonc

  Next.js SSR
    Run vinext check/init first, then import its generated Wrangler config.

WRITES
  Existing static frontends gain xapi.worker.json, wrangler.jsonc,
  xapi-worker/index.mjs, and local ignore entries. Existing package.json,
  dependencies, scripts, and lockfiles are preserved.
  Re-running init is not a resource synchronization operation.

FLAGS
  --template worker|agent|chat|webhook|persistent-agent
  --framework auto|react|vite|vue|next
  --from-wrangler PATH
  --accept-partial
  --build-command COMMAND
  --build-output PATH
  --build-main PATH
  --name NAME
  --slug SLUG
  --preview-budget USD
  --production-budget USD
  --data-location wnam|enam|weur|eeur|apac|oc
  --placement off|smart
  --force
`;

export const WORKERS_RESOURCES_HELP = `xapi-to workers resources - Reconcile managed Worker resources

STATE MODEL
  xapi.worker.json is desired state. xAPI is live state. workers plan reads and
  compares both; the CLI keeps no third cached state file.

PROJECT COMMANDS
  add      Declare a new resource locally; plan then push/promote.
  update   Replace one complete existing declaration locally; linked resource
           type and Durable Object class cannot change in place.
  pull     Adopt supported healthy live-only resources into desired state.
  remove   Stop declaring a resource; live data remains and may keep billing.
  queue-consumer configure|disable  Configure or stop deliveries through an owned Queue.
  queue-messages pull|ack           Pull messages or acknowledge/retry native leases.
  destroy  Remove one environment declaration and request live data deletion;
           requires --yes and a prior backup.

USAGE
  xapi workers resources add --env preview|production|both --type TYPE --binding NAME
  xapi workers resources update --env preview|production|both --type TYPE --binding NAME
  xapi workers resources pull --env preview|production|both
  xapi workers resources remove --env preview|production|both --binding NAME
  xapi workers resources destroy --env preview|production --binding NAME --yes
  xapi workers resources queue-consumer <configure|disable> <worker-id> <resource-id> --env ENV [--body JSON]

RESOURCE FLAGS
  --type kv|d1|r2|do|queue|workflow
  --class-name NAME
  --workflow-name NAME          Requires --type workflow and --class-name
  --location wnam|enam|weur|eeur|apac|oc
  --read-replication auto|disabled
  --config PATH

SAFE FLOW
  xapi workers resources add --env preview --type d1 --binding DB --location apac
  xapi workers plan --env preview
  xapi workers push --env preview

  Live location and D1 replication changes cannot be updated in place. Create a
  new binding, migrate data, and switch explicitly when plan reports BLOCKED.

ADVANCED LIVE-ONLY COMMANDS
  list/create/delete <worker-id> operate on live state without updating the
  project file. Use them only for recovery or custom control-plane automation.
`;

const COMMON_FLAGS = new Set(["help", "format"]);

function options() {
  const cfg = getConfig();
  requireApiKey(cfg);
  return { apiHost: XAPI_API_HOST, apiKey: cfg.apiKey!, artifactUploadProgress: (message:string)=>console.error(message), operationWait: {
    onWait: (event: import('../workers-operation-wait.ts').WorkerOperationWaitEvent) => {
      process.stderr.write(event.phase === 'ready'
        ? `Operation ${event.operationId} finished; submitting the current request.\n`
        : `Waiting for operation ${event.operationId} (${event.state}); current request has not started.\n`);
    },
  } };
}

function printWorkerPlan(
  plan: WorkerDeploymentPlan,
  flagFormat?: string,
  diagnostic = false,
) {
  if (
    useHumanWorkerPlanOutput({
      flagFormat,
      envFormat: process.env.XAPI_OUTPUT,
      stdoutIsTTY: process.stdout.isTTY,
    })
  ) {
    console.log(formatWorkerPlan(plan));
    return;
  }
  if (diagnostic && (flagFormat || getFormat()) === 'json') console.error(JSON.stringify(plan));
  else output(plan, flagFormat as OutputFormat | undefined);
}

function printWorkerPushResult(
  result: Awaited<ReturnType<typeof pushWorkerProject>>,
  flagFormat?: string,
) {
  if (
    useHumanWorkerPushOutput({
      flagFormat,
      envFormat: process.env.XAPI_OUTPUT,
      stdoutIsTTY: process.stdout.isTTY,
    })
  ) {
    console.log(formatWorkerPushResult(result));
    return;
  }
  output(result, flagFormat as OutputFormat | undefined);
}

function required(value: string | undefined, flag: string): string {
  if (!value || value === "true") err(`${flag} is required`);
  return value;
}

function budget(value: string | undefined, flag: string): number | null {
  if (value === undefined || value === "none") return null;
  const amount = Number(required(value, flag));
  if (!Number.isFinite(amount) || amount < 0) {
    err(`${flag} must be a finite nonnegative USD amount, or none`);
  }
  return amount;
}

type WorkerDataLocation = "wnam" | "enam" | "weur" | "eeur" | "apac" | "oc";

function dataLocation(value: string | undefined): WorkerDataLocation | undefined {
  if (!value) return undefined;
  if (!["wnam", "enam", "weur", "eeur", "apac", "oc"].includes(value))
    err("--data-location must be wnam, enam, weur, eeur, apac, or oc");
  return value as WorkerDataLocation;
}

function placementMode(value: string | undefined): "off" | "smart" | undefined {
  if (!value) return undefined;
  if (!["off", "smart"].includes(value)) err("--placement must be off or smart");
  return value as "off" | "smart";
}

function durationMs(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const match = /^(\d+)(ms|s|m)$/.exec(value);
  if (!match) err("--timeout must use ms, s, or m, for example 120s");
  const amount = Number(match![1]);
  const scale = match![2] === "ms" ? 1 : match![2] === "s" ? 1_000 : 60_000;
  const result = amount * scale;
  if (!Number.isSafeInteger(result) || result < 1_000 || result > 10 * 60_000) {
    err("--timeout must be between 1s and 10m");
  }
  return result;
}

function assertFlags(
  flags: Record<string, string>,
  allowed: readonly string[] = [],
): void {
  const valid = new Set([...COMMON_FLAGS, ...allowed]);
  const unknown = Object.keys(flags).filter((flag) => !valid.has(flag));
  if (unknown.length) {
    err(
      `unknown workers flag: ${unknown.map((flag) => `--${flag}`).join(", ")}`,
      {
        validFlags: [...valid].sort().map((flag) => `--${flag}`),
      },
    );
  }
}

function oneId(args: string[], usage: string): string {
  if (args.length !== 1) err(usage);
  return args[0];
}

function environment(value: string | undefined): string {
  const result = required(value, "--env");
  if (!["preview", "production"].includes(result)) {
    err("--env must be preview or production");
  }
  return result;
}

export function parseWorkerSecretEnv(source:string):Record<string,string> {
  const values:Record<string,string>=Object.create(null);
  for(const [index,raw] of source.split(/\r?\n/).entries()) {
    const line=raw.trim();
    if(!line||line.startsWith('#'))continue;
    const normalized=line.startsWith('export ')?line.slice(7).trim():line;
    const separator=normalized.indexOf('=');
    if(separator<=0)err(`invalid secret env entry on line ${index+1}`);
    const name=normalized.slice(0,separator).trim();
    if(!name)err(`empty secret name on line ${index+1}`);
    let value=normalized.slice(separator+1).trim();
    if((value.startsWith('"')&&value.endsWith('"'))||(value.startsWith("'")&&value.endsWith("'")))value=value.slice(1,-1);
    if(!value)err(`secret ${name} is empty`);
    values[name]=value;
  }
  return values;
}

async function readSecretStdin() {
  let value='';
  for await(const chunk of process.stdin)value+=chunk.toString();
  value=value.replace(/[\r\n]+$/,'');
  if(!value)err('stdin secret value is empty');
  return value;
}

async function secretValue(flags:Record<string,string>,bindingName:string) {
  const sources=['from-env','stdin','env-file'].filter(flag=>flags[flag]!==undefined);
  if(sources.length!==1)err('choose exactly one of --from-env, --stdin, or --env-file');
  if(flags['from-env']) {
    const value=process.env[flags['from-env']];
    if(!value)err(`environment variable ${flags['from-env']} is empty or missing`);
    return value;
  }
  if(flags.stdin==='true')return readSecretStdin();
  if(!flags['env-file']||flags['env-file']==='true')err('--env-file requires a path');
  const values=parseWorkerSecretEnv(await readFile(resolve(flags['env-file']),'utf8'));
  const key=flags['from-env']||bindingName;
  if(!values[key])err(`secret ${key} is empty or missing from ${flags['env-file']}`);
  return values[key];
}

const IGNORED_DIRECTORIES = new Set([
  ".aws",
  ".docker",
  ".git",
  ".gnupg",
  ".ssh",
  ".xapi",
  "dist",
  "node_modules",
]);
const SECRET_FILE =
  /^(?:\.env(?:\..*)?|\.git-credentials|\.netrc|\.npmrc|\.yarnrc(?:\..*)?|.*\.(?:pem|key|p12|pfx)|id_(?:rsa|ecdsa|ed25519))$/i;

async function projectFiles(project: string) {
  const files: Array<{
    path: string;
    content: string;
    encoding: "utf8" | "base64";
  }> = [];
  let total = 0;
  async function walk(directory: string): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory() && IGNORED_DIRECTORIES.has(entry.name)) continue;
      if (SECRET_FILE.test(entry.name)) continue;
      const absolute = resolve(directory, entry.name);
      if (entry.isDirectory()) {
        await walk(absolute);
        continue;
      }
      if (!entry.isFile()) continue;
      // Apply the existing aggregate budget before allocating a large file;
      // the post-read check also covers files changed during collection.
      const info = await stat(absolute);
      if (total + info.size > 20 * 1024 * 1024)
        err("Worker build source exceeds the backend 20 MiB decoded-content budget");
      const buffer = await readFile(absolute);
      total += buffer.length;
      if (total > 20 * 1024 * 1024)
        err("Worker build source exceeds the backend 20 MiB decoded-content budget");
      const path = relative(project, absolute).split(sep).join("/");
      const binary = buffer.includes(0);
      const content = binary ? buffer.toString("base64") : buffer.toString("utf8");
      files.push({
        path,
        content,
        encoding: binary ? "base64" : "utf8",
      });
    }
  }
  await walk(project);
  return files;
}

function workerOperationError(error: unknown, fallback: string): never {
  const context = error instanceof WorkerPushError ? error.recovery
    : error instanceof D1MigrationError ? error.details
    : undefined;
  reportApiKeyAccessError(error, fallback, { context });
  err(error instanceof Error ? error.message : fallback, context);
}

export async function workersCommand(
  args: string[],
  flags: Record<string, string>,
): Promise<void> {
  try {
    await runWorkersCommand(args, flags);
  } catch (error) {
    const context = error instanceof WorkerProjectConfigError && error.code === 'worker_project_resource_destroy_failed'
      ? { recovery: error.message }
      : undefined;
    reportApiKeyAccessError(error, 'Worker request failed', { context });
    throw error;
  }
}

async function runWorkersCommand(
  args: string[],
  flags: Record<string, string>,
): Promise<void> {
  if (flags.help) {
    if (args[0] === "init") {
      console.log(WORKERS_INIT_HELP);
      return;
    }
    if (args[0] === "resources") {
      console.log(WORKERS_RESOURCES_HELP);
      return;
    }
    console.log(WORKERS_HELP);
    return;
  }
  if (args.length === 0) {
    console.log(WORKERS_HELP);
    return;
  }
  const [command, ...rest] = args;
  if ((command === 'd1' || command === 'r2') && rest[0] === 'export') {
    assertFlags(flags, ['env', 'binding', 'output', 'config', ...(command === 'd1' ? ['export-id'] : [])]);
    if (rest.length > 2) err('usage: workers d1|r2 export [worker-id] --env ENV --binding NAME --output PATH');
    const env = environment(flags.env);
    const binding = required(flags.binding, '--binding');
    const destination = required(flags.output, '--output');
    if (flags.config !== undefined) required(flags.config, '--config');
    if (flags['export-id'] !== undefined) required(flags['export-id'], '--export-id');
    const apiOptions = options();
    try {
      const id = rest[1] || loadWorkerProject(process.cwd(), flags.config).config.workerId;
      if (!id) err('Project has no workerId; link an existing Worker before exporting');
      output(await exportWorkerData(command, client, apiOptions, {
        workerId: id, environment: env, binding, output: destination, exportId: flags['export-id'],
      }, { progress: state => console.error(JSON.stringify({ exportId: state.exportId, status: state.status })) }),
      flags.format as OutputFormat | undefined);
    } catch (error) {
      if (error instanceof DataExportError) {
        reportApiKeyAccessError(error, error.message, { context: error.details });
        err(error.message, error.details);
      }
      err('Worker data export configuration failed');
    }
    return;
  }
  switch (command) {
    case "d1": {
      const [group, action, ...extra] = rest;
      if (group === "time-travel") {
        if (action === "info") {
          assertFlags(flags, ["env", "binding", "timestamp", "config"]);
          if (extra.length > 1) {
            err("usage: workers d1 time-travel info [worker-id] --env preview|production --binding NAME [--timestamp ISO|UNIX] [--config PATH]");
          }
          if (flags.config === "true" || flags.config === "") err("--config requires a path");
          if (flags.timestamp === "true" || flags.timestamp === "") err("--timestamp requires an ISO 8601 timestamp or Unix seconds");
          const env = environment(flags.env) as "preview" | "production";
          const binding = required(flags.binding, "--binding");
          try {
            const workerId =
              extra[0] || loadWorkerProject(process.cwd(), flags.config).config.workerId;
            if (!workerId) {
              err("Project has no workerId; pass <worker-id> or link an existing Worker first");
            }
            output(
              await inspectD1TimeTravel(client, options(), {
                workerId,
                environment: env,
                bindingName: binding,
                timestamp: flags.timestamp,
              }),
              flags.format as OutputFormat | undefined,
            );
          } catch (error) {
            workerOperationError(error, "D1 Time Travel info failed");
          }
          return;
        }
        if (action === "restore") {
          assertFlags(flags, [
            "env",
            "binding",
            "bookmark",
            "timestamp",
            "yes",
            "non-interactive",
            "config",
          ]);
          if (extra.length > 1) {
            err("usage: workers d1 time-travel restore [worker-id] --env preview|production --binding NAME (--bookmark BM | --timestamp ISO|UNIX) [--yes] [--non-interactive] [--config PATH]");
          }
          if (flags.config === "true" || flags.config === "") err("--config requires a path");
          if (flags.bookmark === "true" || flags.bookmark === "") err("--bookmark requires a D1 bookmark");
          if (flags.timestamp === "true" || flags.timestamp === "") err("--timestamp requires an ISO 8601 timestamp or Unix seconds");
          if (flags.yes && flags.yes !== "true") err("--yes does not accept a value");
          if (flags["non-interactive"] && flags["non-interactive"] !== "true") {
            err("--non-interactive does not accept a value");
          }
          const env = environment(flags.env) as "preview" | "production";
          const binding = required(flags.binding, "--binding");
          try {
            const workerId =
              extra[0] || loadWorkerProject(process.cwd(), flags.config).config.workerId;
            if (!workerId) {
              err("Project has no workerId; pass <worker-id> or link an existing Worker first");
            }
            const result = await restoreD1TimeTravel(client, options(), {
              workerId,
              environment: env,
              bindingName: binding,
              bookmark: flags.bookmark,
              timestamp: flags.timestamp,
              yes: flags.yes === "true",
              nonInteractive: flags["non-interactive"] === "true",
              onWarning: (message) => console.error(message),
            });
            if (result.undoCommand) {
              console.error(`Undo restore with: ${result.undoCommand}`);
            }
            output(result, flags.format as OutputFormat | undefined);
          } catch (error) {
            workerOperationError(error, "D1 Time Travel restore failed");
          }
          return;
        }
        err("usage: workers d1 time-travel <info|restore> [worker-id] --env preview|production --binding NAME ...");
      }
      assertFlags(flags, ["env", "binding", "config"]);
      if (group !== "migrations" || !["plan", "apply"].includes(action) || extra.length)
        err("usage: workers d1 <migrations|time-travel|export> ...");
      if (flags.config === "true" || flags.config === "") err("--config requires a path");
      const env = environment(flags.env) as "preview" | "production";
      const binding = required(flags.binding, "--binding");
      try {
        const project = loadWorkerProject(process.cwd(), flags.config);
        const plan = planD1Migrations(project, env, binding);
        if (action === "plan") {
          output(publicD1MigrationPlan(plan), flags.format as OutputFormat | undefined);
          return;
        }
        const workerId = project.config.workerId;
        if (!workerId) err("Project has no workerId; create/link the Worker and D1 resource before applying migrations");
        output(await applyD1Migrations(client, options(), workerId, plan), flags.format as OutputFormat | undefined);
      } catch (error) {
        workerOperationError(error, "D1 migration command failed");
      }
      return;
    }
    case "operations": {
      assertFlags(flags,["cursor","limit"]);
      if(rest.length!==1)err("usage: xapi-to workers operations <worker-id> [--cursor CURSOR] [--limit N]");
      output(await client.workerControlOperations(options(),rest[0],{cursor:flags.cursor,limit:flags.limit}));
      return;
    }
    case "pull": {
      assertFlags(flags,["env","config","output"]);
      if(rest.length)err("usage: xapi-to workers pull --env preview|production [--output FILE]");
      const environment=flags.env;
      if(environment!=="preview"&&environment!=="production")err("--env must be preview or production");
      if(flags.output==="true")err("--output requires a file path");
      output(await pullWorkerDeploymentConfiguration({environment,cwd:process.cwd(),
        configPath:flags.config,outputPath:flags.output,clientOptions:options()}));
      return;
    }
    case "templates": {
      assertFlags(flags);
      if (rest.length) err("usage: xapi-to workers templates");
      output(listWorkerTemplates());
      return;
    }
    case "init": {
      assertFlags(flags, [
        "template",
        "from-wrangler",
        "accept-partial",
        "build-command",
        "build-output",
        "build-main",
        "name",
        "slug",
        "preview-budget",
        "production-budget",
        "force",
        "framework",
        "data-location",
        "placement",
      ]);
      if (rest.length > 1) {
        err("usage: xapi-to workers init [directory] [flags]");
      }
      if (Object.hasOwn(flags, "from-wrangler")) {
        if (!flags["from-wrangler"] || flags["from-wrangler"] === "true") {
          err("--from-wrangler requires a .jsonc, .json, or .toml path");
        }
        if (rest.length || flags.template || flags.name || flags.slug || flags.framework) {
          err(
            "--from-wrangler cannot be combined with a target directory, --template, --name, --slug, or --framework",
          );
        }
        if (flags["accept-partial"] && flags["accept-partial"] !== "true") {
          err("--accept-partial does not accept a value");
        }
        if (flags.force && flags.force !== "true") {
          err("--force does not accept a value");
        }
        for (const flag of ["build-command", "build-output", "build-main"]) {
          if (flags[flag] === "true" || flags[flag] === "") {
            err(`--${flag} requires a value`);
          }
        }
        let result;
        try {
          result = importWranglerProject({
            wranglerPath: flags["from-wrangler"],
            acceptPartial: flags["accept-partial"] === "true",
            force: flags.force === "true",
            buildCommand: flags["build-command"],
            buildOutput: flags["build-output"],
            buildMain: flags["build-main"],
            previewDailyBudgetUsd: flags["preview-budget"]
              ? budget(flags["preview-budget"], "--preview-budget")
              : null,
            productionDailyBudgetUsd: flags["production-budget"]
              ? budget(flags["production-budget"], "--production-budget")
              : null,
            defaultResourceLocation: dataLocation(flags["data-location"]),
            placementMode: placementMode(flags.placement),
          });
        } catch (error) {
          err(
            error instanceof Error
              ? error.message
              : "Unable to import Wrangler project",
          );
        }
        output(result);
        if (!result.wrote) {
          err(
            "Wrangler import contains unsupported fields; no files were written",
          );
        }
        return;
      }
      if (flags["accept-partial"]) {
        err("--accept-partial is only valid with --from-wrangler");
      }
      for (const flag of ["build-command", "build-output", "build-main"]) {
        if (flags[flag]) err(`--${flag} is only valid with --from-wrangler`);
      }
      if (flags.framework === "true" || flags.framework === "") {
        err("--framework requires auto, react, vite, vue, or next");
      }
      const template = (flags.template || "worker") as WorkerStarterTemplate;
      if (flags.force && flags.force !== "true") {
        err("--force does not accept a value");
      }
      try {
        output(
          initWorkerProject({
            target: rest[0] || ".",
            template,
            name: flags.name === "true" ? undefined : flags.name,
            slug: flags.slug === "true" ? undefined : flags.slug,
            previewDailyBudgetUsd: flags["preview-budget"]
              ? budget(flags["preview-budget"], "--preview-budget")
              : undefined,
            productionDailyBudgetUsd: flags["production-budget"]
              ? budget(flags["production-budget"], "--production-budget")
              : null,
            defaultResourceLocation: dataLocation(flags["data-location"]),
            placementMode: placementMode(flags.placement),
            force: flags.force === "true",
            framework: flags.framework === "true" ? undefined : flags.framework,
          }),
        );
      } catch (error) {
        err(
          error instanceof Error
            ? error.message
            : "Unable to initialize Worker project",
        );
      }
      return;
    }
    case "plan": {
      assertFlags(flags, ["env", "config", "local"]);
      if (rest.length) err("usage: xapi-to workers plan --env ENV");
      if (flags.config === "true" || flags.config === "") {
        err("--config requires a path");
      }
      if (flags.local !== undefined && flags.local !== "true") err("--local does not accept a value");
      const local = flags.local === "true";
      if (local && loadWorkerProject(process.cwd(), flags.config).config.workerId) {
        err("--local plans a project that is not linked to a Worker yet; run plan without --local");
      }
      try {
        const prepared = await prepareWorkerPlan({
          environment: environment(flags.env) as "preview" | "production",
          configPath: flags.config,
          ...(local
            ? {
                // An unlinked project only reads the Worker list (slug check);
                // a local plan reads nothing remote and leaves that to create.
                clientOptions: { apiHost: XAPI_API_HOST, apiKey: "" },
                client: { listWorkers: async () => [] } as unknown as PlanClient,
              }
            : { clientOptions: options() }),
        });
        if (local) console.error("Local plan: no remote state was read; workers create checks the slug.");
        printWorkerPlan(prepared.plan, flags.format);
      } catch (error) {
        if (error instanceof WorkerProjectBuildError) {
          err(error.message, {
            remoteChangesApplied: false,
            ...error.recovery,
          });
        }
        workerOperationError(error, "Worker plan failed");
      }
      return;
    }
    case "retention": {
      assertFlags(flags, ["env", "type", "price-version", "yes", "json"]);
      const [action, id, ...extra] = rest;
      if (!id || extra.length || !["show", "quote", "accept", "resume", "delete"].includes(action)) err("usage: workers retention show|quote|accept|resume|delete <worker-id> --env ENV");
      const env = environment(flags.env);
      const retentionOutputMode = workerBillingOutputMode(flags);
      if (["accept", "delete"].includes(action) && flags.yes !== "true") err("--yes is required to accept automatic reserve-exhaustion deletion or delete this environment");
      const result = await client.workerRetention(options(), id, env,
        action === "quote" ? `/quote/${encodeURIComponent(flags.type || "WORKER")}` : action === "accept" ? "/accept" : action === "show" ? "" : "/actions",
        action === "accept" ? { policyVersion: "retention-v3", automaticDeletionAccepted: true, priceVersion: required(flags["price-version"], "--price-version") } : ["show", "quote"].includes(action) ? undefined : { action });
      if (retentionOutputMode === "json") output(result, "json");
      else {
        const state = result.lifecycle || result;
        console.log(`Worker ${id} · ${env}\nState: ${state.state || (result.enabled === false ? "retention disabled" : "quote / policy")}`);
        for (const [label, key] of [["Available balance", "availableBalanceUsd"], ["Freeze quote", "freezeUsd"], ["Available after freeze (estimate)", "availableAfterFreezeUsd"], ["Reserve target", "targetUsd"], ["Reserve remaining", "remainingUsd"], ["Reserve consumed", "consumedUsd"], ["Reserve released", "releasedUsd"]]) {
          if (result[key] != null) console.log(`${label}: $${result[key]}`);
        }
        if (result.priceVersion) console.log(`Price version: ${result.priceVersion}`);
        if (result.retentionHours) console.log(`Legacy retention estimate: ${result.retentionHours} hours. This does not authorize automatic deletion.`);
        if (result.estimateBasisHours) console.log(`Freeze estimate basis: ${result.estimateBasisHours} hours; minimum preservation is seven full days, not a fixed deletion deadline.`);
        if (result.policyVersion === "retention-v3" || state.retentionPolicyVersion === "retention-v3") {
          console.log("Manual recovery does not happen just by recharging. At least seven full days are protected; afterward, remaining spendable retention funds extend preservation until exhausted, then system cleanup applies. User deletion is unavailable during financial retention; add sufficient funds and explicitly recover first. System cleanup remains independent.");
          if (result.environmentDeposit?.fundingMode === 'UNIFIED_WORKER_DEPOSIT_V1') console.log(`Environment deposit remaining: $${result.environmentDeposit.remainingUsd}; frozen funds are not an additional fee.`);
          if (result.reserveBudget) console.log(`Remaining for retention: $${result.reserveBudget.retentionSpendableUsd ?? "unknown"}; cleanup allowance: $${result.reserveBudget.cleanupReserveUsd ?? "unknown"}`);
        }
        if (result.reserveBudget?.minimumRetentionUntil) console.log(`Minimum preservation ends: ${result.reserveBudget.minimumRetentionUntil}; system cleanup also requires exhausted spendable retention funds.`);
        if (state.pauseReason) console.log(`Pause reason: ${state.pauseReason}`);
        if (result.fundingSource) console.log(`Funding: ${result.fundingSource}`);
        if (state.graceDeadlineAt) console.log(`Retention timing reference (not a fixed deletion deadline): ${state.graceDeadlineAt}`);
        console.log(formatWorkerRetentionGuidance({
          action: action as WorkerRetentionGuidanceOptions["action"],
          workerId: id, environment: env, response: result,
        }));
        if (result.accessPreparation?.status === "PENDING") {
          console.log(`Recovery completed; service access is still being prepared (${result.accessPreparation.reason || "publication pending"}). Retry service access shortly; do not repeat recovery.`);
        }
        console.log("Frozen funds remain yours; freezing is not a consumption charge. Use --format json for full evidence.");
      }
      return;
    }
    case "push": {
      assertFlags(flags, ["env", "config", "non-interactive", "retention-price-version", "build-timeout"]);
      if (flags["retention-price-version"] === "true" || flags["retention-price-version"] === "") {
        err("--retention-price-version requires the explicitly accepted quote version");
      }
      if (rest.length) err("usage: xapi-to workers push --env preview");
      if (flags.config === "true" || flags.config === "") {
        err("--config requires a path");
      }
      if (flags["non-interactive"] && flags["non-interactive"] !== "true") {
        err("--non-interactive does not accept a value");
      }
      const selectedEnvironment = environment(flags.env);
      if (selectedEnvironment !== "preview") {
        err(
          "workers push only accepts --env preview; use workers promote for production",
        );
      }
      const nonInteractive = flags["non-interactive"] === "true";
      try {
        const result = await pushWorkerProject({
          environment: "preview",
          configPath: flags.config,
          clientOptions: options(),
          nonInteractive,
          retentionPriceVersion: flags["retention-price-version"],
          onProgress: (message) => console.error(message),
          buildTimeoutMs: flags["build-timeout"] ? workerBuildTimeout(flags["build-timeout"]) : undefined,
          onPlan: nonInteractive
            ? undefined
            : (plan) => printWorkerPlan(plan, flags.format, true),
        });
        printWorkerPushResult(result, flags.format);
      } catch (error) {
        workerOperationError(error, "Preview push failed");
      }
      return;
    }
    case "promote": {
      assertFlags(flags, [
        "to",
        "artifact",
        "config",
        "non-interactive",
        "retention-price-version",
      ]);
      if (rest.length) err("usage: xapi-to workers promote --to production");
      if (flags.to !== "production") {
        err("workers promote requires --to production");
      }
      if (flags.artifact === "true" || flags.artifact === "") {
        err("--artifact requires an Artifact ID");
      }
      if (flags.config === "true" || flags.config === "") {
        err("--config requires a path");
      }
      if (flags["non-interactive"] && flags["non-interactive"] !== "true") {
        err("--non-interactive does not accept a value");
      }
      if (
        flags["retention-price-version"] === "true" ||
        flags["retention-price-version"] === ""
      ) {
        err("--retention-price-version requires the explicitly accepted quote version");
      }
      const nonInteractive = flags["non-interactive"] === "true";
      try {
        output(
          await promoteWorkerProject({
            to: "production",
            artifactId: flags.artifact,
            configPath: flags.config,
            clientOptions: options(),
            nonInteractive,
            retentionPriceVersion: flags["retention-price-version"],
            onProgress: (message) => console.error(message),
            onPlan: nonInteractive ? undefined : (plan) => output(plan),
          }),
        );
      } catch (error) {
        workerOperationError(error, "Production promotion failed");
      }
      return;
    }
    case "rollback": {
      assertFlags(flags, [
        "env",
        "to",
        "deployment",
        "config",
        "non-interactive",
      ]);
      if (rest.length) {
        err(
          "usage: xapi-to workers rollback --env ENV (--to previous | --deployment DEPLOYMENT_ID)",
        );
      }
      const selectedEnvironment = environment(flags.env) as
        | "preview"
        | "production";
      if (flags.to && flags.to !== "previous") {
        err("--to currently supports only previous");
      }
      if (flags.deployment === "true" || flags.deployment === "") {
        err("--deployment requires a Deployment ID");
      }
      if ((flags.to === "previous") === !!flags.deployment) {
        err(
          "choose exactly one of --to previous or --deployment DEPLOYMENT_ID",
        );
      }
      if (flags.config === "true" || flags.config === "") {
        err("--config requires a path");
      }
      if (flags["non-interactive"] && flags["non-interactive"] !== "true") {
        err("--non-interactive does not accept a value");
      }
      const nonInteractive = flags["non-interactive"] === "true";
      try {
        output(
          await rollbackWorkerProject({
            environment: selectedEnvironment,
            to: flags.to === "previous" ? "previous" : undefined,
            deploymentId: flags.deployment,
            configPath: flags.config,
            clientOptions: options(),
            nonInteractive,
            onProgress: (message) => console.error(message),
            onPlan: nonInteractive ? undefined : (plan) => {
              if ((flags.format || getFormat()) === 'json') console.error(JSON.stringify(plan));
              else output(plan, flags.format as OutputFormat | undefined);
            },
          }),
        );
      } catch (error) {
        workerOperationError(error, "Worker rollback failed");
      }
      return;
    }
    case "list":
      assertFlags(flags);
      if (rest.length) err("usage: xapi-to workers list");
      output(await client.listWorkers(options()));
      return;
    case "get":
      assertFlags(flags);
      output(
        await client.getWorker(
          options(),
          oneId(rest, "usage: xapi-to workers get <worker-id>"),
        ),
      );
      return;
    case "inspect": {
      assertFlags(flags, ["env", "config"]);
      if (rest.length > 1) {
        err("usage: xapi-to workers inspect [worker-id] --env ENV");
      }
      if (flags.config === "true" || flags.config === "") {
        err("--config requires a path");
      }
      const selectedEnvironment = environment(flags.env) as
        | "preview"
        | "production";
      let workerId: string | undefined = rest[0];
      if (!workerId) {
        try {
          const project = loadWorkerProject(process.cwd(), flags.config);
          workerId = project.config.workerId;
        } catch (error) {
          err(
            error instanceof Error
              ? error.message
              : "Unable to load Worker project",
          );
        }
        if (!workerId) {
          err(
            "Worker project is not linked yet; pass a Worker ID or run workers push first",
          );
        }
      }
      try {
        const report = await inspectWorker({
          workerId,
          environment: selectedEnvironment,
          clientOptions: options(),
        });
        if (
          useHumanWorkerInspectionOutput({
            flagFormat: flags.format,
            envFormat: process.env.XAPI_OUTPUT,
            stdoutIsTTY: process.stdout.isTTY,
          })
        ) {
          console.log(formatWorkerInspection(report));
        } else {
          output(report, flags.format as OutputFormat | undefined);
        }
      } catch (error) {
        workerOperationError(error, "Worker inspection failed");
      }
      return;
    }
    case "create": {
      assertFlags(flags, [
        "config",
        "name",
        "slug",
        "description",
        "template",
        "preview-budget",
        "production-budget",
        "data-location",
        "placement",
      ]);
      if (rest.length) err("usage: xapi-to workers create [flags]");
      if (flags.config !== undefined) {
        const explicit = ["name", "slug", "description", "template", "preview-budget", "production-budget", "data-location", "placement"].filter(flag => flags[flag] !== undefined);
        if (explicit.length) err("workers create --config uses the project's settings; use either --config or explicit creation flags");
        try {
          output(await createLinkedWorkerProject({ configPath: required(flags.config, "--config"), clientOptions: options() }));
        } catch (error) {
          if (error instanceof WorkerPushError) workerOperationError(error, "Worker creation failed");
          throw error;
        }
        return;
      }
      const template = flags.template || "worker";
      if (!["worker", "agent"].includes(template))
        err("--template must be worker or agent");
      output(
        await client.createWorker(options(), {
          name: required(flags.name, "--name"),
          slug: required(flags.slug, "--slug"),
          description: flags.description,
          template,
          previewDailyBudgetUsd: budget(
            flags["preview-budget"],
            "--preview-budget",
          ),
          productionDailyBudgetUsd: budget(
            flags["production-budget"],
            "--production-budget",
          ),
          defaultResourceLocation: dataLocation(flags["data-location"]),
          placementMode: placementMode(flags.placement),
        }),
      );
      return;
    }
    case "upload": {
      assertFlags(flags, ["file", "main", "idempotency-key"]);
      const id = oneId(
        rest,
        "usage: xapi-to workers upload <worker-id> --file PATH",
      );
      if (flags.main === "true" || flags.main === "") {
        err("--main requires a path relative to the output directory");
      }
      let artifact;
      try {
        artifact = await loadWorkerArtifactInput(
          resolve(required(flags.file, "--file")),
          flags.main,
        );
      } catch (error) {
        if (error instanceof WorkerArtifactError) err(error.message);
        throw error;
      }
      try {
        output(await client.uploadWorkerArtifact(options(), id, {
          ...artifact.upload,
          idempotencyKey: flags["idempotency-key"] || randomUUID(),
        }));
      } catch (error) {
        if (error instanceof WorkerArtifactObjectUploadError) err(error.message, error.recovery);
        throw error;
      }
      return;
    }
    case "upload-status":
      assertFlags(flags,["upload"]);
      output(await client.workerArtifactUploadStatus(options(),
        oneId(rest,"usage: xapi-to workers upload-status <worker-id> --upload UPLOAD_ID"),
        required(flags.upload,"--upload")));
      return;
    case "artifacts":
      assertFlags(flags);
      output(
        await client.listWorkerArtifacts(
          options(),
          oneId(rest, "usage: xapi-to workers artifacts <worker-id>"),
        ),
      );
      return;
    case "build": {
      assertFlags(flags, [
        "project",
        "entrypoint",
        "build-timeout",
        "command",
        "output",
        "idempotency-key",
      ]);
      const id = oneId(
        rest,
        "usage: xapi-to workers build <worker-id> --entrypoint PATH --command COMMAND",
      );
      const project = resolve(flags.project || ".");
      const entrypoint = required(flags.entrypoint, "--entrypoint").replace(
        /^\.\//,
        "",
      );
      const files = await projectFiles(project).catch((error) => {
        err(`cannot read Worker project: ${project}`, error.message);
      });
      output(
        await client.createWorkerBuild(options(), id, {
          files,
          entrypoint,
          buildCommand: required(flags.command, "--command"),
          ...(flags["build-timeout"] ? { buildTimeoutSeconds: Math.ceil(workerBuildTimeout(flags["build-timeout"]) / 1000) } : {}),
          outputPath: (flags.output || "dist/index.mjs").replace(/^\.\//, ""),
          idempotencyKey: flags["idempotency-key"] || randomUUID(),
        }),
      );
      return;
    }
    case "builds":
      assertFlags(flags);
      output(
        await client.listWorkerBuilds(
          options(),
          oneId(rest, "usage: xapi-to workers builds <worker-id>"),
        ),
      );
      return;
    case "deploy": {
      assertFlags(flags, [
        "artifact",
        "env",
        "compatibility-date",
        "compatibility-flags",
        "idempotency-key",
        "retention-price-version",
      ]);
      const id = oneId(
        rest,
        "usage: xapi-to workers deploy <worker-id> --artifact ARTIFACT_ID [--env preview]",
      );
      const environment = flags.env || "preview";
      if (!["preview", "production"].includes(environment))
        err("--env must be preview or production");
      output(
        await client.deployWorker(options(), id, {
          environment,
          artifactId: required(flags.artifact, "--artifact"),
          retentionPriceVersion: flags["retention-price-version"],
          idempotencyKey: flags["idempotency-key"] || randomUUID(),
          compatibilityDate: flags["compatibility-date"],
          compatibilityFlags: flags["compatibility-flags"]
            ?.split(",")
            .map((item) => item.trim())
            .filter(Boolean),
        }),
      );
      return;
    }
    case "budget": {
      assertFlags(flags, ["daily-usd"]);
      if (rest.length !== 2)
        err(
          "usage: xapi-to workers budget <worker-id> <preview|production> --daily-usd USD|none",
        );
      if (!["preview", "production"].includes(rest[1]))
        err("environment must be preview or production");
      const dailyBudgetUsd = budget(required(flags["daily-usd"], "--daily-usd"), "--daily-usd");
      output(
        await client.updateWorkerBudget(
          options(),
          rest[0],
          rest[1],
          dailyBudgetUsd,
        ),
      );
      return;
    }
    case "environment": {
      assertFlags(flags, ["daily-usd", "data-location", "placement"]);
      if (rest.length !== 2)
        err("usage: xapi-to workers environment <worker-id> <preview|production> [--daily-usd USD] [--data-location REGION] [--placement off|smart]");
      if (!["preview", "production"].includes(rest[1])) err("environment must be preview or production");
      const location = dataLocation(flags["data-location"]);
      const placement = placementMode(flags.placement);
      if (!flags["daily-usd"] && !location && !placement)
        err("provide --daily-usd, --data-location, or --placement");
      output(await client.updateWorkerEnvironment(options(), rest[0], rest[1], {
        ...(flags["daily-usd"] ? { dailyBudgetUsd: budget(flags["daily-usd"], "--daily-usd") } : {}),
        ...(location ? { defaultResourceLocation: location } : {}),
        ...(placement ? { placementMode: placement } : {}),
      }));
      return;
    }
    case "audit":
      assertFlags(flags);
      output(
        await client.workerAuditLogs(
          options(),
          oneId(rest, "usage: xapi-to workers audit <worker-id>"),
        ),
      );
      return;
    case "invocations":
      assertFlags(flags, ["env"]);
      output(
        await client.workerInvocationLogs(
          options(),
          oneId(
            rest,
            "usage: xapi-to workers invocations <worker-id> --env ENV",
          ),
          environment(flags.env),
        ),
      );
      return;
    case "logs": {
      assertFlags(flags, [
        "env",
        "tail",
        "since",
        "level",
        "request-id",
        "deployment",
      ]);
      const id = oneId(
        rest,
        "usage: xapi-to workers logs <worker-id> --env ENV [--tail] [filters]",
      );
      const selectedEnvironment = environment(flags.env) as
        | "preview"
        | "production";
      if (flags.tail && flags.tail !== "true") {
        err("--tail does not accept a value");
      }
      for (const flag of ["since", "level", "request-id", "deployment"]) {
        if (flags[flag] === "true" || flags[flag] === "") {
          err(`--${flag} requires a value`);
        }
      }
      const query = {
        workerId: id,
        environment: selectedEnvironment,
        clientOptions: options(),
        since: flags.since,
        level: flags.level,
        requestId: flags["request-id"],
        deploymentId: flags.deployment,
      };
      if (flags.tail === "true") {
        const controller = new AbortController();
        const stop = () => controller.abort();
        process.once("SIGINT", stop);
        try {
          await tailWorkerLogs({
            ...query,
            signal: controller.signal,
            onBatch: (batch) => output(batch),
            onTransientError: () =>
              console.error(
                JSON.stringify({
                  warning: "Worker log poll failed; retrying",
                }),
              ),
          });
        } finally {
          process.removeListener("SIGINT", stop);
        }
      } else {
        output(await readWorkerLogs(query));
      }
      return;
    }
    case "usage":
      assertFlags(flags, ["env"]);
      output(
        await client.workerUsage(
          options(),
          oneId(rest, "usage: xapi-to workers usage <worker-id> [--env ENV]"),
          flags.env ? environment(flags.env) : undefined,
        ),
      );
      return;
    case "billing-status":
      assertFlags(flags);
      if (rest.length) err("usage: xapi-to workers billing-status");
      output(await client.workerBillingStatus(options()));
      return;
    case "metering": {
      assertFlags(flags, ["env", "json"]);
      let mode;
      try { mode = workerBillingOutputMode(flags); }
      catch (error) { err(error instanceof Error ? error.message : String(error)); }
      const response = await client.workerMeteredUsage(options(), oneId(rest, "usage: xapi-to workers metering <worker-id> --env ENV [--json]"), environment(flags.env));
      if (mode === "json") output(response);
      else console.log(formatWorkerMetering(response));
      return;
    }
    case "billing": {
      const [kindValue, ...billingArgs] = rest;
      const kinds = [
        "prices",
        "overview",
        "usage",
        "ledger",
        "forecast",
        "risk",
        "lifecycle",
      ] as const;
      if (!kinds.includes(kindValue as (typeof kinds)[number])) {
        err(
          "usage: xapi-to workers billing prices|overview|usage|ledger|forecast|risk|lifecycle <worker-id> --env ENV",
        );
      }
      const kind = kindValue as (typeof kinds)[number];
      const allowed = ["env", "json"];
      if (kind === "overview") allowed.push("snapshot-time");
      if (kind === "usage") {
        allowed.push("snapshot-time", "from", "to", "metric", "resource-id");
      }
      if (kind === "ledger") {
        allowed.push(
          "snapshot-time",
          "all",
          "cursor",
          "limit",
          "metric",
          "resource-id",
        );
      }
      assertFlags(flags, allowed);
      let mode;
      try {
        mode = workerBillingOutputMode(flags);
      } catch (error) {
        err(error instanceof Error ? error.message : String(error));
      }
      if (flags.limit) {
        const limit = Number(flags.limit);
        if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
          err("--limit must be an integer from 1 to 100");
        }
      }
      for (const flag of [
        "snapshot-time",
        "from",
        "to",
        "metric",
        "resource-id",
        "cursor",
      ]) {
        if (flags[flag] === "true") err(`--${flag} requires a value`);
      }
      if (Object.hasOwn(flags, "all") && flags.all !== "true") {
        err("--all does not accept a value");
      }
      if (flags.all && flags.cursor) err("--all cannot be combined with --cursor");
      const workerId = oneId(
        billingArgs,
        `usage: xapi-to workers billing ${kind} <worker-id> --env ENV`,
      );
      const env = environment(flags.env);
      const query: client.WorkerBillingQuery = {
        snapshotTime: flags["snapshot-time"],
        from: flags.from,
        to: flags.to,
        metric: flags.metric,
        resourceId: flags["resource-id"],
        cursor: flags.cursor,
        limit: flags.limit,
      };
      const fetchPage = (pageQuery: client.WorkerBillingQuery) =>
        client.workerBillingQuery(options(), workerId, env, kind, pageQuery);
      const response = flags.all
        ? await collectWorkerBillingLedger(fetchPage, query)
        : await fetchPage(query);
      printWorkerBillingResponse(kind, response, mode);
      return;
    }
    case "domains": {
      const [action, ...domainArgs] = rest;
      if (action === "challenge") {
        assertFlags(flags, ["env", "hostname"]);
        output(await client.createWorkerDomainChallenge(
          options(),
          oneId(domainArgs, "usage: xapi-to workers domains challenge <worker-id> --env ENV --hostname HOSTNAME"),
          environment(flags.env),
          required(flags.hostname, "--hostname"),
        ));
        return;
      }
      if (action === "list") {
        assertFlags(flags);
        output(
          await client.listWorkerDomains(
            options(),
            oneId(
              domainArgs,
              "usage: xapi-to workers domains list <worker-id>",
            ),
          ),
        );
        return;
      }
      if (action === "attach") {
        assertFlags(flags, ["env", "xdomain-domain-id", "subdomain", "timeout", "challenge-file"]);
        const workerId = oneId(
          domainArgs,
          "usage: xapi-to workers domains attach <worker-id> --env ENV (--xdomain-domain-id ID [--subdomain @] | --challenge-file PATH)",
        );
        if (flags["challenge-file"]) {
          if (flags["xdomain-domain-id"] || flags.subdomain || flags.timeout) {
            err("--challenge-file cannot be combined with --xdomain-domain-id, --subdomain or --timeout; manual attachment sends one request");
          }
          const challenge = await readWorkerDomainChallenge(flags["challenge-file"], environment(flags.env));
          output(await client.attachWorkerDomain(options(), workerId, challenge.challengeToken));
          return;
        }
        const cfg = getConfig();
        requireApiKey(cfg);
        output(
          await bindXdomainWorker({
            workerOptions: options(),
            actionOptions: {
              actionHost: cfg.actionHost || XAPI_ACTION_HOST,
              apiKey: cfg.apiKey!,
            },
            workerId,
            environment: environment(flags.env) as "preview" | "production",
            domainId: required(flags["xdomain-domain-id"], "--xdomain-domain-id"),
            subdomain: flags.subdomain || "@",
            waitMs: durationMs(flags.timeout, 120_000),
          }),
        );
        return;
      }
      if (action === "detach") {
        assertFlags(flags, ["yes"]);
        if (domainArgs.length !== 2) {
          err("usage: xapi-to workers domains detach <worker-id> <domain-id> --yes");
        }
        if (flags.yes !== "true") {
          err("refusing to detach a custom domain without --yes");
        }
        output(
          await client.deleteWorkerDomain(
            options(),
            domainArgs[0],
            domainArgs[1],
          ),
        );
        return;
      }
      if (action === "retry") {
        assertFlags(flags);
        if (domainArgs.length !== 2) {
          err("usage: xapi-to workers domains retry <worker-id> <domain-id>");
        }
        output(
          await client.retryWorkerDomain(
            options(),
            domainArgs[0],
            domainArgs[1],
          ),
        );
        return;
      }
      err("usage: xapi-to workers domains <list|challenge|attach|detach|retry> ...");
    }
    case "schedules": {
      const [action, ...scheduleArgs] = rest;
      if (action === "list") {
        assertFlags(flags);
        output(
          await client.listWorkerSchedules(
            options(),
            oneId(
              scheduleArgs,
              "usage: xapi-to workers schedules list <worker-id>",
            ),
          ),
        );
        return;
      }
      if (action === "create") {
        assertFlags(flags, [
          "name",
          "cron",
          "env",
          "path",
          "timezone",
          "method",
          "body",
          "timeout-ms",
          "max-retries",
        ]);
        const id = oneId(
          scheduleArgs,
          "usage: xapi-to workers schedules create <worker-id> [flags]",
        );
        let body: Record<string, unknown> | undefined;
        if (flags.body) {
          try {
            body = JSON.parse(flags.body);
          } catch {
            err("--body must be valid JSON");
          }
        }
        let timeoutMs = 30000;
        if (flags["timeout-ms"] !== undefined) {
          const raw = flags["timeout-ms"].trim();
          timeoutMs = Number(raw);
          if (
            !raw ||
            !Number.isInteger(timeoutMs) ||
            timeoutMs < 1000 ||
            timeoutMs > 120000
          ) {
            err("--timeout-ms must be an integer between 1000 and 120000");
          }
        }
        let maxRetries: number | undefined;
        if (flags["max-retries"] !== undefined) {
          const raw = flags["max-retries"].trim();
          maxRetries = Number(raw);
          if (
            !raw ||
            !Number.isInteger(maxRetries) ||
            maxRetries < 0 ||
            maxRetries > 5
          ) {
            err("--max-retries must be an integer between 0 and 5");
          }
        }
        output(
          await client.createWorkerSchedule(options(), id, {
            name: required(flags.name, "--name"),
            cron: required(flags.cron, "--cron"),
            environment: environment(flags.env) as "preview" | "production",
            path: required(flags.path, "--path"),
            timezone: flags.timezone || "UTC",
            method: (flags.method || "POST").toUpperCase(),
            body,
            timeoutMs,
            ...(maxRetries !== undefined ? { maxRetries } : {}),
          }),
        );
        return;
      }
      if (action === "runs") {
        assertFlags(flags);
        if (scheduleArgs.length !== 2)
          err(
            "usage: xapi-to workers schedules runs <worker-id> <schedule-id>",
          );
        output(
          await client.workerScheduleRuns(
            options(),
            scheduleArgs[0],
            scheduleArgs[1],
          ),
        );
        return;
      }
      if (action === "run") {
        assertFlags(flags);
        if (scheduleArgs.length !== 2)
          err("usage: xapi-to workers schedules run <worker-id> <schedule-id>");
        output(
          await client.runWorkerScheduleNow(
            options(),
            scheduleArgs[0],
            scheduleArgs[1],
          ),
        );
        return;
      }
      if (action === "pause" || action === "resume") {
        assertFlags(flags);
        if (scheduleArgs.length !== 2)
          err(
            `usage: xapi-to workers schedules ${action} <worker-id> <schedule-id>`,
          );
        const updated = await client.updateWorkerSchedule(
          options(),
          scheduleArgs[0],
          scheduleArgs[1],
          { enabled: action === "resume" },
        );
        if (action === "pause") {
          const warning = wranglerCronPauseWarning(updated);
          if (warning) console.error(warning);
        }
        output(updated);
        return;
      }
      if (action === "delete") {
        assertFlags(flags, ["yes"]);
        if (scheduleArgs.length !== 2)
          err(
            "usage: xapi-to workers schedules delete <worker-id> <schedule-id> --yes",
          );
        if (flags.yes !== "true")
          err("refusing to delete a schedule without --yes");
        output(
          await client.deleteWorkerSchedule(
            options(),
            scheduleArgs[0],
            scheduleArgs[1],
          ),
        );
        return;
      }
      err(
        "usage: xapi-to workers schedules list|create|runs|pause|resume|delete ...",
      );
    }
    case "bindings":
      assertFlags(flags);
      if (rest.length) err("usage: xapi-to workers bindings");
      output(await client.workerBindingCatalog(options()));
      return;
    case "resources": {
      const [action, ...resourceArgs] = rest;
      if (action === "queue-messages") {
        const [operation,workerId,resourceId,...extra]=resourceArgs;
        assertFlags(flags,["env","body"]);
        if(!workerId||!resourceId||extra.length||!["pull","ack"].includes(operation))
          err("usage: xapi workers resources queue-messages <pull|ack> <worker-id> <resource-id> --env ENV --body JSON");
        let body:Record<string,unknown>;
        try {body=JSON.parse(required(flags.body,"--body"));} catch {err("--body must be a JSON object of native Queue message options");}
        if(!body!||typeof body!=="object"||Array.isArray(body))err("--body must be a JSON object");
        output(await client.workerQueueMessages(options(),workerId,environment(flags.env),resourceId,operation as 'pull'|'ack',body!));
        return;
      }
      if (action === "queue-consumer") {
        const [operation, workerId, resourceId, ...extra] = resourceArgs;
        assertFlags(flags, operation === "configure" ? ["env", "body"] : ["env"]);
        if (!workerId || !resourceId || extra.length || !["configure", "disable"].includes(operation)) {
          err("usage: xapi workers resources queue-consumer <configure|disable> <worker-id> <resource-id> --env ENV [--body JSON]");
        }
        const env = environment(flags.env);
        if (operation === "disable") {
          output(await client.disableWorkerQueueConsumer(options(), workerId, env, resourceId));
        } else {
          let body: Record<string, unknown>;
          try {
            body = JSON.parse(required(flags.body, "--body"));
          } catch {
            err("--body must be a JSON object of native Queue consumer settings");
          }
          if (!body! || typeof body! !== "object" || Array.isArray(body!)) err("--body must be a JSON object");
          output(await client.configureWorkerQueueConsumer(options(), workerId, env, resourceId, body!));
        }
        return;
      }
      if (action === "destroy") {
        assertFlags(flags, ["env", "config", "binding", "yes"]);
        if (resourceArgs.length) {
          err("usage: xapi-to workers resources destroy --env preview|production --binding NAME --yes");
        }
        if (flags.yes !== "true") {
          err("refusing to destroy a managed resource without --yes");
        }
        output(
          await destroyProjectResource({
            configPath: flags.config,
            environment: environment(flags.env) as "preview" | "production",
            bindingName: required(flags.binding, "--binding"),
            clientOptions: options(),
          }),
        );
        return;
      }
      if (action === "pull") {
        assertFlags(flags, ["env", "config"]);
        if (resourceArgs.length) {
          err("usage: xapi-to workers resources pull --env preview|production|both");
        }
        const selected = required(flags.env, "--env");
        if (!["preview", "production", "both"].includes(selected)) {
          err("--env must be preview, production, or both");
        }
        const environments = (selected === "both"
          ? ["preview", "production"]
          : [selected]) as Array<"preview" | "production">;
        output(
          await pullProjectResources({
            configPath: flags.config,
            environments,
            clientOptions: options(),
          }),
        );
        return;
      }
      if (action === "add" || action === "update" || action === "remove") {
        assertFlags(flags, [
          "env",
          "config",
          "type",
          "binding",
          "class-name",
          "workflow-name",
          "location",
          "read-replication",
        ]);
        if (resourceArgs.length) {
          err(`usage: xapi-to workers resources ${action} --env preview|production|both --binding NAME`);
        }
        const selected = required(flags.env, "--env");
        if (!["preview", "production", "both"].includes(selected)) {
          err("--env must be preview, production, or both");
        }
        const environments = (selected === "both"
          ? ["preview", "production"]
          : [selected]) as Array<"preview" | "production">;
        const bindingName = required(flags.binding, "--binding");
        if (action === "remove") {
          if (flags.type || flags["class-name"] || flags["workflow-name"] || flags.location || flags["read-replication"]) {
            err("resources remove accepts only --env, --binding, and --config");
          }
          output(
            removeProjectResource({
              configPath: flags.config,
              environments,
              bindingName,
            }),
          );
          return;
        }
        const type = required(flags.type, "--type");
        const typeMap: Record<string, "kv_namespace" | "d1_database" | "r2_bucket" | "durable_object" | "queue" | "workflow"> = {
          kv: "kv_namespace",
          d1: "d1_database",
          r2: "r2_bucket",
          do: "durable_object",
          queue: "queue",
          workflow: "workflow",
        };
        if (!typeMap[type]) err("--type must be kv, d1, r2, do, queue, or workflow");
        const edit = action === "add" ? addProjectResource : updateProjectResource;
        output(
          edit({
            configPath: flags.config,
            environments,
            resource: {
              type: typeMap[type],
              bindingName,
              ...(flags["class-name"]
                ? { className: flags["class-name"] }
                : {}),
              ...(flags["workflow-name"] ? { workflowName: flags["workflow-name"] } : {}),
              ...(flags.location
                ? {
                    location: flags.location as
                      | "wnam"
                      | "enam"
                      | "weur"
                      | "eeur"
                      | "apac"
                      | "oc",
                  }
                : {}),
              ...(flags["read-replication"]
                ? {
                    readReplication: flags["read-replication"] as
                      | "auto"
                      | "disabled",
                  }
                : {}),
            },
          }),
        );
        return;
      }
      if (action === "list") {
        assertFlags(flags, ["env"]);
        output(
          await client.listWorkerResources(
            options(),
            oneId(
              resourceArgs,
              "usage: xapi-to workers resources list <worker-id> --env ENV",
            ),
            environment(flags.env),
          ),
        );
        return;
      }
      if (action === "create") {
        assertFlags(flags, ["env", "type", "binding", "class-name", "workflow-name", "location", "read-replication", "retention-price-version"]);
        const id = oneId(
          resourceArgs,
          "usage: xapi-to workers resources create <worker-id> --env ENV --type kv|d1|r2|do|queue|workflow --binding NAME",
        );
        const type = required(flags.type, "--type");
        const typeMap: Record<string, string> = {
          kv: "kv_namespace",
          d1: "d1_database",
          r2: "r2_bucket",
          do: "durable_object",
          queue: "queue",
          workflow: "workflow",
        };
        if (!typeMap[type])
          err("--type must be kv, d1, r2, do, queue, or workflow");
        const className =
          type === "do"
            ? required(flags["class-name"], "--class-name")
            : type === "workflow" ? flags["class-name"] : undefined;
        if (flags["class-name"] && !["do", "workflow"].includes(type)) err("--class-name is only valid with --type do or workflow");
        if (flags["workflow-name"] && (type !== "workflow" || !className)) err("--workflow-name requires --type workflow and --class-name");
        const location = flags.location;
        if (
          location &&
          !["wnam", "enam", "weur", "eeur", "apac", "oc"].includes(location)
        ) {
          err("--location must be wnam, enam, weur, eeur, apac, or oc");
        }
        if (location && type !== "d1" && type !== "r2") {
          err("--location is only valid with --type d1 or r2");
        }
        const readReplication = flags["read-replication"];
        if (
          readReplication &&
          readReplication !== "auto" &&
          readReplication !== "disabled"
        ) {
          err("--read-replication must be auto or disabled");
        }
        if (readReplication && type !== "d1") {
          err("--read-replication is only valid with --type d1");
        }
        output(
          await client.createWorkerResource(
            options(),
            id,
            environment(flags.env),
            {
              type: typeMap[type],
              retentionPriceVersion: flags["retention-price-version"],
              bindingName: required(flags.binding, "--binding"),
              ...(className ? { className } : {}),
              ...(flags["workflow-name"] ? { workflowName: flags["workflow-name"] } : {}),
              ...(location ? { location } : {}),
              ...(readReplication ? { readReplication } : {}),
            },
          ),
        );
        return;
      }
      if (action === "delete") {
        assertFlags(flags, ["env", "yes"]);
        if (resourceArgs.length !== 2) {
          err(
            "usage: xapi-to workers resources delete <worker-id> <resource-id> --env ENV --yes",
          );
        }
        if (flags.yes !== "true") {
          err("refusing to delete a managed resource without --yes");
        }
        output(
          await client.deleteWorkerResource(
            options(),
            resourceArgs[0],
            environment(flags.env),
            resourceArgs[1],
          ),
        );
        return;
      }
      err("usage: xapi-to workers resources <add|update|pull|remove|destroy|list|create|queue-consumer|queue-messages|delete> ...");
    }
    case "secrets": {
      const [action, ...secretArgs] = rest;
      if (action === "list") {
        assertFlags(flags, ["env"]);
        output(
          await client.listWorkerSecrets(
            options(),
            oneId(
              secretArgs,
              "usage: xapi-to workers secrets list <worker-id> --env ENV",
            ),
            environment(flags.env),
          ),
        );
        return;
      }
      if (action === "status") {
        assertFlags(flags,["env"]);
        output(await client.workerSecretProviderStatus(options(),oneId(secretArgs,"usage: xapi-to workers secrets status <worker-id> --env ENV"),environment(flags.env)));
        return;
      }
      if (action === "set") {
        assertFlags(flags, ["env", "from-env", "stdin", "env-file"]);
        if (secretArgs.length !== 2) {
          err(
            "usage: xapi-to workers secrets set <worker-id> <NAME> --env ENV (--from-env VARIABLE | --stdin | --env-file .env)",
          );
        }
        const value=await secretValue(flags,secretArgs[1]);
        output(
          await client.putWorkerSecret(
            options(),
            secretArgs[0],
            environment(flags.env),
            secretArgs[1],
            value,
          ),
        );
        return;
      }
      if(action==="apply") {
        assertFlags(flags,["env","env-file","delete","yes","non-interactive","dry-run"]);
        const id=oneId(secretArgs,"usage: xapi-to workers secrets apply <worker-id> --env ENV [--env-file .env] [--delete NAME,NAME] [--dry-run] [--yes] [--non-interactive]");
        for (const flag of ["yes", "non-interactive", "dry-run"]) {
          if (flags[flag] && flags[flag] !== "true") err(`--${flag} does not accept a value`);
        }
        if(flags['env-file']==='true'||flags['env-file']==='')err('--env-file requires a path');
        if(flags.delete==='true'||flags.delete==='')err('--delete requires a comma-separated list of secret names');
        const values=flags['env-file']?parseWorkerSecretEnv(await readFile(resolve(flags['env-file']),'utf8')):Object.create(null);
        const deletes=(flags.delete?flags.delete.split(',').map(name=>name.trim()).filter(Boolean):[]);
        if(!Object.keys(values).length&&!deletes.length)err('secret apply input is empty; provide --env-file and/or --delete');
        const duplicates=deletes.filter(name=>Object.hasOwn(values,name));
        if(duplicates.length)err(`cannot set and delete the same secret: ${duplicates.join(', ')}`);
        const selectedEnv = environment(flags.env) as "preview" | "production";
        const activeFormat = (flags.format || getFormat()) as OutputFormat;
        const result = await applyWorkerSecretsWithPlan({
          workerId: id,
          environment: selectedEnv,
          values,
          deletes,
          clientOptions: options(),
          client,
          dryRun: flags["dry-run"] === "true",
          yes: flags.yes === "true",
          nonInteractive: flags["non-interactive"] === "true",
          onPlan: (plan) => {
            if (activeFormat === "json") console.error(JSON.stringify(plan));
            else console.error(formatWorkerSecretsPlan(plan));
          },
        });
        output(result, flags.format as OutputFormat | undefined);
        return;
      }
      if (action === "delete") {
        assertFlags(flags, ["env", "yes"]);
        if (secretArgs.length !== 2) {
          err(
            "usage: xapi-to workers secrets delete <worker-id> <NAME> --env ENV --yes",
          );
        }
        if (flags.yes !== "true") {
          err("refusing to delete a secret without --yes");
        }
        output(
          await client.deleteWorkerSecret(
            options(),
            secretArgs[0],
            environment(flags.env),
            secretArgs[1],
          ),
        );
        return;
      }
      err("usage: xapi-to workers secrets <list|status|set|apply|delete> ...");
    }
    case "provider-status":
      assertFlags(flags);
      if (rest.length) err("usage: xapi-to workers provider-status");
      output(await client.workerProviderStatus(options()));
      return;
    case "capabilities":
      assertFlags(flags);
      if (rest.length) err("usage: xapi-to workers capabilities");
      output(await client.workerProviderCapabilities(options()));
      return;
    case "artifact-provider-status":
      assertFlags(flags);
      if (rest.length) err("usage: xapi-to workers artifact-provider-status");
      output(await client.workerArtifactProviderStatus(options()));
      return;
    case "build-provider-status":
      assertFlags(flags);
      if (rest.length) err("usage: xapi-to workers build-provider-status");
      output(await client.workerBuildProviderStatus(options()));
      return;
    case "delete":
      assertFlags(flags, ["yes"]);
      if (flags.yes !== "true")
        err("refusing to delete without --yes", {
          retention: "soft-deleted for 30 days",
        });
      output(
        await client.deleteWorker(
          options(),
          oneId(rest, "usage: xapi-to workers delete <worker-id> --yes"),
        ),
      );
      return;
    default:
      err(`unknown workers command: ${command}`, {
        hint: "run xapi-to workers --help",
      });
  }
}
