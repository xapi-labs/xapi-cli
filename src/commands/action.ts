/**
 * Top-level action commands: list, search, categories, services, get, get-batch, call
 * Unified interface for all actions (capabilities + APIs).
 * Use --source capability|api to filter by source type.
 */

import { getConfig, requireApiKey, XAPI_ACTION_HOST } from '../config.ts';
import * as client from '../client.ts';
import { output, err, errAfterFlush, getFormat } from '../format.ts';
import { generateCode, buildDefaultInput, resolveTarget } from '../codegen.ts';
import { actionErrorDetail, isActionFailure, redactActionFailure } from '../action-error.ts';

const VALID_SOURCES = ['capability', 'api'];
const VALID_SEARCH_SORTS = ['default', 'relevance', 'price'] as const;
type SearchSort = (typeof VALID_SEARCH_SORTS)[number];

// ── Subcommand help texts ────────────────────────────────────────────────────

const PREVIEW_FLAG = `  --preview                 Include your own or your direct Agents' PREVIEW services
                            Enable with true, 1 or yes. Disable with false, 0 or no.
                            Use the parent's key for its Agents. They share the creator quota.
                            No sibling or reverse access. Upstream charges may apply.
                            This flag does not pin a revision. Live calls can still cost money.`;

const LIST_HELP = `xapi-to list - List all actions

USAGE
  xapi-to list [flags]

FLAGS
  --source capability|api   Filter by source type
  --category <name>         Filter by category: id, alias or name, any case
  --service-id <id>         Filter by service
  --page N                  Page number (default: 1)
  --page-size N             Results per page
${PREVIEW_FLAG}
  --format json|pretty|table  Output format

EXAMPLES
  xapi-to list
  xapi-to list --source api --format table
  xapi-to list --category social --page 2
`;

const SEARCH_HELP = `xapi-to search - Search actions by keyword

USAGE
  xapi-to search <query> [flags]

FLAGS
  --source capability|api   Filter by source type
  --category <name>         Filter by category: id, alias or name, any case
  --page N                  Page number (default: 1)
  --page-size N             Results per page
  --sort default|relevance|price
                            Recommended (default), strongest match, or lowest
                            comparable price after exact-id/local-match guards
  --include-all-versions    Include active non-default major versions
${PREVIEW_FLAG}
  --format json|pretty|table  Output format

EXAMPLES
  xapi-to search twitter
  xapi-to search "tweet detail" --source api
  xapi-to search "tweet detail" --sort relevance
  xapi-to search weather --sort price
  xapi-to search weather --category weather --format table
  xapi-to search twitter --include-all-versions
`;

const CATEGORIES_HELP = `xapi-to categories - List action categories

USAGE
  xapi-to categories [flags]

FLAGS
  --source capability|api   Filter by source type
${PREVIEW_FLAG}
  --format json|pretty|table  Output format
`;

const SERVICES_HELP = `xapi-to services - List services

USAGE
  xapi-to services [flags]

FLAGS
  --category <name>         Filter by category: id, alias or name, any case
  --page N                  Page number
  --page-size N             Results per page
${PREVIEW_FLAG}
  --format json|pretty|table  Output format
`;

const GET_BATCH_HELP = `xapi-to get-batch - Get multiple action schemas

USAGE
  xapi-to get-batch <id> [id ...] [flags]

FLAGS
${PREVIEW_FLAG}
  --format json|pretty|table  Output format

EXAMPLES
  xapi-to get-batch twitter.tweet_detail crypto.token.price
`;

const CODE_CREDENTIALS = `Standalone code reads XAPI_KEY at runtime. Unset XAPI_PROFILE in that process.
Use --profile <name> when generating to check the key fingerprint at runtime.
Regenerate after rotating the key. Never paste the key into source code.`;

const GET_HELP = `xapi-to get - Get action schema

USAGE
  xapi-to get <id> [flags]

FLAGS
  --method GET|POST|...     Filter by HTTP method
  --code <target>           Generate code snippet instead of showing schema
${PREVIEW_FLAG}
  --format json|pretty|table  Output format

${CODE_CREDENTIALS}

CODE TARGETS
  curl                      cURL command
  py, python                Python (requests)
  python.requests           Python with requests
  py.requests               alias for python.requests
  python.httpx              Python with httpx
  py.httpx                  alias for python.httpx
  js, javascript            JavaScript (fetch)
  javascript.fetch          JavaScript with fetch
  js.fetch                  alias for javascript.fetch
  javascript.axios          JavaScript with axios
  js.axios                  alias for javascript.axios
  ts, typescript            TypeScript (fetch)
  typescript.fetch          TypeScript with fetch
  ts.fetch                  alias for typescript.fetch
  go                        Go (net/http)

EXAMPLES
  xapi-to get twitter.tweet_detail
  xapi-to get twitter.tweet_detail --method POST
  xapi-to get twitter.tweet_detail --code curl
  xapi-to get twitter.tweet_detail --code python.httpx --format pretty
`;

const CALL_HELP = `xapi-to call - Execute an action

USAGE
  xapi-to call <id> --input '{"key":"val"}' [flags]

FLAGS
  --input <json>            Input payload as JSON (required for execution)
  --method GET|POST|...     Override HTTP method
  --output <path>           Save a raw binary response to a new file
  --output-json <path>      Save the full JSON response to a new private file
  --stream                  Forward the action's HTTP SSE response unchanged
${PREVIEW_FLAG}
  --code <target>           Generate code snippet instead of executing
  --format json|pretty|table  Output format

${CODE_CREDENTIALS}

PREVIEW BILLING
  For each billing.request_ids entry, use the calling key with
  xapi-to usage wait <request-id>. Check actualCostUsd for the final charge.
  A zero cost does not prove a preview. Check the calling key's console logs.
  To select a revision, use Agents → Services → Service preview where available.

CODE TARGETS
  curl                      cURL command
  py, python                Python (requests)
  python.requests           Python with requests
  py.requests               alias for python.requests
  python.httpx              Python with httpx
  py.httpx                  alias for python.httpx
  js, javascript            JavaScript (fetch)
  javascript.fetch          JavaScript with fetch
  js.fetch                  alias for javascript.fetch
  javascript.axios          JavaScript with axios
  js.axios                  alias for javascript.axios
  ts, typescript            TypeScript (fetch)
  typescript.fetch          TypeScript with fetch
  ts.fetch                  alias for typescript.fetch
  go                        Go (net/http)

EXAMPLES
  xapi-to call twitter.tweet_detail --input '{"tweet_id":"1234567890"}'
  xapi-to call openrouter.audio_speech --input '{"body":{"input":"Hello"}}' --output speech.mp3
  xapi-to call ai.text.chat.fast --input '{"messages":[{"role":"user","content":"Hello"}]}' --stream
  xapi-to call twitter.tweet_detail --input '{"tweet_id":"123"}' --code py
  xapi-to call twitter.tweet_detail --input '{"tweet_id":"123"}' --code curl --format pretty
`;

/** Print subcommand help and exit if --help flag is set */
function showHelpIfRequested(flags: Record<string, string>, helpText: string): void {
  if (flags.help) {
    console.log(helpText);
    process.exit(0);
  }
}

/** Validate --code flag: check for bare flag and unknown target (fail fast before I/O) */
function validateCodeFlag(flags: Record<string, string>): void {
  if (flags.code === 'true') {
    err('--code requires a target language, e.g. --code curl, --code py, --code js');
  }
  resolveTarget(flags.code);
}

/** Output code snippet respecting --format */
function outputCode(result: { lang: string; lib: string; code: string }, flags: Record<string, string>) {
  const fmt = flags.format || getFormat();
  if (fmt === 'json') {
    output({ language: result.lang, library: result.lib, code: result.code }, 'json');
  } else {
    console.log(result.code);
  }
}

/** Validate and return source filter from --source flag */
function getSource(flags: Record<string, string>): string | undefined {
  if (!flags.source) return undefined;
  if (!VALID_SOURCES.includes(flags.source)) {
    err(`invalid --source value: "${flags.source}". Must be "capability" or "api".`);
  }
  return flags.source;
}

function getSearchSort(flags: Record<string, string>): SearchSort | undefined {
  const value = flags.sort;
  if (value === undefined) return undefined;
  if (value === 'true') {
    err('--sort requires a value: default, relevance, or price');
  }
  if (!VALID_SEARCH_SORTS.includes(value as SearchSort)) {
    err(`invalid --sort value: "${value}". Must be default, relevance, or price.`);
  }
  return value as SearchSort;
}

function positiveIntegerFlag(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value) || Number(value) < 1) {
    err(`${name} must be a positive integer`);
  }
  return Number(value);
}

/** --preview: also show/allow eligible PREVIEW services (formerly SANDBOX). */
function previewFlag(flags: Record<string, string>): true | undefined {
  switch (flags.preview) {
    case undefined: case 'false': case '0': case 'no': return undefined;
    case 'true': case '1': case 'yes': return true;
    default: err('Invalid --preview value', 'Use --preview, true/1/yes or false/0/no.');
  }
}

/** Client options that carry include_preview in POST bodies when --preview is given. */
function withPreview<T extends client.ClientOptions>(cfg: T, flags: Record<string, string>): T {
  return previewFlag(flags) ? { ...cfg, includePreview: true } : cfg;
}

function httpMethodFlag(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (value === 'true' || !/^[A-Za-z]+$/.test(value)) {
    err('--method requires an HTTP method, e.g. --method POST');
  }
  return value.toUpperCase();
}

export async function actionList(args: string[], flags: Record<string, string>) {
  showHelpIfRequested(flags, LIST_HELP);
  const cfg = getConfig();
  const fmt = flags.format || getFormat();
  try {
    const res = await client.actionList(cfg, {
      source: getSource(flags),
      page: positiveIntegerFlag(flags.page, '--page'),
      page_size: positiveIntegerFlag(flags['page-size'], '--page-size'),
      category: flags.category,
      service_id: flags['service-id'],
      include_preview: previewFlag(flags),
    });
    const actions = (res.actions || []) as any[];
    if (fmt === 'table') {
      output(actions.map(actionTableRow), 'table');
    } else {
      output(res, flags.format as any);
    }
  } catch (e: any) {
    err('list failed', e.message);
  }
}

const percent = (rate: unknown) =>
  typeof rate === 'number' ? `${(rate * 100).toFixed(1)}%` : '';

/** One table row per action: what it is, what it costs, how its service has done. */
function actionTableRow(a: any) {
  return {
    id: a.id,
    service: a.service?.name ?? (a.source === 'capability' ? 'built-in' : ''),
    method: a.method ?? '',
    category: a.meta?.category ?? '',
    price: a.meta?.pricing?.comparable ? a.meta.pricing.listed_price : '',
    pricing: a.meta?.pricing?.billing_type ?? '',
    // Service-level, last 30 days; empty means no data, not zero.
    p50_ms: a.stats?.p50_ms ?? '',
    success_30d: percent(a.stats?.upstream_success_rate),
    calls_30d: a.stats?.calls ?? '',
  };
}

export async function actionSearch(args: string[], flags: Record<string, string>) {
  showHelpIfRequested(flags, SEARCH_HELP);
  const query = args[0];
  if (!query) err('usage: xapi-to search <query>');
  const requestedSort = getSearchSort(flags);
  const cfg = getConfig();
  const fmt = flags.format || getFormat();
  try {
    const res = await client.actionSearch(query, cfg, {
      source: getSource(flags),
      category: flags.category,
      page: positiveIntegerFlag(flags.page, '--page'),
      page_size: positiveIntegerFlag(flags['page-size'], '--page-size'),
      // Backward-compatible aliases from the original feature branch.
      include_all_versions: ['include-all-versions', 'all-versions', 'include-history']
        .some((name) => flags[name] === 'true'),
      include_preview: previewFlag(flags),
      sort: requestedSort,
    });
    if (requestedSort && res.sort !== requestedSort) {
      throw new Error(
        res.sort
          ? `backend applied sort "${res.sort}" instead of requested "${requestedSort}"`
          : 'backend does not support search sorting yet; deploy the updated backend before using --sort',
      );
    }
    const results = (res.results || []) as any[];
    if (fmt === 'table') {
      output(results.map(actionTableRow), 'table');
    } else {
      output(res, flags.format as any);
    }
  } catch (e: any) {
    err('search failed', e.message);
  }
}

export async function actionCategories(args: string[], flags: Record<string, string>) {
  showHelpIfRequested(flags, CATEGORIES_HELP);
  const cfg = getConfig();
  const fmt = flags.format || getFormat();
  try {
    const res = await client.actionCategories(cfg, { source: getSource(flags), include_preview: previewFlag(flags) });
    if (fmt === 'table') {
      output(res.categories.map(c => ({ category: c })), 'table');
    } else {
      output(res, flags.format as any);
    }
  } catch (e: any) {
    err('categories failed', e.message);
  }
}

export async function actionServices(args: string[], flags: Record<string, string>) {
  showHelpIfRequested(flags, SERVICES_HELP);
  const cfg = getConfig();
  const fmt = flags.format || getFormat();
  try {
    const res = await client.actionServices(cfg, {
      page: positiveIntegerFlag(flags.page, '--page'),
      page_size: positiveIntegerFlag(flags['page-size'], '--page-size'),
      category: flags.category,
      include_preview: previewFlag(flags),
    });
    const services = (res.services || []) as any[];
    if (fmt === 'table') {
      output(services.map((s: any) => ({
        id: s.id,
        name: s.name ?? '',
        category: s.category ?? '',
        source: s.source ?? '',
        endpoints: s.endpointCount ?? '',
        status: s.status ?? '',
      })), 'table');
    } else {
      output(res, flags.format as any);
    }
  } catch (e: any) {
    err('services failed', e.message);
  }
}

export async function actionGet(args: string[], flags: Record<string, string>) {
  showHelpIfRequested(flags, GET_HELP);
  const id = args[0];
  if (!id) err('usage: xapi-to get <id> [--method GET|POST|DELETE|...]');
  if (flags.code) validateCodeFlag(flags);
  const methodFilter = httpMethodFlag(flags.method);
  const cfg = getConfig();
  try {
    const res = await client.actionGet(id, withPreview(cfg, flags));
    const actions = Array.isArray(res) ? res : [res];
    const filtered = methodFilter
      ? actions.filter((a: any) => a.method?.toUpperCase() === methodFilter)
      : actions;
    if (filtered.length === 0) {
      err(`no endpoint found for method "${methodFilter}" in action "${id}"`);
    }

    if (flags.code) {
      if (filtered.length > 1) {
        process.stderr.write(
          `Warning: action "${id}" has ${filtered.length} endpoints; using method "${(filtered[0] as any).method}". Use --method to select a specific one.\n`,
        );
      }
      const action = filtered[0] as any;
      const { method: _schemaMethod, ...cleanCodeInput } = buildDefaultInput(action.input ?? {});
      const result = generateCode(flags.code, { actionId: id, input: cleanCodeInput, actionHost: cfg.actionHost, method: action.method, includePreview: previewFlag(flags) });
      outputCode(result, flags);
      return;
    }

    output(filtered.length === 1 ? filtered[0] : filtered, flags.format as any);
  } catch (e: any) {
    err('get failed', e.message);
  }
}

export async function actionBatchGet(args: string[], flags: Record<string, string>) {
  showHelpIfRequested(flags, GET_BATCH_HELP);
  if (args.length === 0) err('usage: xapi-to get-batch <id> [id ...]');
  if (args.length > 100) err('get-batch accepts at most 100 action IDs');
  const cfg = getConfig();
  try {
    const res = await client.actionBatch(args, withPreview(cfg, flags));
    output(res, flags.format as any);
  } catch (e: any) {
    err('get-batch failed', e.message);
  }
}

export async function actionCall(args: string[], flags: Record<string, string>) {
  showHelpIfRequested(flags, CALL_HELP);
  const id = args[0];
  if (!id) err('usage: xapi-to call <id> --input \'{"key":"val"}\'');
  if (flags.code) validateCodeFlag(flags);
  if (flags.output === 'true') err('--output requires a file path');
  const jsonPath = flags['output-json'];
  if (jsonPath !== undefined && (!jsonPath.trim() || jsonPath === 'true' || jsonPath === '-')) {
    err('--output-json requires a file path, not stdout');
  }
  const stream = flags.stream === 'true' || flags.stream === '1' || flags.stream === 'yes';
  if (flags.code && flags.output) {
    err('--output cannot be combined with --code');
  }
  if (stream && flags.output) err('--stream cannot be combined with --output');
  if (stream && flags.code) err('--stream cannot be combined with --code');
  if (jsonPath !== undefined && (flags.output !== undefined || stream || flags.code !== undefined)) {
    err('--output-json cannot be combined with --output, --stream or --code');
  }
  let input: Record<string, unknown> = {};
  if (flags.input) {
    try {
      input = JSON.parse(flags.input);
    } catch {
      err('--input must be valid JSON');
    }
    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
      err('--input must be a JSON object');
    }
  }
  // method 作为独立参数传递，兼容 input 内的 method
  const { method: inputMethod, ...cleanInput } = input;
  const method = httpMethodFlag(flags.method)
    || (typeof inputMethod === 'string' ? inputMethod.toUpperCase() : undefined);

  if (flags.code) {
    const result = generateCode(flags.code, { actionId: id, input: cleanInput, actionHost: XAPI_ACTION_HOST, method, includePreview: previewFlag(flags) });
    outputCode(result, flags);
    return;
  }

  const cfg = getConfig();
  requireApiKey(cfg);
  const callCfg = withPreview(cfg, flags);
  let res: unknown;
  try {
    if (jsonPath !== undefined) {
      const saved = await client.actionSaveJson(id, cleanInput, callCfg, jsonPath, method);
      output({ success: true, ...saved }, flags.format as any);
      return;
    }
    if (stream) {
      await client.actionStream(id, cleanInput, callCfg, method);
      return;
    }
    if (flags.output) {
      const result = await client.actionDownload(
        id,
        cleanInput,
        callCfg,
        flags.output,
        method,
      );
      output(
        {
          success: true,
          output: result.output,
          bytes: result.bytes,
          status: result.status,
          content_type: result.contentType,
          content_disposition: result.contentDisposition,
        },
        flags.format as any,
      );
      return;
    }
    res = await client.actionCall(id, cleanInput, callCfg, method);
  } catch (e: any) {
    if (e instanceof client.BusinessResponseError) output(redactActionFailure(e.responseBody, cfg.apiKey), flags.format as any);
    await errAfterFlush('call failed', actionErrorDetail(e, cfg.apiKey));
  }
  output(isActionFailure(res) ? redactActionFailure(res, cfg.apiKey) : res, flags.format as any);
  if (isActionFailure(res)) await errAfterFlush('call failed', actionErrorDetail(undefined, cfg.apiKey, res));
}
