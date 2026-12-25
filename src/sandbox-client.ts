/**
 * xAPI Sandbox Gateway client.
 *
 * State-changing calls are never retried blindly. A lost POST response may have
 * created, executed, or terminated a real billable instance. Read-only calls and
 * quotes opt into the shared client's conservative transient retry policy.
 */

import { assertAllowedHost, isLoopbackHost, scheme } from './config.ts';
import { request } from './client.ts';

const READ_RETRIES = 2;
const READ_TIMEOUT_MS = 30_000;
const MUTATION_TIMEOUT_MS = 180_000;

export interface SandboxClientOptions {
  sandboxHost: string;
  apiKey: string;
  provider?: string;
}

export interface SandboxRequirements {
  cpu?: { min?: number; max?: number };
  memoryGiB?: { min?: number; max?: number };
  volumeGiB?: { min?: number; max?: number };
  gpu?: { count?: number; model?: string };
  regions?: string[];
  capabilities?: string[];
  minContinuousRuntimeSeconds?: number;
  [key: string]: unknown;
}

export interface SandboxDetail {
  id: string;
  observedState?: string;
  desiredState?: string | null;
  terminationReason?: string | null;
  totalCost?: string | number;
  offeringId?: string;
  providerInstanceId?: string;
  [key: string]: unknown;
}

export interface SandboxCommandResult {
  exitCode?: number;
  stdout?: string;
  stderr?: string;
  background?: { commandId: string };
  [key: string]: unknown;
}

const PRODUCTION_PROVIDER_HOSTS: Readonly<Record<string, string>> = {
  daytona: 'daytona-sandbox',
  e2b: 'e2b-sandbox',
};

function parsedHost(raw: string): URL {
  const value = raw.trim();
  if (!value) throw new Error('sandbox host is empty');
  const url = new URL(value.includes('://') ? value : `${scheme(value)}://${value}`);
  if (url.username || url.password) throw new Error('sandbox host must not contain credentials');
  if (url.pathname !== '/' || url.search || url.hash) {
    throw new Error('sandbox host must not contain a path, query, or fragment');
  }
  const loopback = isLoopbackHost(url.toString());
  if (loopback && url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('localhost sandbox hosts must use HTTP or HTTPS');
  }
  if (!loopback && url.protocol !== 'https:') {
    throw new Error('public sandbox hosts must use HTTPS');
  }
  return url;
}

/** Resolve auto-routing or a provider-pinned Sandbox Gateway URL. */
export function sandboxBaseUrl(host: string, provider?: string): string {
  const url = parsedHost(host);
  const pin = provider && provider !== 'auto' ? provider : undefined;
  if (pin) {
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(pin)) {
      throw new Error(`invalid sandbox provider: ${pin}`);
    }
    if (isLoopbackHost(url.toString())) {
      throw new Error(
        'provider pinning is unavailable for a localhost sandbox gateway; use --offering-id <id> (from "xapi-to sandbox offerings") instead',
      );
    }
    const labels = url.hostname.split('.');
    const sandboxIndex = labels.indexOf('sandbox');
    const isProduction =
      sandboxIndex >= 0 &&
      labels.slice(sandboxIndex).join('.') === 'sandbox.xapi.to';
    const gatewayLabel = isProduction
      ? PRODUCTION_PROVIDER_HOSTS[pin] || pin
      : pin;
    if (sandboxIndex === 0) labels.unshift(gatewayLabel);
    else if (sandboxIndex === 1) labels[0] = gatewayLabel;
    else throw new Error('provider pinning requires a sandbox.<xapi-domain> host');
    url.hostname = labels.join('.');
  }

  // Sandbox credentials follow the stricter public contract: only *.xapi.to
  // (plus loopback for local development), even though legacy action commands
  // also recognize xapi.xyz.
  assertAllowedHost(url.toString());
  const hostname = url.hostname.toLowerCase();
  if (!isLoopbackHost(url.toString()) && hostname !== 'xapi.to' && !hostname.endsWith('.xapi.to')) {
    throw new Error('sandbox API keys may only be sent to *.xapi.to or localhost');
  }
  return url.toString().replace(/\/$/, '');
}

function headers(apiKey: string, body: boolean): Record<string, string> {
  return {
    Accept: 'application/json',
    'XAPI-Key': apiKey,
    ...(body ? { 'Content-Type': 'application/json' } : {}),
  };
}

async function sandboxRequest<T>(
  opts: SandboxClientOptions,
  path: string,
  init: { method?: string; body?: unknown; timeoutMs?: number; readOnly?: boolean; signal?: AbortSignal } = {},
): Promise<T> {
  const method = init.method || 'GET';
  const hasBody = init.body !== undefined;
  return request<T>(
    `${sandboxBaseUrl(opts.sandboxHost, opts.provider)}${path}`,
    {
      method,
      headers: headers(opts.apiKey, hasBody),
      ...(hasBody ? { body: JSON.stringify(init.body) } : {}),
      ...(init.signal ? { signal: init.signal } : {}),
    },
    init.timeoutMs || (init.readOnly || method === 'GET' ? READ_TIMEOUT_MS : MUTATION_TIMEOUT_MS),
    init.readOnly || method === 'GET' ? READ_RETRIES : 0,
  );
}

export const sandboxOfferings = (opts: SandboxClientOptions) =>
  sandboxRequest<unknown[]>(opts, '/v1/offerings');

export const sandboxOffering = (opts: SandboxClientOptions, id: string) =>
  sandboxRequest<any>(opts, `/v1/offerings/${encodeURIComponent(id)}`);

export const sandboxQuote = (
  opts: SandboxClientOptions,
  body: Record<string, unknown>,
  signal?: AbortSignal,
) => sandboxRequest<any>(opts, '/v1/quotes', { method: 'POST', body, readOnly: true, signal });

export const sandboxList = (opts: SandboxClientOptions) =>
  sandboxRequest<SandboxDetail[] | { items?: SandboxDetail[]; data?: SandboxDetail[] }>(opts, '/v1/sandboxes');

export const sandboxHistory = (
  opts: SandboxClientOptions,
  filters: {
    state?: string;
    search?: string;
    from?: string;
    to?: string;
    page?: number;
    pageSize?: number;
  } = {},
) => {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (value !== undefined && value !== '') query.set(key, String(value));
  }
  return sandboxRequest<any>(opts, `/v1/sandbox-history${query.size ? `?${query}` : ''}`);
};

export const sandboxGet = (opts: SandboxClientOptions, id: string, signal?: AbortSignal) =>
  sandboxRequest<SandboxDetail>(opts, `/v1/sandboxes/${encodeURIComponent(id)}`, { signal });

export const sandboxCreate = (opts: SandboxClientOptions, body: Record<string, unknown>) =>
  sandboxRequest<SandboxDetail>(opts, '/v1/sandboxes', { method: 'POST', body });

export const sandboxExec = (
  opts: SandboxClientOptions,
  id: string,
  body: {
    command: string;
    timeoutSeconds?: number;
    cwd?: string;
    env?: Record<string, string>;
    background?: boolean;
  },
  signal?: AbortSignal,
) => sandboxRequest<SandboxCommandResult>(
  opts,
  `/v1/sandboxes/${encodeURIComponent(id)}/commands`,
  {
    method: 'POST', body, signal,
    timeoutMs: Math.max(MUTATION_TIMEOUT_MS, (body.timeoutSeconds || 60) * 1_000 + 30_000),
  },
);

export interface SandboxBackgroundCommand {
  commandId: string;
  status: 'RUNNING' | 'EXITED' | 'KILLED' | 'LOST';
  exitCode: number | null;
  startedAt: string | null;
  command?: string;
  stdout?: string;
  stderr?: string;
  truncated?: boolean;
}

const commandPath = (id: string, commandId?: string) =>
  `/v1/sandboxes/${encodeURIComponent(id)}/commands${commandId ? `/${encodeURIComponent(commandId)}` : ''}`;

export const sandboxCommands = (opts: SandboxClientOptions, id: string) =>
  sandboxRequest<{ commands: SandboxBackgroundCommand[] }>(opts, commandPath(id));

export const sandboxCommand = (opts: SandboxClientOptions, id: string, commandId: string) =>
  sandboxRequest<SandboxBackgroundCommand>(opts, commandPath(id, commandId));

export const sandboxCommandKill = (opts: SandboxClientOptions, id: string, commandId: string) =>
  sandboxRequest<SandboxBackgroundCommand>(opts, `${commandPath(id, commandId)}/kill`, { method: 'POST', body: {} });

export const sandboxFileWrite = (
  opts: SandboxClientOptions,
  id: string,
  body: { path: string; content: string; encoding: 'utf8' | 'base64' },
) => sandboxRequest<any>(opts, `/v1/sandboxes/${encodeURIComponent(id)}/files`, { method: 'POST', body });

export const sandboxFileRead = (
  opts: SandboxClientOptions,
  id: string,
  path: string,
  encoding: 'utf8' | 'base64' = 'utf8',
) => sandboxRequest<any>(
  opts,
  `/v1/sandboxes/${encodeURIComponent(id)}/files?path=${encodeURIComponent(path)}&encoding=${encoding}`,
);

export const sandboxFileList = (
  opts: SandboxClientOptions,
  id: string,
  path = '.',
  depth = 2,
) => sandboxRequest<any>(
  opts,
  `/v1/sandboxes/${encodeURIComponent(id)}/files/list?path=${encodeURIComponent(path)}&depth=${depth}`,
);

export const sandboxPort = (opts: SandboxClientOptions, id: string, port: number) =>
  sandboxRequest<any>(opts, `/v1/sandboxes/${encodeURIComponent(id)}/ports/${port}`);

export const sandboxExtensions = (opts: SandboxClientOptions, id: string) =>
  sandboxRequest<any>(opts, `/v1/sandboxes/${encodeURIComponent(id)}/extensions`);

export const sandboxExtension = (
  opts: SandboxClientOptions,
  id: string,
  extensionId: string,
  body: { input: Record<string, unknown>; idempotencyKey?: string },
) => sandboxRequest<any>(
  opts,
  `/v1/sandboxes/${encodeURIComponent(id)}/extensions/${encodeURIComponent(extensionId)}`,
  { method: 'POST', body },
);

export const sandboxStateAction = (
  opts: SandboxClientOptions,
  id: string,
  action: 'suspend' | 'resume' | 'terminate',
  body: Record<string, unknown> = {},
) => sandboxRequest<any>(
  opts,
  `/v1/sandboxes/${encodeURIComponent(id)}/${action}`,
  { method: 'POST', body },
);

export const sandboxSnapshot = (
  opts: SandboxClientOptions,
  id: string,
  body: { idempotencyKey?: string } = {},
) => sandboxRequest<any>(
  opts,
  `/v1/sandboxes/${encodeURIComponent(id)}/snapshot`,
  { method: 'POST', body },
);

export const sandboxAudit = (
  opts: SandboxClientOptions,
  id: string,
  kind: string,
  page = 1,
  pageSize = 100,
) => sandboxRequest<any>(
  opts,
  `/v1/sandboxes/${encodeURIComponent(id)}/audit?kind=${encodeURIComponent(kind)}&page=${page}&pageSize=${pageSize}`,
);

export async function sandboxWait(
  opts: SandboxClientOptions,
  id: string,
  wanted: string[],
  timeoutMs = 300_000,
  intervalMs = 2_000,
  signal?: AbortSignal,
): Promise<SandboxDetail> {
  const deadline = Date.now() + timeoutMs;
  const deadlineController = new AbortController();
  const abortFromCaller = () => deadlineController.abort();
  const deadlineTimer = setTimeout(() => deadlineController.abort(), Math.max(0, timeoutMs));
  if (signal?.aborted) deadlineController.abort();
  else signal?.addEventListener('abort', abortFromCaller, { once: true });
  let last: SandboxDetail | undefined;
  let lastReportedError: string | undefined;
  const latestOpError = (detail?: SandboxDetail, statuses = ['PENDING', 'RUNNING']): string | undefined => {
    const ops = Array.isArray((detail as any)?.operations) ? (detail as any).operations : [];
    for (const op of ops) {
      if (op && statuses.includes(String(op.status)) && typeof op.error === 'string' && op.error.trim()) {
        return `${op.type || 'OP'} ${op.status}: ${op.error.trim()}`;
      }
    }
    return undefined;
  };
  try {
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new Error(`sandbox wait interrupted while waiting for ${wanted.join(' or ')}`);
      try {
        last = await sandboxGet(opts, id, deadlineController.signal);
      } catch (error) {
        if (signal?.aborted) {
          throw new Error(`sandbox wait interrupted while waiting for ${wanted.join(' or ')}`);
        }
        if (Date.now() >= deadline) break;
        throw error;
      }
      if (Date.now() >= deadline) break;
      const state = String(last.observedState || '');
      const phase = String((last as any).lifecyclePhase || '');
      if (wanted.includes(state) || (phase && wanted.includes(phase))) return last;
      if (['FAILED', 'TERMINATED'].includes(state) && !wanted.includes(state)) {
        const failedDetail = latestOpError(last, ['FAILED', 'TIMED_OUT', 'CANCELLED']);
        const reason = last.terminationReason
          ? ` (termination reason: ${last.terminationReason})`
          : failedDetail
            ? ` (${failedDetail})`
            : '';
        throw new Error(`sandbox ${id} entered ${state} while waiting for ${wanted.join(' or ')}${reason}`);
      }
      const pendingError = latestOpError(last);
      if (pendingError && pendingError !== lastReportedError) {
        lastReportedError = pendingError;
        process.stderr.write(`[sandbox wait] ${id} state=${state} (${pendingError})\n`);
      }
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', done);
          resolve();
        };
        const timer = setTimeout(done, Math.min(intervalMs, Math.max(0, deadline - Date.now())));
        signal?.addEventListener('abort', done, { once: true });
      });
    }
  } finally {
    clearTimeout(deadlineTimer);
    signal?.removeEventListener('abort', abortFromCaller);
  }
  const finalError = latestOpError(last) || lastReportedError;
  throw new Error(
    `sandbox ${id} did not enter ${wanted.join(' or ')} within ${timeoutMs}ms` +
    ` (last state: ${last?.observedState || 'unknown'}` +
    (finalError ? `; last error: ${finalError}` : '') + ')',
  );
}
