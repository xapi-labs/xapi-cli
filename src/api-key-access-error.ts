import { HttpError } from './client.ts';
import { cliCommand } from './config.ts';
import { err } from './format.ts';

const permissions = new Set([
  'workers:read', 'workers:write', 'workers:data:read',
  'service:read', 'service:create', 'service:update', 'service:publish',
  'service:rollback', 'service:delete', 'version:create',
  'skill:read', 'skill:create', 'skill:update', 'skill:submit',
  'earnings:read', 'earnings:transfer', 'observability:read', 'rental:report',
]);

function scopeHint(permission: string | undefined): string {
  if (permission === 'service:publish') {
    return 'In the xAPI Console, enable Submit API services for review (service:publish) on the active API key.';
  }
  if (permission === 'workers:data:read') {
    return 'In the xAPI Console, enable Manage Worker (workers:write), or Export Worker data (workers:data:read) for a read-only backup key, and check that the key can access the selected Worker.';
  }
  if (permission) {
    return `In the xAPI Console, enable ${permission} on the active API key.`;
  }
  return 'Check the active API key permissions in the xAPI Console.';
}

function findHttpError(error: unknown): HttpError | undefined {
  const seen = new Set<Error>();
  while (error instanceof Error && !seen.has(error)) {
    if (error instanceof HttpError) return error;
    seen.add(error);
    error = error.cause;
  }
}

export function reportApiKeyAccessError(
  error: unknown,
  summary: string,
  options: { context?: Record<string, unknown>; suffix?: string } = {},
): void {
  const response = findHttpError(error);
  if (!response) return;

  const { status, responseBody } = response;
  const body = responseBody as Record<string, unknown> | null | undefined;
  // Allowlist protocol fields. Even the error message may contain submitted credentials.
  let code: string | undefined;
  let requiredPermission: string | undefined;
  let hint: string;
  if (status === 403 && body?.code === 'API_KEY_SCOPE_MISSING') {
    code = 'API_KEY_SCOPE_MISSING';
    if (typeof body.requiredPermission === 'string' && permissions.has(body.requiredPermission)) {
      requiredPermission = body.requiredPermission;
    }
    hint = `The API key is missing a required permission. ${scopeHint(requiredPermission)}`;
  } else if (status === 403 && body?.code === 'API_KEY_IP_NOT_ALLOWED') {
    code = 'API_KEY_IP_NOT_ALLOWED';
    hint = 'Check the source IP and the active API key IP allowlist in the xAPI Console.';
  } else if (status === 403) {
    hint = 'Check API key permissions, resource ownership and scope, and IP restrictions in the xAPI Console.';
  } else if (status === 401) {
    hint = `Check whether the active API key is valid or expired. Verify the source with ${cliCommand('config show')}. For a profile, use xapi-to profile add <name> --replace.`;
  } else if (status === 404) {
    hint = 'The resource was not found or the active API key cannot access it. Check its ID, account, and resource scope.';
  } else {
    return;
  }

  const detail = `HTTP ${status}. ${hint}${options.suffix ?? ''}`;
  err(summary, options.context ? { ...options.context, hint: detail } : detail, {
    code,
    requiredPermission,
  });
}
