/** Provider service management through narrowly scoped XAPI-KEY routes. */

import { mkdir, open, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { apiKeyApiRequest, HttpError } from '../client.ts';
import { reportApiKeyAccessError } from '../api-key-access-error.ts';
import { providerOnboarding, PROVIDER_ONBOARDING_HELP } from './provider-onboarding.ts';
import { uploadProviderLogo } from '../provider-logo.ts';
import { legacyFieldNotice, redactProvider } from '../provider-client.ts';
import {
  cliCommand,
  getConfig,
  requireApiKey,
  XAPI_API_HOST,
} from '../config.ts';
import { err, output } from '../format.ts';

const READ_RETRIES = 2;
const BASE = '/api/api-services/agent';
const VERSION_UPDATE_USAGE = 'xapi-to provider version update <service-id> <version-id> [--file <contract.json>] [--forward-caller-identity <on|off>] [--replace]';

export const PROVIDER_HELP = `xapi-to provider - Manage provider services and their content

USAGE
  xapi-to provider spec-rules
  xapi-to provider import --file <openapi.json|yaml> [--default-price <USD>] [--private-headers-file <path>]
  xapi-to provider update <service-id> --revision <id> --file <contract.json>
  xapi-to provider submit <service-id> --revision <id> [--changelog <text>]
  xapi-to provider wait <service-id> --revision <id> [--interval 2s] [--timeout 10m]
  xapi-to provider list
  xapi-to provider get <service-id> [--version <version>]
  xapi-to provider create --file <service.json> [--logo-file <path>] [rate-limit flags]
  xapi-to provider update <service-id> [metadata/rate-limit flags]
  xapi-to provider versions <service-id>
  ${VERSION_UPDATE_USAGE}
  xapi-to provider major create <service-id>
  xapi-to provider revision start <service-id> <major>
  xapi-to provider publish <service-id> <revision-id> [--changelog <text>|--changelog-file <path>]
  xapi-to provider rollback <service-id> <major> --revision <revision-id> [--reason <text>|--reason-file <path>]
  xapi-to provider default-major <service-id> <major>
  xapi-to provider deprecate|restore <service-id> <major>
  xapi-to provider review <service-id> <revision-id>
  xapi-to provider diff <service-id> <major>
  xapi-to provider metrics [service-id] [--days 30]
  xapi-to provider events [--after <cursor>] [--limit 50]   (deprecated; no new events are recorded)
  xapi-to provider timeline <service-id> [--limit 50] [--before <at> --before-id <id>]
  xapi-to provider skill context <service-id>
  xapi-to provider skill scaffold <service-id> --output <SKILL.md> [--force]
  xapi-to provider skill link <service-id> <skill-id>
  xapi-to provider skill unlink <service-id>
  xapi-to provider skill fingerprint <service-id> [--skill-version-id <id>]
  xapi-to provider delete <service-id> --confirm <service-name-or-id>

METADATA FLAGS
  --file <metadata.json>            Read metadata from JSON
  --name <name>                    Service display name
  --description <text>             Marketplace card description
  --description-file <path|->      Read description from a file or stdin
  --about <markdown>               Long About content
  --about-file <path|->            Read About Markdown from a file or stdin
  --clear-about                    Clear About content
  --website <url>                  Public service website
  --clear-website                  Clear website
  --logo-url <url>                 Service logo URL
  --category <category>            Marketplace category

CREATE LOGO
  --logo-file <path>              Upload a local JPG, PNG, GIF or WebP (up to 10 MB)
                                  Requires service:create; conflicts with JSON logoUrl

SERVICE RATE-LIMIT FLAGS
  --rate-limit-requests <count>          Allowed requests per period (1-1000000)
  --rate-limit-period-seconds <seconds>  Period length in seconds (1-86400)
  --clear-rate-limit                     Disable the service rate limit

Set both numeric flags together. Limits apply only to PROXY services and use
one shared quota for each user and service, including all API keys of that user.

CALLER IDENTITY FORWARDING
  xapi-to provider version update <service-id> <working-version-id> --forward-caller-identity on
  xapi-to provider version update <service-id> <working-version-id> --forward-caller-identity off

Off by default. Set the flag on a working revision, then publish and check the
live setting with provider versions <service-id>. Use --file to configure the
dedicated upstream HEADER or BEARER credential on the same revision. A JSON
contract can also set forwardCallerIdentity to true or false.

For synchronous HTTP proxy endpoints on one HTTPS origin. The provider first
authenticates the gateway credential, then reads both opaque request headers:
  X-XAPI-Account-Subject   Stable within this service when a user changes keys.
                           Use it to bind resources and enforce ownership.
  X-XAPI-Key-Subject       Identifies one API key within this service for audit.

SCOPES
  list/get/versions/review/diff/timeline/skill context: service:read
  create: service:create
  update/version update/skill link/fingerprint: service:update
  major/revision start: version:create
  publish: service:publish
  rollback/default-major/deprecate/restore: service:rollback
  metrics/events: observability:read
  delete: service:delete
`;

function servicePath(serviceId: string, suffix = ''): string {
  return `${BASE}/services/${encodeURIComponent(serviceId)}${suffix}`;
}

function required(value: string | undefined, usage: string): string {
  if (!value?.trim()) err(`usage: ${usage}`);
  return value!.trim();
}

function requiredFlag(value: string | undefined, usage: string): string {
  if (!value?.trim() || value === 'true') err(`usage: ${usage}`);
  return value!.trim();
}

function optionalFlag(value: string | undefined, flagName: string): string | undefined {
  if (value === undefined) return undefined;
  if (value === 'true') err(`${flagName} requires a value`);
  return value;
}

function positiveInt(raw: string | undefined, name: string, max?: number): number | undefined {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || (max !== undefined && value > max)) {
    err(`invalid ${name}`, `Expected an integer from 1${max ? ` to ${max}` : ''}.`);
  }
  return value;
}

function boolFlag(flags: Record<string, string>, name: string): boolean {
  return ['true', '1', 'yes'].includes((flags[name] || '').toLowerCase());
}

function applyRateLimitFlags(
  body: Record<string, unknown>,
  flags: Record<string, string>,
): Record<string, unknown> {
  const requests = flags['rate-limit-requests'];
  const periodSeconds = flags['rate-limit-period-seconds'];
  const clear = boolFlag(flags, 'clear-rate-limit');

  if (clear && (requests !== undefined || periodSeconds !== undefined)) {
    err('--clear-rate-limit cannot be combined with --rate-limit-requests or --rate-limit-period-seconds');
  }
  if ((requests === undefined) !== (periodSeconds === undefined)) {
    err('--rate-limit-requests and --rate-limit-period-seconds must be provided together');
  }

  if (clear) {
    body.rateLimitConfig = null;
  } else if (requests !== undefined) {
    body.rateLimitConfig = {
      requests: positiveInt(requests, '--rate-limit-requests', 1_000_000),
      periodSeconds: positiveInt(periodSeconds, '--rate-limit-period-seconds', 86_400),
    };
  }
  return body;
}

async function readText(path: string, flagName: string): Promise<string> {
  if (path === 'true') err(`${flagName} requires a path or - for stdin`);
  if (path === '-') {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks).toString('utf8');
  }
  return readFile(resolve(path), 'utf8');
}

async function textOption(
  flags: Record<string, string>,
  directName: string,
  fileName: string,
): Promise<string | undefined> {
  const direct = flags[directName];
  const file = flags[fileName];
  if (direct !== undefined && file !== undefined) {
    err(`--${directName} and --${fileName} are mutually exclusive`);
  }
  if (direct === 'true') err(`--${directName} requires a value`);
  if (file !== undefined) return readText(file, `--${fileName}`);
  return direct;
}

async function readJsonObject(path: string, flagName = '--file'): Promise<Record<string, unknown>> {
  if (!path || path === 'true') err(`${flagName} requires a JSON file path or - for stdin`);
  const text = await readText(path, flagName);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Runtime JSON errors can quote input fragments, including credentials.
    err(`invalid JSON from ${flagName}`, 'Input must be valid JSON.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    err(`${flagName} must contain a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

async function metadataBody(flags: Record<string, string>): Promise<Record<string, unknown>> {
  const body = flags.file ? await readJsonObject(flags.file) : {};
  const description = await textOption(flags, 'description', 'description-file');
  const about = await textOption(flags, 'about', 'about-file');
  if (boolFlag(flags, 'clear-about') && about !== undefined) {
    err('--clear-about cannot be combined with --about or --about-file');
  }
  if (boolFlag(flags, 'clear-website') && flags.website !== undefined) {
    err('--clear-website cannot be combined with --website');
  }
  if (description !== undefined) body.description = description;
  if (about !== undefined) body.aboutMarkdown = about;
  for (const [flagName, fieldName] of [
    ['name', 'name'],
    ['website', 'website'],
    ['logo-url', 'logoUrl'],
    ['category', 'category'],
  ] as const) {
    if (flags[flagName] === 'true') err(`--${flagName} requires a value`);
    if (flags[flagName] !== undefined) body[fieldName] = flags[flagName];
  }
  if (boolFlag(flags, 'clear-about')) body.aboutMarkdown = null;
  if (boolFlag(flags, 'clear-website')) body.website = null;
  applyRateLimitFlags(body, flags);
  if (Object.keys(body).length === 0) {
    err('no provider settings supplied', 'Pass --file or at least one metadata or rate-limit flag.');
  }
  return body;
}

async function writeExclusive(path: string, content: string, force: boolean) {
  const target = resolve(path);
  await mkdir(dirname(target), { recursive: true });
  const handle = await open(target, force ? 'w' : 'wx');
  try {
    await handle.writeFile(content, 'utf8');
  } finally {
    await handle.close();
  }
  return target;
}

export async function provider(args: string[], flags: Record<string, string>) {
  if (flags.help || args.length === 0) {
    console.log(PROVIDER_HELP + "\n" + PROVIDER_ONBOARDING_HELP);
    return;
  }
  const onboardingCommand = ['spec-rules', 'import', 'submit', 'wait'].includes(args[0]);
  const revisionAlias = ['update', 'review'].includes(args[0]) && flags.revision !== undefined;
  const forwarding = flags['forward-caller-identity'];
  if (forwarding !== undefined && (args[0] !== 'version' || args[1] !== 'update')) {
    err('--forward-caller-identity is only supported by provider version update');
  }
  if (flags['logo-file'] !== undefined && args[0] !== 'create') {
    err('--logo-file is only supported by provider create');
  }
  if (onboardingCommand || revisionAlias) return providerOnboarding(args, flags);
  const cfg = getConfig();
  requireApiKey(cfg);
  const apiKey = cfg.apiKey!;
  const [command, ...rest] = args;

  try {
    let result: unknown;
    switch (command) {
      case 'list':
        result = await apiKeyApiRequest(XAPI_API_HOST, apiKey, `${BASE}/services`, { retries: READ_RETRIES });
        break;

      case 'get': {
        const id = required(rest[0], 'xapi-to provider get <service-id>');
        const path = new URL(`https://placeholder${servicePath(id)}`);
        const version = optionalFlag(flags.version, '--version');
        if (version !== undefined) path.searchParams.set('version', version);
        result = await apiKeyApiRequest(XAPI_API_HOST, apiKey, `${path.pathname}${path.search}`, { retries: READ_RETRIES });
        break;
      }

      case 'create': {
        const body = await readJsonObject(required(flags.file, 'xapi-to provider create --file <service.json>'));
        applyRateLimitFlags(body, flags);
        if (flags['logo-file'] !== undefined) {
          const logoFile = requiredFlag(flags['logo-file'], 'xapi-to provider create --file <service.json> --logo-file <path>');
          if ((body.logoUrl !== undefined && body.logoUrl !== null && body.logoUrl !== '') || flags['logo-url'] !== undefined) {
            err('--logo-file conflicts with logoUrl or --logo-url', 'Use either a local LOGO file or an existing URL.');
          }
          body.logoUrl = await uploadProviderLogo(XAPI_API_HOST, apiKey, logoFile);
        }
        result = await apiKeyApiRequest(XAPI_API_HOST, apiKey, `${BASE}/services`, {
          method: 'POST',
          body,
        });
        break;
      }

      case 'update': {
        const id = required(rest[0], 'xapi-to provider update <service-id> [metadata/rate-limit flags]');
        result = await apiKeyApiRequest(XAPI_API_HOST, apiKey, servicePath(id), {
          method: 'PATCH',
          body: await metadataBody(flags),
        });
        break;
      }

      case 'versions': {
        const id = required(rest[0], 'xapi-to provider versions <service-id>');
        result = await apiKeyApiRequest(XAPI_API_HOST, apiKey, servicePath(id, '/version-overview'), { retries: READ_RETRIES });
        break;
      }

      case 'version': {
        if (rest[0] !== 'update') err(`usage: ${VERSION_UPDATE_USAGE}`);
        const id = required(rest[1], VERSION_UPDATE_USAGE);
        const versionId = required(rest[2], VERSION_UPDATE_USAGE);
        const replace = boolFlag(flags, 'replace');

        if (forwarding !== undefined && forwarding !== 'on' && forwarding !== 'off') {
          err('--forward-caller-identity expects on or off');
        }
        if (flags.file === undefined && (replace || forwarding === undefined)) {
          err(replace ? '--replace requires --file' : 'Pass --file or --forward-caller-identity <on|off>');
        }
        const body = flags.file === undefined ? {} : await readJsonObject(flags.file);
        if (forwarding !== undefined) {
          const enabled = forwarding === 'on';
          if (Object.hasOwn(body, 'forwardCallerIdentity') && body.forwardCallerIdentity !== enabled) {
            err('--forward-caller-identity conflicts with forwardCallerIdentity in --file');
          }
          body.forwardCallerIdentity = enabled;
        }
        result = await apiKeyApiRequest(XAPI_API_HOST, apiKey, servicePath(id, `/versions/${encodeURIComponent(versionId)}`), {
          method: replace ? 'PUT' : 'PATCH',
          body,
        });
        break;
      }

      case 'major': {
        if (rest[0] !== 'create') err('usage: xapi-to provider major create <service-id>');
        const id = required(rest[1], 'xapi-to provider major create <service-id>');
        result = await apiKeyApiRequest(XAPI_API_HOST, apiKey, servicePath(id, '/majors'), { method: 'POST' });
        break;
      }

      case 'revision': {
        if (rest[0] !== 'start') err('usage: xapi-to provider revision start <service-id> <major>');
        const id = required(rest[1], 'xapi-to provider revision start <service-id> <major>');
        const major = positiveInt(required(rest[2], 'xapi-to provider revision start <service-id> <major>'), 'major')!;
        result = await apiKeyApiRequest(XAPI_API_HOST, apiKey, servicePath(id, `/majors/${major}/working-revision`), { method: 'POST' });
        break;
      }

      case 'publish': {
        const id = required(rest[0], 'xapi-to provider publish <service-id> <revision-id>');
        const revisionId = required(rest[1], 'xapi-to provider publish <service-id> <revision-id>');
        const changelog = await textOption(flags, 'changelog', 'changelog-file');
        if (changelog !== undefined && changelog.length > 2000) err('changelog is too long', 'Maximum length is 2000 characters.');
        result = await apiKeyApiRequest(XAPI_API_HOST, apiKey, servicePath(id, `/revisions/${encodeURIComponent(revisionId)}/submit`), {
          method: 'POST',
          body: changelog === undefined ? {} : { changelog },
        });
        break;
      }

      case 'rollback': {
        const id = required(rest[0], 'xapi-to provider rollback <service-id> <major> --revision <revision-id>');
        const major = positiveInt(required(rest[1], 'xapi-to provider rollback <service-id> <major> --revision <revision-id>'), 'major')!;
        const revisionId = requiredFlag(flags.revision, 'xapi-to provider rollback <service-id> <major> --revision <revision-id>');
        const reason = await textOption(flags, 'reason', 'reason-file');
        result = await apiKeyApiRequest(XAPI_API_HOST, apiKey, servicePath(id, `/majors/${major}/rollback`), {
          method: 'POST', body: { revisionId, ...(reason !== undefined ? { reason } : {}) },
        });
        break;
      }

      case 'default-major': {
        const id = required(rest[0], 'xapi-to provider default-major <service-id> <major>');
        const major = positiveInt(required(rest[1], 'xapi-to provider default-major <service-id> <major>'), 'major')!;
        result = await apiKeyApiRequest(XAPI_API_HOST, apiKey, servicePath(id, '/default-major'), { method: 'PUT', body: { major } });
        break;
      }

      case 'deprecate':
      case 'restore': {
        const id = required(rest[0], `xapi-to provider ${command} <service-id> <major>`);
        const major = positiveInt(required(rest[1], `xapi-to provider ${command} <service-id> <major>`), 'major')!;
        result = await apiKeyApiRequest(XAPI_API_HOST, apiKey, servicePath(id, `/majors/${major}/deprecated`), {
          method: 'PUT', body: { deprecated: command === 'deprecate' },
        });
        break;
      }

      case 'review': {
        const id = required(rest[0], 'xapi-to provider review <service-id> <revision-id>');
        const revisionId = required(rest[1], 'xapi-to provider review <service-id> <revision-id>');
        result = await apiKeyApiRequest(XAPI_API_HOST, apiKey, servicePath(id, `/revisions/${encodeURIComponent(revisionId)}/review`), { retries: READ_RETRIES });
        break;
      }

      case 'diff': {
        const id = required(rest[0], 'xapi-to provider diff <service-id> <major>');
        const major = positiveInt(required(rest[1], 'xapi-to provider diff <service-id> <major>'), 'major')!;
        result = await apiKeyApiRequest(XAPI_API_HOST, apiKey, servicePath(id, `/majors/${major}/diff-preview`), { retries: READ_RETRIES });
        break;
      }

      case 'metrics': {
        const days = positiveInt(flags.days, 'days', 365);
        const path = new URL(`https://placeholder${rest[0] ? servicePath(rest[0], '/metrics') : `${BASE}/metrics`}`);
        if (days) path.searchParams.set('days', String(days));
        result = await apiKeyApiRequest(XAPI_API_HOST, apiKey, `${path.pathname}${path.search}`, { retries: READ_RETRIES });
        break;
      }

      case 'events': {
        const limit = positiveInt(flags.limit, 'limit', 100);
        const path = new URL('https://placeholder/api/agent/events');
        const after = optionalFlag(flags.after, '--after');
        if (after !== undefined) path.searchParams.set('after', after);
        if (limit) path.searchParams.set('limit', String(limit));
        result = await apiKeyApiRequest(XAPI_API_HOST, apiKey, `${path.pathname}${path.search}`, { retries: READ_RETRIES });
        break;
      }

      case 'timeline': {
        // Review attempts, platform actions and creation for one service, newest first. Page with the previous
        // response's nextBefore + nextBeforeId, passed back unchanged: entries written in one transaction share a timestamp.
        const id = required(rest[0], 'xapi-to provider timeline <service-id> [--limit 50] [--before <at> --before-id <id>]');
        const limit = positiveInt(flags.limit, 'limit', 200);
        const before = optionalFlag(flags.before, '--before');
        const beforeId = optionalFlag(flags['before-id'], '--before-id');
        if (beforeId !== undefined && before === undefined) err('--before-id requires --before', 'Pass both values from the previous page unchanged.');
        const path = new URL(`https://placeholder${servicePath(id, '/lifecycle-events')}`);
        if (limit) path.searchParams.set('limit', String(limit));
        if (before !== undefined) path.searchParams.set('before', before);
        if (beforeId !== undefined) path.searchParams.set('beforeId', beforeId);
        result = await apiKeyApiRequest(XAPI_API_HOST, apiKey, `${path.pathname}${path.search}`, { retries: READ_RETRIES });
        break;
      }

      case 'skill': {
        const subcommand = required(rest[0], 'xapi-to provider skill context|scaffold|link|unlink|fingerprint ...');
        const id = required(rest[1], `xapi-to provider skill ${subcommand} <service-id>`);
        if (subcommand === 'context' || subcommand === 'scaffold') {
          const destination = subcommand === 'scaffold'
            ? requiredFlag(flags.output, 'xapi-to provider skill scaffold <service-id> --output <SKILL.md>')
            : undefined;
          const context = await apiKeyApiRequest<any>(XAPI_API_HOST, apiKey, servicePath(id, '/skill-context'), { retries: READ_RETRIES });
          if (subcommand === 'scaffold') {
            if (!context || typeof context.scaffoldMarkdown !== 'string') throw new Error('skill context response is missing scaffoldMarkdown');
            const savedTo = await writeExclusive(destination!, context.scaffoldMarkdown, boolFlag(flags, 'force'));
            result = { serviceId: id, savedTo, currentFingerprint: context.currentFingerprint };
          } else {
            result = context;
          }
        } else if (subcommand === 'link') {
          const skillId = required(rest[2], 'xapi-to provider skill link <service-id> <skill-id>');
          result = await apiKeyApiRequest(XAPI_API_HOST, apiKey, servicePath(id), { method: 'PATCH', body: { linkedSkillId: skillId } });
        } else if (subcommand === 'unlink') {
          result = await apiKeyApiRequest(XAPI_API_HOST, apiKey, servicePath(id), { method: 'PATCH', body: { linkedSkillId: null } });
        } else if (subcommand === 'fingerprint') {
          const skillVersionId = optionalFlag(flags['skill-version-id'], '--skill-version-id');
          result = await apiKeyApiRequest(XAPI_API_HOST, apiKey, servicePath(id, '/skill-fingerprint'), {
            method: 'PUT',
            body: skillVersionId !== undefined
              ? { skillVersionId }
              : {},
          });
        } else {
          err(`unknown provider skill command: ${subcommand}`, 'Valid commands: context, scaffold, link, unlink, fingerprint.');
        }
        break;
      }

      case 'delete': {
        const id = required(rest[0], 'xapi-to provider delete <service-id> --confirm <service-name-or-id>');
        const confirm = requiredFlag(flags.confirm, 'xapi-to provider delete <service-id> --confirm <service-name-or-id>');
        result = await apiKeyApiRequest(XAPI_API_HOST, apiKey, servicePath(id), { method: 'DELETE', body: { confirm } });
        break;
      }

      default:
        err(`unknown provider command: ${command}`, 'Run "xapi-to provider --help".');
    }

    output(redactProvider(result, [apiKey]), flags.format as any);
  } catch (error: any) {
    reportApiKeyAccessError(error, 'provider request failed');
    // Provider error bodies can echo submitted configuration or credentials.
    // Preserve local errors, but never print an HTTP response body verbatim.
    const message = error instanceof HttpError
      ? defaultMajorConflict(error) ?? legacyFieldNotice(error) ?? `HTTP ${error.status}`
      : String(redactProvider(error instanceof Error ? error.message : 'Unknown error', [apiKey]));
    err('provider request failed', message);
  }
}

// Deprecating the default major while another major is live is refused (409).
// The body is a fixed server message plus major labels, so it is safe to show.
function defaultMajorConflict(error: HttpError): string | undefined {
  const body = error.responseBody as { code?: unknown; liveMajors?: unknown } | undefined;
  if (error.status !== 409 || body?.code !== 'DEFAULT_MAJOR_HAS_LIVE_MAJORS') return undefined;
  const live = Array.isArray(body.liveMajors)
    ? body.liveMajors.filter((v): v is string => typeof v === 'string' && /^v\d+$/.test(v))
    : [];
  const target = live.length === 1 ? live[0].slice(1) : '<other-major>';
  return `HTTP 409: other majors are still live (${live.join(', ') || 'unknown'}). ` +
    `Switch the default first: ${cliCommand(`provider default-major <service-id> ${target}`)}, then deprecate.`;
}
