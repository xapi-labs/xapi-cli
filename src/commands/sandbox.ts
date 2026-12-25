/** Sandbox lifecycle and one-shot execution commands. */

import { randomUUID } from 'node:crypto';
import { readFile, open, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { HttpError } from '../client.ts';
import { getConfig, requireApiKey, selectedProfileName, XAPI_SANDBOX_HOST } from '../config.ts';
import { err, getFormat, output } from '../format.ts';
import * as sandbox from '../sandbox-client.ts';
import type { SandboxClientOptions, SandboxDetail, SandboxRequirements } from '../sandbox-client.ts';

export const SANDBOX_HELP = `xapi-to sandbox - Managed, auditable cloud sandboxes

USAGE
  xapi-to sandbox <command> [args] [flags]

QUICK START
  sandbox run --command <shell>     Quote, create, wait, execute, and terminate
  sandbox run -- <command...>       Positional shorthand after a bare --

LIFECYCLE
  offerings [offering-id]           List offerings, or show one with its extensions
  quote                             Quote requirements without creating
  list                              List sandbox instances
  history                           Search paginated instance history
  get <id>                          Get instance state, usage, and cost
  create                            Create from a quote, offering, or requirements
  wait <id>                         Wait for a state (default: RUNNING)
  exec <id> --command <shell>       Execute a shell command (--background to detach)
  ps <id>                           List background commands
  logs <id> <command-id> [--wait]   Status, exit code, and recent output
  kill <id> <command-id>            Stop a background command and its children
  suspend|resume|terminate <id>     Change state and wait for completion
  snapshot <id>                     Create a snapshot (when offering supports it)

FILES, PORTS, AUDIT
  file write <id> <remote> --file <local>
  file write <id> <remote> --content <text>
  file read <id> <remote> [--output <local> [--force]]
  file list <id> [--path <remote>] [--depth N]
  port <id> <port>                  Get a public URL for a listening port
  extension <id> [extension-id]     List native extensions, or invoke one
  audit <id> [--kind operations|events|usageSegments|billingPeriods]

SELECTION FLAGS
  --provider auto|daytona|cf-edge|e2b|runpod|modal|vc-sandbox
                                      Pin a provider gateway (default: auto)
  --capabilities exec,files,ports   Required capabilities, including
                                      ports.public              browser URL without auth headers
                                      tool:node, tool:python3   preinstalled programs
                                      network.unrestricted      any outbound protocol
                                      gpu, snapshot, suspension
                                      suspension.PRESERVES_PROCESSES
  --cpu N  --memory N  --volume N  Minimum resources
  --gpu-count N  --gpu-model NAME   GPU requirements
  --regions a,b                     Allowed regions
  --min-runtime 24h                 Minimum documented continuous runtime
  --requirements <json>             Complete requirements object
  --max-hourly-usd N                Price ceiling (sandbox run default: 0.20 for CPU; omitted for GPU)

  Without --provider, --offering-id or --quote-id, xAPI picks the cheapest
  match and moves to the next one if that provider cannot start a machine.

COMMON FLAGS
  --host <sandbox.xapi.to>          Override gateway; must be *.xapi.to/localhost
  --wait-timeout 5m                 State wait timeout (default: 5m)
  --interval 2s                     State polling interval (default: 2s)
  --format json|pretty|table        Output format

HISTORY FLAGS
  --state ALL|ACTIVE|HISTORY|RUNNING|SUSPENDED|TERMINATED|FAILED
  --search <text>  --from <ISO time>  --to <ISO time>
  --page N  --page-size N           Pagination (page size: 1-100)

SAFETY
  sandbox run terminates in finally, including command failure, and asks the
  server to terminate it after --max-lifetime even if the CLI dies. Use --keep
  only when you intentionally want billing to continue after the CLI exits.

EXAMPLES
  xapi-to sandbox offerings --format table
  xapi-to sandbox quote --capabilities exec,files --max-hourly-usd 0.20
  xapi-to sandbox run --command 'python3 -c "print(6*7)"'
  xapi-to sandbox run --provider cf-edge --capabilities exec,files,ports --command 'pwd'
  xapi-to sandbox exec <id> -- npm test
  xapi-to sandbox exec <id> --background --command 'python3 -m http.server 8080'
  xapi-to sandbox extension <id> runpod.connection_info --input '{}'
  xapi-to sandbox terminate <id>
`;

type SandboxCommand =
  | 'offerings' | 'quote' | 'list' | 'history' | 'get' | 'create' | 'wait'
  | 'exec' | 'ps' | 'logs' | 'kill' | 'file' | 'port' | 'extension' | 'audit' | 'suspend' | 'resume'
  | 'snapshot' | 'terminate' | 'run';

const SANDBOX_COMMAND_HELP: Record<SandboxCommand, string> = {
  offerings: `USAGE
  xapi-to sandbox offerings [offering-id] [--provider NAME] [--format json|pretty|table]

Lists current resources, capabilities, lifecycle support, and hourly prices.
This command does not create or bill an instance.`,
  quote: `USAGE
  xapi-to sandbox quote [selection flags] [--max-hourly-usd N]

SELECTION
  --capabilities exec,files,ports   Required capabilities
  --cpu N  --memory N  --volume N  Minimum resources
  --gpu-count N  --gpu-model NAME   GPU requirements
  --regions a,b                     Allowed regions
  --min-runtime 24h                 Minimum documented continuous runtime
  --requirements <json>             Complete requirements object
  --max-hourly-usd N                Hard hourly price ceiling

Returns a short-lived quote without creating or billing an instance.`,
  list: `USAGE
  xapi-to sandbox list [--provider NAME] [--format json|pretty|table]

Lists current Sandbox instances visible to the configured xAPI key.`,
  history: `USAGE
  xapi-to sandbox history [--state STATE] [--search TEXT] [--from ISO] [--to ISO]
    [--page N] [--page-size 1-100] [--format json|pretty|table]

Searches current and historical Sandbox instances with server-side pagination.`,
  get: `USAGE
  xapi-to sandbox get <id> [--format json|pretty|table]

Returns current state, operations, usage, billing, and service-calculated cost.`,
  create: `USAGE
  xapi-to sandbox create [selection flags] [--max-hourly-usd N] [--wait]

SELECTION MODES
  --quote-id ID                      Create from an existing quote
  --offering-id ID                   Create an exact offering (cannot use a price ceiling)
  --requirements <json>              Create from requirements
  --capabilities/--cpu/--memory/...  Requirements shortcuts

CONTROL
  --idempotency-key KEY              Stable retry key; generated and returned if omitted
  --metadata <json>                  Instance metadata
  --resume-on-access                 Request automatic resume on supported providers
  --max-lifetime 2h                  Server terminates the instance after this long
  --max-total-usd N                  Server terminates before the total cost passes N
  --wait                             Wait until RUNNING
  --wait-timeout 5m  --interval 2s   Polling controls

On a wait failure, the error includes the instance ID and recovery instructions.`,
  wait: `USAGE
  xapi-to sandbox wait <id> [--state RUNNING[,STATE]]
    [--wait-timeout 5m] [--interval 2s]

State names are case-insensitive and validated before polling.`,
  exec: `USAGE
  xapi-to sandbox exec <id> --command <shell> [--cwd PATH] [--timeout SECONDS]
    [--env '{"NAME":"value"}'] [--background]
  xapi-to sandbox exec <id> -- <command...>

Executes a command and maps a remote non-zero exit code to the local process.
--background works on every provider. It returns background.commandId at once
and keeps the command running, for Web servers and long jobs. Follow it with
sandbox ps, logs and kill. --timeout then limits how long it may run.`,
  ps: `USAGE
  xapi-to sandbox ps <id>

Lists background commands, newest first: commandId, status, exit code, start
time and command. Status is RUNNING, EXITED, KILLED, or LOST when the machine
restarted and the process is gone.`,
  logs: `USAGE
  xapi-to sandbox logs <id> <command-id> [--wait] [--wait-timeout 5m] [--interval 2s]

Shows the status, exit code and last 64 KiB of stdout and stderr.
--wait polls until the command ends and exits with its exit code, or with 124
if it is still running after --wait-timeout.`,
  kill: `USAGE
  xapi-to sandbox kill <id> <command-id>

Stops a background command and its child processes, then returns its final
status and output. Commands that already ended are left unchanged.`,
  file: `USAGE
  xapi-to sandbox file write <id> <remote> (--file <local>|--content <text>)
  xapi-to sandbox file read <id> <remote> [--output <local> [--force]]
  xapi-to sandbox file list <id> [--path <remote>] [--depth N]

Binary local files are transferred as base64. --output refuses to overwrite an
existing file unless --force is passed.`,
  port: `USAGE
  xapi-to sandbox port <id> <1-65535>

Returns the provider's temporary public URL for a listening instance port.`,
  extension: `USAGE
  xapi-to sandbox extension <id>
  xapi-to sandbox extension <id> <extension-id> [--input <json>]
    [--idempotency-key KEY]

Without an extension ID, lists each extension of this Sandbox with its
description, input schema and price.`,
  audit: `USAGE
  xapi-to sandbox audit <id> [--kind operations|events|usageSegments|billingPeriods]
    [--page N] [--page-size 1-100] [--format json|pretty|table]`,
  suspend: `USAGE
  xapi-to sandbox suspend <id> [--no-wait] [--idempotency-key KEY]
    [--wait-timeout 5m] [--interval 2s]

Check offering lifecycle support before suspending; storage may continue billing.`,
  resume: `USAGE
  xapi-to sandbox resume <id> [--no-wait] [--idempotency-key KEY]
    [--wait-timeout 5m] [--interval 2s]`,
  snapshot: `USAGE
  xapi-to sandbox snapshot <id> [--idempotency-key KEY] [--format json|pretty|table]

Creates a snapshot when the offering declares capabilities.snapshot.
Providers with automatic cleanup remove owned snapshots on terminate.`,
  terminate: `USAGE
  xapi-to sandbox terminate <id> [--no-wait] [--idempotency-key KEY]
    [--wait-timeout 5m] [--interval 2s]

Waits for TERMINATED or FAILED by default.`,
  run: `USAGE
  xapi-to sandbox run --command <shell> [selection flags] [run flags]
  xapi-to sandbox run [selection flags] -- <command...>

RUN FLAGS
  --max-hourly-usd N                Hard ceiling (default: 0.20 for CPU; omitted when requesting GPU)
  --timeout SECONDS                 Remote command timeout (default: 60)
  --cwd PATH                        Remote working directory
  --env '{"NAME":"value"}'          Environment variables for the remote command
  --metadata <json>                 Instance metadata for audit correlation
  --idempotency-key KEY             Stable create retry key
  --wait-timeout 5m  --interval 2s  Lifecycle polling controls
  --max-lifetime 10m                Server-side lifetime (default: twice the wait
                                    and command timeouts plus 10m; none with --keep)
  --max-total-usd N                 Server terminates before the total cost passes N
  --verbose                         Include the full offering in the output
  --keep                            Keep the instance running and billing

Runs quote -> create -> wait -> exec -> terminate. Positional tokens after --
are POSIX shell-quoted automatically. Cleanup also runs after command failure,
SIGINT, or SIGTERM; the server-side lifetime covers a CLI that is killed or
loses the network.`,
};

const COMMON_FLAGS = ['help', 'host', 'provider', 'format'] as const;
const SELECTION_FLAGS = [
  'capabilities', 'cpu', 'memory', 'volume', 'gpu-count', 'gpu-model',
  'regions', 'min-runtime', 'requirements', 'max-hourly-usd',
] as const;
const POLL_FLAGS = ['wait-timeout', 'interval'] as const;

function help(flags: Record<string, string>, command: SandboxCommand): void {
  if (flags.help) {
    console.log(`xapi-to sandbox ${command}\n\n${SANDBOX_COMMAND_HELP[command]}\n\nCOMMON\n  --host HOST  --provider NAME  --format json|pretty|table  --help`);
    process.exit(0);
  }
}

function validateFlags(
  flags: Record<string, string>,
  command: SandboxCommand,
  allowed: readonly string[] = [],
): void {
  const valid = new Set<string>([...COMMON_FLAGS, ...allowed]);
  const unknown = Object.keys(flags).filter((flag) => !valid.has(flag));
  if (unknown.length) {
    err(`unknown flag${unknown.length > 1 ? 's' : ''} for sandbox ${command}: ${unknown.map((flag) => `--${flag}`).join(', ')}`, {
      hint: `run xapi-to sandbox ${command} --help`,
      validFlags: [...valid].sort().map((flag) => `--${flag}`),
    });
  }
  if (flags.format && !['json', 'pretty', 'table'].includes(flags.format)) {
    err('--format must be one of: json, pretty, table');
  }
}

type SandboxTableView = 'offerings' | 'quote' | 'instances' | 'detail' | 'run' | 'snapshot';

function collection(data: any): any[] {
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.items)) return data.items;
  if (Array.isArray(data?.data)) return data.data;
  return data ? [data] : [];
}

function capability(value: any, name: string): string {
  const enabled = value?.capabilities?.[name];
  return enabled === true ? 'yes' : enabled === false ? 'no' : '';
}

function providerName(item: any): string | undefined {
  const raw = item?.provider?.name
    || item?.offering?.provider?.name
    || item?.providerName
    || (typeof item?.provider === 'string' ? item.provider : undefined);
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

function numericHourlyUsd(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY;
}

/** Produce compact, stable rows instead of truncating nested Sandbox JSON. */
export function sandboxTableRows(view: SandboxTableView, data: any): Record<string, unknown>[] {
  if (view === 'offerings') {
    const rows = collection(data).map((item) => ({
      id: item.id,
      name: item.name,
      provider: providerName(item) || '',
      cpu: item.resources?.cpu,
      memoryGiB: item.resources?.memoryGiB,
      volumeGiB: item.resources?.volumeGiB,
      gpu: Array.isArray(item.resources?.gpu)
        ? item.resources.gpu.map((gpu: any) => `${gpu.count || 1}x ${gpu.model || 'GPU'}`).join(', ')
        : '',
      exec: capability(item, 'exec'),
      background: capability(item, 'backgroundExec'),
      files: capability(item, 'files'),
      ports: item.capabilities?.ports === true
        ? (item.capabilities?.publicPorts === true ? 'public' : item.capabilities?.publicPorts === false ? 'auth' : 'yes')
        : capability(item, 'ports'),
      snapshot: capability(item, 'snapshot'),
      suspend: item.lifecycle?.suspension?.supported === true ? 'yes' : 'no',
      hourlyUsd: item.billing?.estimatedHourlyUsdByState?.RUNNING,
      extensions: Array.isArray(item.capabilities?.extensionIds)
        ? item.capabilities.extensionIds.join(',')
        : '',
    }));
    return rows.sort((a, b) => {
      const aPrice = numericHourlyUsd(a.hourlyUsd);
      const bPrice = numericHourlyUsd(b.hourlyUsd);
      if (aPrice === bPrice) return 0;
      return aPrice - bPrice;
    });
  }
  if (view === 'quote') {
    return collection(data).map((item) => ({
      quoteId: item.quoteId || item.id,
      offeringId: item.offeringId || item.offering?.id,
      offering: item.offering?.name || item.offeringName,
      provider: providerName(item),
      hourlyUsd: item.estimatedHourlyUsd || item.hourlyUsd
        || item.offering?.billing?.estimatedHourlyUsdByState?.RUNNING,
      expiresAt: item.expiresAt,
    }));
  }
  if (view === 'run') {
    return collection(data).map((item) => ({
      instanceId: item.instanceId,
      provider: item.provider,
      offering: item.offering?.name || item.offering,
      exitCode: item.result?.exitCode,
      finalState: item.finalState,
      terminationReason: item.terminationReason,
      cleanup: item.cleanup?.state || (item.cleanup?.kept ? 'KEPT' : ''),
      totalCost: item.totalCost,
    }));
  }
  if (view === 'snapshot') {
    return collection(data).map((item) => ({
      operationId: item.id,
      status: item.status,
      snapshotId: item.result?.snapshotId || item.input?.snapshotResult?.snapshotId || '',
      name: item.result?.name || item.input?.snapshotResult?.name || '',
      completedAt: item.completedAt || '',
    }));
  }
  return collection(data).map((item) => ({
    id: item.id || item.instanceId,
    state: item.observedState || item.state || item.finalState,
    desiredState: item.desiredState,
    terminationReason: item.terminationReason,
    offering: item.offering?.name || item.offeringName || item.offeringId,
    provider: providerName(item),
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    totalCost: item.totalCost,
  }));
}

function sandboxOutput(
  view: SandboxTableView,
  data: unknown,
  flags: Record<string, string>,
): void {
  const format = (flags.format || getFormat()) as 'json' | 'pretty' | 'table';
  if (format === 'table') {
    output(sandboxTableRows(view, data), 'table');
    if (view === 'run') {
      const runResult = (data as any)?.result;
      const stdoutText = typeof runResult?.stdout === 'string' ? runResult.stdout : '';
      const stderrText = typeof runResult?.stderr === 'string' ? runResult.stderr : '';
      if (stdoutText) {
        process.stdout.write(`\nstdout:\n${stdoutText.endsWith('\n') ? stdoutText : `${stdoutText}\n`}`);
      }
      if (stderrText) {
        process.stdout.write(`\nstderr:\n${stderrText.endsWith('\n') ? stderrText : `${stderrText}\n`}`);
      }
    }
    return;
  }
  output(data, flags.format as 'json' | 'pretty' | undefined);
}

function flagValue(flags: Record<string, string>, name: string): string | undefined {
  const value = flags[name];
  if (value === 'true') err(`--${name} requires a value`);
  return value;
}

function booleanFlag(flags: Record<string, string>, name: string): boolean {
  const raw = flags[name];
  if (raw === undefined || raw === 'false') return false;
  if (raw === 'true') return true;
  err(`--${name} must be a boolean flag or --${name}=true|false`);
}

function positiveNumber(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) err(`--${name} must be a positive number`);
  return value;
}

function positiveInteger(raw: string | undefined, name: string): number | undefined {
  const value = positiveNumber(raw, name);
  if (value !== undefined && !Number.isInteger(value)) err(`--${name} must be a positive integer`);
  return value;
}

function durationMs(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined) return fallback;
  if (raw === 'true') err(`--${name} requires a value`);
  const match = raw.trim().toLowerCase().match(/^(\d+)(ms|s|m|h|d)?$/);
  if (!match || Number(match[1]) <= 0) err(`--${name} must be a duration like 500ms, 2s, 5m, 1h, or 1d`);
  const value = Number(match[1]);
  return value * ({ ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2] || 'ms']!);
}

function jsonObject(raw: string, name: string): Record<string, unknown> {
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('expected an object');
    return value;
  } catch (error: any) {
    err(`--${name} must be a valid JSON object`, error.message);
  }
}

function csv(raw?: string): string[] | undefined {
  if (!raw) return undefined;
  return raw.split(',').map((value) => value.trim()).filter(Boolean);
}

export function sandboxOptions(flags: Record<string, string>): SandboxClientOptions {
  const cfg = getConfig();
  requireApiKey(cfg);
  const host = flagValue(flags, 'host') || cfg.sandboxHost || XAPI_SANDBOX_HOST;
  const provider = flagValue(flags, 'provider');
  return { sandboxHost: host, apiKey: cfg.apiKey!, ...(provider ? { provider } : {}) };
}

// Only emit validated routing values. In particular, never echo a rejected
// host (it may contain credentials) or the API key from the client options.
function recoveryCommand(opts: SandboxClientOptions, action: 'get' | 'terminate' | 'history', id?: string) {
  const profile = selectedProfileName();
  const args = ['xapi-to', 'sandbox', action];
  if (action === 'history') args.push('--state', 'ACTIVE', '--page-size', '100');
  else if (id && /^[a-zA-Z0-9_][a-zA-Z0-9_.:-]*$/.test(id)) args.push(id);
  else return undefined;
  if (profile) args.push('--profile', profile);
  try {
    sandbox.sandboxBaseUrl(opts.sandboxHost, opts.provider);
    const host = sandbox.sandboxBaseUrl(opts.sandboxHost);
    if (!/^https?:\/\/[a-zA-Z0-9.:[\]-]+$/.test(host)) return undefined;
    args.push('--host', host);
  } catch { return undefined; }
  if (opts.provider) args.push('--provider', opts.provider);
  return args.join(' ');
}

export function requirementsFromFlags(
  flags: Record<string, string>,
  defaultCapabilities?: string[],
): SandboxRequirements {
  const requirements = flagValue(flags, 'requirements')
    ? jsonObject(flagValue(flags, 'requirements')!, 'requirements') as SandboxRequirements
    : {};
  const capabilities = csv(flagValue(flags, 'capabilities'))
    || (Array.isArray(requirements.capabilities) ? undefined : defaultCapabilities);
  const regions = csv(flagValue(flags, 'regions'));
  const cpu = positiveNumber(flagValue(flags, 'cpu'), 'cpu');
  const memory = positiveNumber(flagValue(flags, 'memory'), 'memory');
  const volume = positiveNumber(flagValue(flags, 'volume'), 'volume');
  const gpuCount = positiveInteger(flagValue(flags, 'gpu-count'), 'gpu-count');
  const gpuModel = flagValue(flags, 'gpu-model');
  const minRuntime = flagValue(flags, 'min-runtime');
  if (gpuModel && gpuCount === undefined && !(Number(requirements.gpu?.count) > 0)) {
    err('--gpu-model requires --gpu-count (or requirements.gpu.count)');
  }
  if (capabilities?.length) requirements.capabilities = capabilities;
  if (regions?.length) requirements.regions = regions;
  if (cpu !== undefined) requirements.cpu = { ...(requirements.cpu || {}), min: cpu };
  if (memory !== undefined) requirements.memoryGiB = { ...(requirements.memoryGiB || {}), min: memory };
  if (volume !== undefined) requirements.volumeGiB = { ...(requirements.volumeGiB || {}), min: volume };
  if (gpuCount !== undefined || gpuModel) {
    requirements.gpu = {
      ...(requirements.gpu || {}),
      ...(gpuCount !== undefined ? { count: gpuCount } : {}),
      ...(gpuModel ? { model: gpuModel } : {}),
    };
  }
  if (minRuntime !== undefined) {
    requirements.minContinuousRuntimeSeconds = Math.ceil(
      durationMs(minRuntime, 0, 'min-runtime') / 1_000,
    );
  }
  return requirements;
}

function quoteBody(flags: Record<string, string>, defaultCapabilities?: string[]): Record<string, unknown> {
  const max = positiveNumber(flagValue(flags, 'max-hourly-usd'), 'max-hourly-usd');
  return {
    requirements: requirementsFromFlags(flags, defaultCapabilities),
    ...(max !== undefined ? { maxEstimatedHourlyUsd: max.toFixed(8) } : {}),
  };
}

function createDefaultCapabilities(flags: Record<string, string>): string[] | undefined {
  // A complete requirements document and managed GPU offerings may intentionally
  // omit the standard exec surface. Do not silently make those selections impossible.
  if (flagValue(flags, 'requirements')
    || flagValue(flags, 'provider') === 'runpod'
    || flagValue(flags, 'gpu-count')
    || flagValue(flags, 'gpu-model')) return undefined;
  return ['exec'];
}

/** policy.maxLifetimeSeconds / maxTotalUsd for create; the server enforces both. */
function limitPolicy(
  flags: Record<string, string>,
  defaultLifetimeSeconds?: number,
): { maxLifetimeSeconds?: number; maxTotalUsd?: string } {
  const lifetime = flagValue(flags, 'max-lifetime');
  const seconds = lifetime !== undefined
    ? Math.ceil(durationMs(lifetime, 0, 'max-lifetime') / 1_000)
    : defaultLifetimeSeconds;
  if (seconds !== undefined && seconds < 60) err('--max-lifetime must be at least 60s');
  const total = positiveNumber(flagValue(flags, 'max-total-usd'), 'max-total-usd');
  return {
    ...(seconds !== undefined ? { maxLifetimeSeconds: seconds } : {}),
    ...(total !== undefined ? { maxTotalUsd: total.toFixed(8) } : {}),
  };
}

function waitSettings(flags: Record<string, string>) {
  return {
    timeoutMs: durationMs(flags['wait-timeout'], 300_000, 'wait-timeout'),
    intervalMs: durationMs(flags.interval, 2_000, 'interval'),
  };
}

const SAFE_SHELL_TOKEN = /^[A-Za-z0-9_@%+=:,./-]+$/;

/** POSIX single-quote a token when it is empty or contains whitespace/metacharacters. */
export function shellQuoteToken(token: string): string {
  if (token.length === 0) return "''";
  if (SAFE_SHELL_TOKEN.test(token)) return token;
  return `'${token.replace(/'/g, `'\\''`)}'`;
}

export function commandFrom(args: string[], flags: Record<string, string>, usage: string): string {
  const fromFlag = flagValue(flags, 'command');
  const command = fromFlag !== undefined
    ? fromFlag
    : args.length === 1
      ? args[0]
      : args.map(shellQuoteToken).join(' ');
  if (!command.trim()) err(usage);
  return command;
}

function requestsGpu(flags: Record<string, string>, requirements: SandboxRequirements): boolean {
  if (flagValue(flags, 'gpu-count') !== undefined || flagValue(flags, 'gpu-model') !== undefined) {
    return true;
  }
  if (requirements.gpu && (Number(requirements.gpu.count) > 0 || Boolean(requirements.gpu.model))) {
    return true;
  }
  if (Array.isArray(requirements.capabilities) && requirements.capabilities.includes('gpu')) {
    return true;
  }
  if (flagValue(flags, 'provider') === 'runpod') {
    return true;
  }
  return false;
}

function envFrom(flags: Record<string, string>): Record<string, string> | undefined {
  const raw = flagValue(flags, 'env');
  if (raw === undefined) return undefined;
  const env = jsonObject(raw, 'env');
  const invalid = Object.keys(env).filter((key) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key));
  if (invalid.length) err(`--env has invalid variable names: ${invalid.join(', ')}`);
  return Object.fromEntries(Object.entries(env).map(([key, value]) => [key, String(value)]));
}

function instanceId(args: string[], usage: string): string {
  if (!args[0]) err(usage);
  return args[0];
}

async function terminateAndWait(
  opts: SandboxClientOptions,
  id: string,
  flags: Record<string, string>,
): Promise<{ operation?: unknown; sandbox: SandboxDetail; clientIdempotencyKey: string }> {
  const { timeoutMs, intervalMs } = waitSettings(flags);
  const deadline = Date.now() + timeoutMs;
  const clientIdempotencyKey = flagValue(flags, 'idempotency-key') || `cli:terminate:${randomUUID()}`;
  let operation: unknown;
  while (Date.now() < deadline) {
    const detail = await sandbox.sandboxGet(opts, id);
    if (['TERMINATED', 'FAILED'].includes(String(detail.observedState))) {
      return { operation, sandbox: detail, clientIdempotencyKey };
    }
    try {
      operation = await sandbox.sandboxStateAction(opts, id, 'terminate', {
        idempotencyKey: clientIdempotencyKey,
      });
      break;
    } catch (error) {
      // A 409 means another state change is still in progress and terminate was
      // rejected, so retrying after observing state is safe. Other ambiguous
      // mutation failures are not blindly retried.
      if (!(error instanceof HttpError) || error.status !== 409) throw error;
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }
  const remaining = Math.max(1, deadline - Date.now());
  let detail: SandboxDetail;
  try {
    detail = await sandbox.sandboxWait(opts, id, ['TERMINATED', 'FAILED'], remaining, intervalMs);
  } catch (error) {
    // A provider-pinned edge can briefly stop resolving the instance after a
    // successful terminate. Reconcile through the aggregate read route instead
    // of retrying the mutation or reporting a leaked instance.
    if (!(error instanceof HttpError) || error.status !== 404 || !opts.provider) throw error;
    detail = await sandbox.sandboxWait(
      { ...opts, provider: undefined },
      id,
      ['TERMINATED', 'FAILED'],
      Math.max(1, deadline - Date.now()),
      intervalMs,
    );
  }
  return { operation: latestOperation(detail, operation), sandbox: detail, clientIdempotencyKey };
}

function latestOperation(detail: SandboxDetail | undefined, initial: any): unknown {
  if (!initial || typeof initial !== 'object') return initial;
  const ops = Array.isArray((detail as any)?.operations) ? (detail as any).operations : [];
  return ops.find((item: any) => item?.id && item.id === initial.id) || initial;
}

function cleanupSummary(cleanup: any): Record<string, unknown> | undefined {
  if (!cleanup) return undefined;
  if (cleanup.error) return { error: cleanup.error };
  return {
    operationId: cleanup.operation?.id,
    operationStatus: cleanup.sandbox?.operations?.find?.((item: any) => item.type === 'TERMINATE')?.status
      || cleanup.operation?.status,
    state: cleanup.sandbox?.observedState,
    totalCost: cleanup.sandbox?.totalCost,
  };
}

export function sandboxResultExitCode(result: unknown): number | undefined {
  const value = (result as any)?.exitCode;
  if (typeof value !== 'number' || value === 0) return undefined;
  return Math.min(255, Math.max(1, Math.trunc(value)));
}

export async function sandboxOfferings(args: string[], flags: Record<string, string>) {
  help(flags, 'offerings');
  validateFlags(flags, 'offerings');
  try {
    if (args[0]) { output(await sandbox.sandboxOffering(sandboxOptions(flags), args[0]), flags.format as any); return; }
    sandboxOutput('offerings', await sandbox.sandboxOfferings(sandboxOptions(flags)), flags);
  }
  catch (error: any) { err('sandbox offerings failed', error.message); }
}

export async function sandboxQuote(args: string[], flags: Record<string, string>) {
  help(flags, 'quote');
  validateFlags(flags, 'quote', SELECTION_FLAGS);
  try { sandboxOutput('quote', await sandbox.sandboxQuote(sandboxOptions(flags), quoteBody(flags)), flags); }
  catch (error: any) { err('sandbox quote failed', error.message); }
}

export async function sandboxList(args: string[], flags: Record<string, string>) {
  help(flags, 'list');
  validateFlags(flags, 'list');
  try { sandboxOutput('instances', await sandbox.sandboxList(sandboxOptions(flags)), flags); }
  catch (error: any) { err('sandbox list failed', error.message); }
}

export async function sandboxHistory(args: string[], flags: Record<string, string>) {
  help(flags, 'history');
  validateFlags(flags, 'history', ['state', 'search', 'from', 'to', 'page', 'page-size']);
  const state = flagValue(flags, 'state');
  const allowedStates = ['ALL', 'ACTIVE', 'HISTORY', 'PROVISIONING', 'RUNNING', 'SUSPENDED', 'TERMINATED', 'FAILED', 'UNKNOWN'];
  if (state && !allowedStates.includes(state.toUpperCase())) {
    err(`--state must be one of: ${allowedStates.join(', ')}`);
  }
  const page = positiveInteger(flagValue(flags, 'page'), 'page') || 1;
  const pageSize = positiveInteger(flagValue(flags, 'page-size'), 'page-size') || 100;
  if (pageSize > 100) err('--page-size must be at most 100');
  try {
    sandboxOutput('instances', await sandbox.sandboxHistory(sandboxOptions(flags), {
      ...(state ? { state: state.toUpperCase() } : {}),
      ...(flagValue(flags, 'search') ? { search: flagValue(flags, 'search') } : {}),
      ...(flagValue(flags, 'from') ? { from: flagValue(flags, 'from') } : {}),
      ...(flagValue(flags, 'to') ? { to: flagValue(flags, 'to') } : {}),
      page,
      pageSize,
    }), flags);
  } catch (error: any) { err('sandbox history failed', error.message); }
}

export async function sandboxGet(args: string[], flags: Record<string, string>) {
  help(flags, 'get');
  validateFlags(flags, 'get');
  const id = instanceId(args, 'usage: xapi-to sandbox get <id>');
  try { sandboxOutput('detail', await sandbox.sandboxGet(sandboxOptions(flags), id), flags); }
  catch (error: any) { err('sandbox get failed', error.message); }
}

export async function sandboxCreate(args: string[], flags: Record<string, string>) {
  help(flags, 'create');
  validateFlags(flags, 'create', [
    ...SELECTION_FLAGS, ...POLL_FLAGS, 'quote-id', 'offering-id', 'metadata',
    'idempotency-key', 'resume-on-access', 'wait', 'max-lifetime', 'max-total-usd',
  ]);
  const wait = booleanFlag(flags, 'wait');
  const resumeOnAccess = booleanFlag(flags, 'resume-on-access');
  const opts = sandboxOptions(flags);
  const quoteId = flagValue(flags, 'quote-id');
  const offeringId = flagValue(flags, 'offering-id');
  const maxHourly = flagValue(flags, 'max-hourly-usd');
  const requirementFlags = [
    'requirements', 'capabilities', 'cpu', 'memory', 'volume', 'gpu-count',
    'gpu-model', 'regions', 'min-runtime',
  ].filter((name) => flagValue(flags, name) !== undefined);
  if (quoteId && offeringId) err('--quote-id and --offering-id are mutually exclusive');
  if ((quoteId || offeringId) && requirementFlags.length) {
    err(`${quoteId ? '--quote-id' : '--offering-id'} cannot be combined with requirement flags`, {
      conflictingFlags: requirementFlags.map((name) => `--${name}`),
    });
  }
  if (quoteId && maxHourly) {
    err('--max-hourly-usd cannot be combined with --quote-id; the quote already fixes the price');
  }
  if (offeringId && maxHourly) {
    err('--max-hourly-usd cannot be combined with --offering-id; create from requirements to enforce a price ceiling');
  }
  const idempotencyKey = flagValue(flags, 'idempotency-key') || `cli:create:${randomUUID()}`;
  const limits = limitPolicy(flags);
  let created: SandboxDetail | undefined;
  try {
    let selection: Record<string, unknown>;
    if (quoteId) selection = { quoteId };
    else if (offeringId) selection = { offeringId };
    // Send the requirements themselves, not a quote: a quote pins one offering,
    // so the gateway could not move to another provider when it fails to start.
    else selection = quoteBody(flags, createDefaultCapabilities(flags));
    const metadata = flagValue(flags, 'metadata')
      ? jsonObject(flagValue(flags, 'metadata')!, 'metadata')
      : { client: 'xapi-cli' };
    created = await sandbox.sandboxCreate(opts, {
      selection,
      metadata,
      idempotencyKey,
      policy: { resumeOnAccess, ...limits },
    });
    let result = created;
    if (wait && created.id) {
      const settings = waitSettings(flags);
      result = await sandbox.sandboxWait(opts, created.id, ['RUNNING'], settings.timeoutMs, settings.intervalMs);
    }
    sandboxOutput('detail', { ...result, clientIdempotencyKey: idempotencyKey }, flags);
  } catch (error: any) {
    let latest = created;
    if (created?.id) {
      try { latest = await sandbox.sandboxGet(opts, created.id); }
      catch { /* Preserve the original failure and the known instance ID. */ }
    }
    err('sandbox create failed', {
      message: error.message,
      instanceId: created?.id,
      observedState: latest?.observedState,
      clientIdempotencyKey: idempotencyKey,
      recovery: created?.id
        ? {
            inspect: recoveryCommand(opts, 'get', created.id),
            terminate: recoveryCommand(opts, 'terminate', created.id),
          }
        : {
            retry: `repeat the create command with --idempotency-key ${idempotencyKey}`,
            reconcile: recoveryCommand(opts, 'history'),
          },
    });
  }
}

export async function sandboxWait(args: string[], flags: Record<string, string>) {
  help(flags, 'wait');
  validateFlags(flags, 'wait', ['state', ...POLL_FLAGS]);
  const id = instanceId(args, 'usage: xapi-to sandbox wait <id> [--state RUNNING]');
  const allowedStates = ['PROVISIONING', 'RUNNING', 'SUSPENDING', 'SUSPENDED', 'RESUMING', 'TERMINATING', 'TERMINATED', 'FAILED', 'UNKNOWN'];
  const wanted = (csv(flagValue(flags, 'state')) || ['RUNNING']).map((state) => state.toUpperCase());
  const invalid = wanted.filter((state) => !allowedStates.includes(state));
  if (invalid.length) err(`--state must contain only: ${allowedStates.join(', ')}`);
  const settings = waitSettings(flags);
  try {
    output(await sandbox.sandboxWait(sandboxOptions(flags), id, wanted, settings.timeoutMs, settings.intervalMs), flags.format as any);
  } catch (error: any) { err('sandbox wait failed', error.message); }
}

export async function sandboxExec(args: string[], flags: Record<string, string>) {
  help(flags, 'exec');
  validateFlags(flags, 'exec', ['command', 'timeout', 'cwd', 'env', 'background']);
  const id = instanceId(args, 'usage: xapi-to sandbox exec <id> --command <shell>');
  const command = commandFrom(args.slice(1), flags, 'usage: xapi-to sandbox exec <id> --command <shell>');
  const background = booleanFlag(flags, 'background');
  // A background command keeps running unless the caller sets a lifetime.
  const timeoutSeconds = positiveInteger(flagValue(flags, 'timeout'), 'timeout') || (background ? undefined : 60);
  const env = envFrom(flags);
  try {
    const result = await sandbox.sandboxExec(sandboxOptions(flags), id, {
      command,
      ...(timeoutSeconds ? { timeoutSeconds } : {}),
      ...(flagValue(flags, 'cwd') ? { cwd: flagValue(flags, 'cwd') } : {}),
      ...(env ? { env } : {}),
      ...(background ? { background: true } : {}),
    });
    output(result, flags.format as any);
    const exitCode = sandboxResultExitCode(result);
    if (exitCode !== undefined) process.exitCode = exitCode;
  } catch (error: any) { err('sandbox exec failed', error.message); }
}

export async function sandboxPs(args: string[], flags: Record<string, string>) {
  help(flags, 'ps');
  validateFlags(flags, 'ps');
  const id = instanceId(args, 'usage: xapi-to sandbox ps <id>');
  try {
    const { commands } = await sandbox.sandboxCommands(sandboxOptions(flags), id);
    output(commands, flags.format as any);
  } catch (error: any) { err('sandbox ps failed', error.message); }
}

export async function sandboxLogs(args: string[], flags: Record<string, string>) {
  help(flags, 'logs');
  validateFlags(flags, 'logs', ['wait', ...POLL_FLAGS]);
  const usage = 'usage: xapi-to sandbox logs <id> <command-id> [--wait]';
  const id = instanceId(args, usage);
  const commandId = instanceId(args.slice(1), usage);
  const wait = booleanFlag(flags, 'wait');
  const { timeoutMs, intervalMs } = waitSettings(flags);
  const deadline = Date.now() + timeoutMs;
  const opts = sandboxOptions(flags);
  try {
    let state = await sandbox.sandboxCommand(opts, id, commandId);
    while (wait && state.status === 'RUNNING' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(intervalMs, Math.max(1, deadline - Date.now()))));
      state = await sandbox.sandboxCommand(opts, id, commandId);
    }
    output(state, flags.format as any);
    if (wait) {
      if (state.status === 'RUNNING') process.exitCode = 124;
      else process.exitCode = sandboxResultExitCode(state) ?? (state.status === 'EXITED' ? 0 : 1);
    }
  } catch (error: any) { err('sandbox logs failed', error.message); }
}

export async function sandboxKill(args: string[], flags: Record<string, string>) {
  help(flags, 'kill');
  validateFlags(flags, 'kill');
  const usage = 'usage: xapi-to sandbox kill <id> <command-id>';
  const id = instanceId(args, usage);
  const commandId = instanceId(args.slice(1), usage);
  try { output(await sandbox.sandboxCommandKill(sandboxOptions(flags), id, commandId), flags.format as any); }
  catch (error: any) { err('sandbox kill failed', error.message); }
}

export async function sandboxFile(args: string[], flags: Record<string, string>) {
  help(flags, 'file');
  validateFlags(flags, 'file', ['file', 'content', 'output', 'force', 'path', 'depth']);
  const [action, id, remote] = args;
  if (!action || !id) err('usage: xapi-to sandbox file <write|read|list> <id> [remote-path]');
  const opts = sandboxOptions(flags);
  try {
    if (action === 'write') {
      if (!remote) err('usage: xapi-to sandbox file write <id> <remote-path> (--file <local>|--content <text>)');
      const local = flagValue(flags, 'file');
      const inline = flagValue(flags, 'content');
      if (Boolean(local) === Boolean(inline)) err('provide exactly one of --file or --content');
      const body = local
        ? { path: remote, content: (await readFile(local)).toString('base64'), encoding: 'base64' as const }
        : { path: remote, content: inline!, encoding: 'utf8' as const };
      output(await sandbox.sandboxFileWrite(opts, id, body), flags.format as any);
      return;
    }
    if (action === 'read') {
      if (!remote) err('usage: xapi-to sandbox file read <id> <remote-path> [--output <local> [--force]]');
      const outputPath = flagValue(flags, 'output');
      const force = booleanFlag(flags, 'force');
      const result = await sandbox.sandboxFileRead(opts, id, remote, outputPath ? 'base64' : 'utf8');
      if (!outputPath) { output(result, flags.format as any); return; }
      const target = resolve(outputPath);
      let file;
      try {
        file = await open(target, force ? 'w' : 'wx');
      } catch (openError: any) {
        if (openError?.code === 'EEXIST') {
          throw new Error(`file already exists: ${target} (pass --force to overwrite)`);
        }
        throw openError;
      }
      let complete = false;
      try {
        const data = result?.encoding === 'base64'
          ? Buffer.from(String(result.content || ''), 'base64')
          : Buffer.from(String(result?.content || ''), 'utf8');
        await file.writeFile(data);
        complete = true;
        output({ output: target, bytes: data.length, path: remote }, flags.format as any);
      } finally {
        await file.close();
        if (!complete && !force) await rm(target, { force: true });
      }
      return;
    }
    if (action === 'list') {
      const depth = positiveInteger(flagValue(flags, 'depth'), 'depth') || 2;
      output(await sandbox.sandboxFileList(opts, id, flagValue(flags, 'path') || remote || '.', depth), flags.format as any);
      return;
    }
    err(`unknown sandbox file command: ${action}`);
  } catch (error: any) { err(`sandbox file ${action} failed`, error.message); }
}

export async function sandboxPort(args: string[], flags: Record<string, string>) {
  help(flags, 'port');
  validateFlags(flags, 'port');
  const id = instanceId(args, 'usage: xapi-to sandbox port <id> <port>');
  const port = positiveInteger(args[1], 'port');
  if (!port || port > 65_535) err('port must be between 1 and 65535');
  try { output(await sandbox.sandboxPort(sandboxOptions(flags), id, port), flags.format as any); }
  catch (error: any) { err('sandbox port failed', error.message); }
}

export async function sandboxExtension(args: string[], flags: Record<string, string>) {
  help(flags, 'extension');
  validateFlags(flags, 'extension', ['input', 'idempotency-key']);
  const id = instanceId(args, 'usage: xapi-to sandbox extension <id> [extension-id] [--input <json>]');
  const extensionId = args[1];
  if (!extensionId) {
    if (flagValue(flags, 'input')) err('--input needs an extension ID: xapi-to sandbox extension <id> <extension-id> --input <json>');
    try { output(await sandbox.sandboxExtensions(sandboxOptions(flags), id), flags.format as any); }
    catch (error: any) { err('sandbox extension list failed', error.message); }
    return;
  }
  if (!/^[a-z0-9][a-z0-9._-]{0,119}$/i.test(extensionId)) err('invalid Sandbox extension id');
  const input = flagValue(flags, 'input') ? jsonObject(flagValue(flags, 'input')!, 'input') : {};
  const clientIdempotencyKey = flagValue(flags, 'idempotency-key')
    || `cli:extension:${extensionId}:${randomUUID()}`;
  try {
    const result = await sandbox.sandboxExtension(sandboxOptions(flags), id, extensionId, {
      input,
      idempotencyKey: clientIdempotencyKey,
    });
    output({ ...result, clientIdempotencyKey }, flags.format as any);
  } catch (error: any) {
    err('sandbox extension failed', {
      message: error.message,
      clientIdempotencyKey,
      retry: `repeat with --idempotency-key ${clientIdempotencyKey}`,
    });
  }
}

export async function sandboxAudit(args: string[], flags: Record<string, string>) {
  help(flags, 'audit');
  validateFlags(flags, 'audit', ['kind', 'page', 'page-size']);
  const id = instanceId(args, 'usage: xapi-to sandbox audit <id> [--kind operations]');
  const kind = flagValue(flags, 'kind') || 'operations';
  const allowed = ['operations', 'events', 'usageSegments', 'billingPeriods'];
  if (!allowed.includes(kind)) err(`--kind must be one of: ${allowed.join(', ')}`);
  const page = positiveInteger(flagValue(flags, 'page'), 'page') || 1;
  const pageSize = positiveInteger(flagValue(flags, 'page-size'), 'page-size') || 100;
  if (pageSize > 100) err('--page-size must be at most 100');
  try { output(await sandbox.sandboxAudit(sandboxOptions(flags), id, kind, page, pageSize), flags.format as any); }
  catch (error: any) { err('sandbox audit failed', error.message); }
}

export async function sandboxState(
  action: 'suspend' | 'resume' | 'terminate',
  args: string[],
  flags: Record<string, string>,
) {
  help(flags, action);
  validateFlags(flags, action, [...POLL_FLAGS, 'no-wait', 'idempotency-key']);
  const id = instanceId(args, `usage: xapi-to sandbox ${action} <id>`);
  const opts = sandboxOptions(flags);
  const noWait = booleanFlag(flags, 'no-wait');
  const clientIdempotencyKey = flagValue(flags, 'idempotency-key') || `cli:${action}:${randomUUID()}`;
  try {
    if (action === 'terminate' && !noWait) {
      output(await terminateAndWait(opts, id, flags), flags.format as any);
      return;
    }
    const operation = await sandbox.sandboxStateAction(opts, id, action, {
      idempotencyKey: clientIdempotencyKey,
    });
    if (noWait) { output({ ...operation, clientIdempotencyKey }, flags.format as any); return; }
    const wanted = action === 'suspend' ? ['SUSPENDED'] : action === 'resume' ? ['RUNNING'] : ['TERMINATED', 'FAILED'];
    const settings = waitSettings(flags);
    const detail = await sandbox.sandboxWait(opts, id, wanted, settings.timeoutMs, settings.intervalMs);
    output({ operation: latestOperation(detail, operation), sandbox: detail, clientIdempotencyKey }, flags.format as any);
  } catch (error: any) {
    err(`sandbox ${action} failed`, {
      message: error.message,
      instanceId: id,
      clientIdempotencyKey,
      recovery: {
        inspect: recoveryCommand(opts, 'get', id),
        retry: `repeat with --idempotency-key ${clientIdempotencyKey}`,
      },
    });
  }
}

export async function sandboxSnapshot(args: string[], flags: Record<string, string>) {
  help(flags, 'snapshot');
  validateFlags(flags, 'snapshot', ['idempotency-key']);
  const id = instanceId(args, 'usage: xapi-to sandbox snapshot <id>');
  const opts = sandboxOptions(flags);
  const clientIdempotencyKey = flagValue(flags, 'idempotency-key') || `cli:snapshot:${randomUUID()}`;
  try {
    const operation = await sandbox.sandboxSnapshot(opts, id, {
      idempotencyKey: clientIdempotencyKey,
    });
    sandboxOutput('snapshot', { ...operation, clientIdempotencyKey }, flags);
  } catch (error: any) {
    err('sandbox snapshot failed', {
      message: error.message,
      instanceId: id,
      clientIdempotencyKey,
      recovery: {
        inspect: recoveryCommand(opts, 'get', id),
        retry: `repeat with --idempotency-key ${clientIdempotencyKey}`,
      },
    });
  }
}

export async function sandboxRun(args: string[], flags: Record<string, string>) {
  help(flags, 'run');
  validateFlags(flags, 'run', [
    ...SELECTION_FLAGS, ...POLL_FLAGS, 'command', 'timeout', 'cwd', 'env', 'metadata', 'keep', 'idempotency-key',
    'max-lifetime', 'max-total-usd', 'verbose',
  ]);
  const command = commandFrom(args, flags, 'usage: xapi-to sandbox run --command <shell>');
  const opts = sandboxOptions(flags);
  const env = envFrom(flags);
  const explicitMaxHourly = flagValue(flags, 'max-hourly-usd');
  const previewRequirements = requirementsFromFlags(flags, ['exec']);
  const effectiveMaxHourly = explicitMaxHourly ?? (requestsGpu(flags, previewRequirements) ? undefined : '0.20');
  // Validate before any billable request.
  if (effectiveMaxHourly !== undefined) positiveNumber(effectiveMaxHourly, 'max-hourly-usd');
  const selectionFlags = effectiveMaxHourly !== undefined
    ? { ...flags, 'max-hourly-usd': effectiveMaxHourly }
    : flags;
  const timeoutSeconds = positiveInteger(flagValue(flags, 'timeout'), 'timeout') || 60;
  const settings = waitSettings(flags);
  const idempotencyKey = flagValue(flags, 'idempotency-key') || `cli:run:${randomUUID()}`;
  const metadata = flagValue(flags, 'metadata')
    ? jsonObject(flagValue(flags, 'metadata')!, 'metadata')
    : {};
  const keep = booleanFlag(flags, 'keep');
  const verbose = booleanFlag(flags, 'verbose');
  // Long enough for create, the command and cleanup; the server ends it after
  // that even if this process is killed. --keep means the caller owns it.
  const limits = limitPolicy(
    flags,
    keep ? undefined : 2 * (Math.ceil(settings.timeoutMs / 1_000) + timeoutSeconds) + 600,
  );
  let id: string | undefined;
  let failure: unknown;
  let created: SandboxDetail | undefined;
  let ready: SandboxDetail | undefined;
  let result: unknown;
  let cleanup: unknown;
  let interruptedBy: NodeJS.Signals | undefined;
  const waitAbort = new AbortController();
  const interrupt = (signal: NodeJS.Signals) => {
    interruptedBy = signal;
    waitAbort.abort();
  };
  const interruptSigint = () => interrupt('SIGINT');
  const interruptSigterm = () => interrupt('SIGTERM');
  const throwIfInterrupted = () => {
    if (interruptedBy) throw new Error(`interrupted by ${interruptedBy}`);
  };
  process.once('SIGINT', interruptSigint);
  process.once('SIGTERM', interruptSigterm);
  try {
    created = await sandbox.sandboxCreate(opts, {
      selection: quoteBody(selectionFlags, ['exec']),
      metadata: { ...metadata, client: 'xapi-cli', command: 'sandbox run' },
      policy: { resumeOnAccess: false, ...limits },
      idempotencyKey,
    });
    id = created?.id;
    if (!id) throw new Error('create response did not include sandbox id');
    throwIfInterrupted();
    ready = await sandbox.sandboxWait(
      opts, id, ['RUNNING'], settings.timeoutMs, settings.intervalMs, waitAbort.signal,
    );
    throwIfInterrupted();
    result = await sandbox.sandboxExec(opts, id, {
      command,
      timeoutSeconds,
      ...(flagValue(flags, 'cwd') ? { cwd: flagValue(flags, 'cwd') } : {}),
      ...(env ? { env } : {}),
    }, waitAbort.signal);
    throwIfInterrupted();
  } catch (error) {
    failure = error;
  } finally {
    if (id && !keep) {
      try { cleanup = await terminateAndWait(opts, id, flags); }
      catch (cleanupError: any) {
        cleanup = { error: cleanupError.message };
        if (!failure) failure = new Error(`command completed but cleanup failed: ${cleanupError.message}`);
      }
    }
    process.removeListener('SIGINT', interruptSigint);
    process.removeListener('SIGTERM', interruptSigterm);
  }
  if (failure) {
    err('sandbox run failed', {
      message: (failure as any)?.message || String(failure),
      instanceId: id,
      clientIdempotencyKey: idempotencyKey,
      cleanup: keep
        ? { kept: true, warning: 'billing continues until terminated' }
        : cleanupSummary(cleanup),
      recovery: id
        ? { inspect: recoveryCommand(opts, 'get', id), terminate: recoveryCommand(opts, 'terminate', id) }
        : {
            reconcile: recoveryCommand(opts, 'history'),
            retryCreateWithSameKey: idempotencyKey,
          },
    });
  }
  let finalDetail: SandboxDetail | undefined;
  let finalReadError: string | undefined;
  if (id) {
    try { finalDetail = await sandbox.sandboxGet(opts, id); }
    catch (error: any) { finalReadError = error.message; }
  }
  // The machine that really ran the command; a failover may have moved it.
  const offering = (finalDetail ?? (cleanup as any)?.sandbox ?? ready ?? created)?.offering as any;
  const resolvedProvider = providerName(finalDetail)
    || providerName((cleanup as any)?.sandbox)
    || providerName(ready)
    || providerName(created)
    || (opts.provider && opts.provider !== 'auto' ? opts.provider : undefined)
    || 'auto';
  const summary = {
    instanceId: id,
    clientIdempotencyKey: idempotencyKey,
    provider: resolvedProvider,
    // The full offering (resources, rate card) only on request; the name is enough to read a run.
    offering: verbose ? offering : offering?.name,
    ...(verbose
      ? { createdState: created?.observedState, readyState: ready?.observedState }
      : {}),
    result,
    cleanup: keep
      ? { kept: true, warning: 'billing continues until terminated' }
      : cleanupSummary(cleanup),
    finalState: finalDetail?.observedState || (cleanup as any)?.sandbox?.observedState,
    terminationReason: finalDetail?.terminationReason ?? (cleanup as any)?.sandbox?.terminationReason,
    totalCost: finalDetail?.totalCost || (cleanup as any)?.sandbox?.totalCost,
    ...(Object.keys(limits).length ? { limits } : {}),
    ...(finalReadError ? { finalReadError } : {}),
  };
  sandboxOutput('run', summary, flags);
  const remoteExitCode = sandboxResultExitCode(result);
  if (remoteExitCode !== undefined) process.exitCode = remoteExitCode;
}
