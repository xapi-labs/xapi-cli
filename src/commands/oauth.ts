/**
 * oauth commands: bind, status, unbind
 *
 * Flow for `xapi-to oauth bind [--provider twitter]`:
 *  1. Login with current API key → get JWT
 *  2. List API keys → find the one matching the current key preview
 *  3. If OAuth is disabled, guide the user to enable it in the console
 *  4. List OAuth providers → find the requested provider
 *  5. Interactive scope selection (TTY) or --scopes flag
 *  6. POST /oauth/authorize → get authorizationUrl
 *  7. Open browser (macOS/Linux/Windows) and poll for binding completion
 *
 * `xapi-to oauth status`: list current OAuth bindings for the API key
 * `xapi-to oauth unbind <binding-id>`: delete an OAuth binding
 */

import { spawnSync } from 'child_process';
import { XAPI_API_HOST, cliCommand, getConfig, requireApiKey } from '../config.ts';
import { sessionToken } from '../session.ts';
import {
  HttpError,
  listKeys,
  listOAuthProviders,
  initiateOAuth,
  listOAuthBindings,
  deleteOAuthBinding,
  isRetryableRequestError,
} from '../client.ts';
import type { OAuthProvider, ScopeDefinition } from '../client.ts';
import { output, err } from '../format.ts';

/** Try to open a URL in the default browser. Silent on failure. */
function openBrowser(url: string): void {
  const cmd = process.platform === 'win32' ? 'rundll32.exe'
    : process.platform === 'darwin' ? 'open'
    : 'xdg-open';
  const args = process.platform === 'win32'
    ? ['url.dll,FileProtocolHandler', url]
    : [url];
  try {
    spawnSync(cmd, args, { stdio: 'ignore' });
  } catch {
    // ignore — user can open manually
  }
}

/**
 * Poll bindings until one for (apiKeyId, providerId) appears.
 * Shows a live countdown in TTY mode.
 * Returns the matched binding or null on timeout.
 */
type OAuthBindingSnapshot = {
  id: string;
  apiKeyId: string;
  providerId: string;
  providerAccountName: string | null;
  createdAt?: string;
  updatedAt?: string;
};

function bindingChangedAfter(
  binding: OAuthBindingSnapshot,
  startedAtMs: number,
  existingBindingIds: Set<string>,
): boolean {
  const changedAt = Date.parse(binding.updatedAt || binding.createdAt || '');
  if (!Number.isFinite(changedAt)) return !existingBindingIds.has(binding.id);
  return changedAt >= startedAtMs;
}

const POLL_DEADLINE = Symbol('oauth poll deadline');

/** Wait for an interval without sleeping past the polling deadline. */
function waitForPollInterval(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(false);
      return;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    const onAbort = () => {
      if (timer !== undefined) clearTimeout(timer);
      cleanup();
      resolve(false);
    };

    timer = setTimeout(() => {
      cleanup();
      resolve(true);
    }, Math.max(0, ms));
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}

/** Resolve when an operation finishes or when the poll deadline aborts it. */
function resolveOnPollAbort<T>(
  operation: Promise<T>,
  signal: AbortSignal,
): Promise<T | typeof POLL_DEADLINE> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(POLL_DEADLINE);
    };
    const resolveOperation = (value: T) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const rejectOperation = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    signal.addEventListener('abort', onAbort, { once: true });
    operation.then(resolveOperation, rejectOperation);
    if (signal.aborted) {
      onAbort();
      return;
    }
  });
}

export async function pollForBinding(
  apiKeyId: string,
  providerId: string,
  readBindings: (signal: AbortSignal) => ReturnType<typeof listOAuthBindings>,
  startedAt: Date,
  existingBindingIds: Set<string> = new Set(),
  timeoutMs = 5 * 60 * 1000,
  intervalMs = 3000,
): Promise<OAuthBindingSnapshot | null> {
  const deadline = Date.now() + timeoutMs;
  const isTTY = process.stdout.isTTY;
  const startedAtMs = startedAt.getTime() - 5000;
  const controller = new AbortController();
  const deadlineTimer = setTimeout(
    () => controller.abort(),
    Math.max(0, deadline - Date.now()),
  );

  try {
    while (Date.now() < deadline) {
      const remaining = deadline - Date.now();
      const intervalElapsed = await waitForPollInterval(
        Math.min(Math.max(0, intervalMs), remaining),
        controller.signal,
      );
      if (!intervalElapsed || Date.now() >= deadline || controller.signal.aborted) break;

      try {
        const bindings = await resolveOnPollAbort(
          readBindings(controller.signal),
          controller.signal,
        );
        if (bindings === POLL_DEADLINE || Date.now() >= deadline) break;

        const match = Array.isArray(bindings)
          ? bindings.find((b) =>
              b.apiKeyId === apiKeyId &&
              b.providerId === providerId &&
              bindingChangedAfter(b, startedAtMs, existingBindingIds)
            )
          : null;
        if (match) return match;
      } catch (e) {
        if (controller.signal.aborted || Date.now() >= deadline) break;
        if (!isRetryableRequestError(e)) throw e;
        // Transient errors are retried until the deadline.
      }

      if (isTTY) {
        const remaining = Math.ceil((deadline - Date.now()) / 1000);
        process.stdout.write(`\r  Waiting for authorization... (${remaining}s remaining)  `);
      }
    }
  } finally {
    clearTimeout(deadlineTimer);
    controller.abort();
  }

  if (process.stdout.isTTY) process.stdout.write('\n');
  return null;
}

// ── Helpers ────────────────────────────────────────────────────────────────────

// Only retry reads. An authorization or deletion may already have taken effect.
async function oauthSession(apiKey: string) {
  let token = await sessionToken(apiKey, XAPI_API_HOST);
  let refreshed = false;
  return {
    get token() { return token; },
    async read<T>(request: (token: string) => Promise<T>): Promise<T> {
      try { return await request(token); }
      catch (error) {
        if (refreshed || !(error instanceof HttpError) || error.status !== 401) throw error;
        refreshed = true;
        token = await sessionToken(apiKey, XAPI_API_HOST, token);
        return request(token);
      }
    },
  };
}

/**
 * Find the API key record that corresponds to the current plaintext API key.
 * Matches the exact backend preview (prefix + masked middle + suffix).
 */
function findCurrentKeyRecord(
  plaintextKey: string,
  keys: Awaited<ReturnType<typeof listKeys>>,
) {
  if (!Array.isArray(keys) || keys.length === 0) {
    throw new Error('No API keys found for this account');
  }
  const prefix = plaintextKey.substring(0, 7);
  const suffix = plaintextKey.slice(-4);
  const expectedPreview = `${prefix}****${suffix}`;
  const matches = keys.filter(k => k.keyPreview === expectedPreview);
  if (matches.length > 1) {
    throw new Error('Multiple API keys have the same preview. Binding stopped. Select the intended key in the xAPI Console.');
  }
  if (matches.length === 1) return matches[0];
  // Preserve compatibility with a sole legacy record that did not use the
  // prefix****suffix preview format. Never fall back from a mismatched modern
  // preview, which could select the wrong key.
  if (keys.length === 1 && !keys[0].keyPreview.includes('****')) return keys[0];
  throw new Error(
    `Current API key was not found in your account keys. Check "${cliCommand('config show')}" before binding OAuth.`,
  );
}

/**
 * Build the scope definitions list. If the provider has scopeDefinitions, use
 * them directly. Otherwise, synthesize from defaultScopes (each scope becomes
 * an optional toggle, matching the frontend fallback).
 */
function resolveScopeDefs(provider: OAuthProvider): ScopeDefinition[] {
  if (Array.isArray(provider.scopeDefinitions) && provider.scopeDefinitions.length > 0) {
    return provider.scopeDefinitions;
  }
  const raw = (provider.defaultScopes || '').split(/[\s,]+/).filter(Boolean);
  return raw.map((s) => ({
    scope: s,
    label: s,
    description: '',
    required: false,
    category: '',
  }));
}

/**
 * Interactive scope selection using arrow keys + space.
 *
 *   ↑/↓  navigate    space  toggle    a  select all    n  deselect all    enter  confirm
 *
 * Required scopes are shown but locked. Optional scopes default to selected.
 * Uses save/restore cursor position for clean in-place re-rendering.
 */
async function selectScopesInteractive(provider: OAuthProvider): Promise<string> {
  const defs = resolveScopeDefs(provider);
  if (defs.length === 0) return '';

  const required = defs.filter((d) => d.required);
  const optional = defs.filter((d) => !d.required);
  const selected = new Set(defs.map((d) => d.scope));

  if (optional.length === 0) {
    return required.map((d) => d.scope).join(' ');
  }

  const out = process.stderr;
  let cursor = 0;
  const hint = '  ↑↓ navigate · space toggle · a all · n none · enter confirm';

  const buildFrame = (): string => {
    const lines: string[] = [];
    for (const d of required) {
      const desc = d.description ? ` — ${d.description}` : '';
      lines.push(`    \x1b[2m[*] ${d.label}${desc} (required)\x1b[0m`);
    }
    for (let i = 0; i < optional.length; i++) {
      const d = optional[i];
      const ptr = cursor === i ? ' \x1b[36m❯\x1b[0m' : '  ';
      const chk = selected.has(d.scope) ? '\x1b[32m✔\x1b[0m' : ' ';
      const desc = d.description ? ` \x1b[2m— ${d.description}\x1b[0m` : '';
      lines.push(`  ${ptr} [${chk}] ${d.label}${desc}`);
    }
    lines.push(`\x1b[2m${hint}\x1b[0m`);
    return lines.join('\n');
  };

  // Initial render: print header, save cursor, draw frame
  out.write('\n  Scopes:\n');
  out.write('\x1b[s');       // save cursor position
  out.write('\x1b[?25l');    // hide cursor
  out.write(buildFrame());

  const redraw = () => {
    out.write('\x1b[u');     // restore to saved position
    out.write('\x1b[J');     // clear from cursor to end of screen
    out.write(buildFrame());
  };

  return new Promise((resolve) => {
    const { stdin } = process;
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();

    const finish = (result: string) => {
      stdin.removeListener('data', onData);
      stdin.setRawMode(wasRaw ?? false);
      stdin.pause();
      out.write('\x1b[?25h'); // show cursor
      out.write('\n');
      resolve(result);
    };

    const onData = (buf: Buffer) => {
      const key = buf.toString();

      if (key === '\r' || key === '\n') {
        finish(Array.from(selected).join(' '));
        return;
      }
      if (key === '\x03') {
        finish('');
        process.exit(130);
      }

      if (key === '\x1b[A' || key === 'k') {
        cursor = (cursor - 1 + optional.length) % optional.length;
      } else if (key === '\x1b[B' || key === 'j') {
        cursor = (cursor + 1) % optional.length;
      } else if (key === ' ') {
        const scope = optional[cursor].scope;
        if (selected.has(scope)) selected.delete(scope);
        else selected.add(scope);
      } else if (key === 'a') {
        for (const d of optional) selected.add(d.scope);
      } else if (key === 'n') {
        for (const d of optional) selected.delete(d.scope);
      } else {
        return;
      }

      redraw();
    };

    stdin.on('data', onData);
  });
}

// ── Help text ──────────────────────────────────────────────────────────────────

export const OAUTH_HELP = `xapi-to oauth - Manage OAuth bindings

USAGE
  xapi-to oauth <command> [flags]

COMMANDS
  bind [--provider <name>]   Bind an OAuth account to your API key
  status                     List current OAuth bindings
  unbind <binding-id>        Remove an OAuth binding
  providers                  List available OAuth providers

If OAuth is disabled for the current key, sign in to the xAPI Console and
enable OAuth for that key under API Keys > Limits and access. Then retry bind.

FLAGS
  --provider <name>          OAuth provider (default: twitter)
  --scopes <scopes>          Space-separated scopes (skips interactive selection)
  --format json|pretty|table   Output format

EXAMPLES
  xapi-to oauth bind
  xapi-to oauth bind --provider twitter
  xapi-to oauth providers                    # inspect current default scopes
  xapi-to oauth bind --scopes "<scope list>"  # override only when needed
  xapi-to oauth status
  xapi-to oauth status --format pretty
  xapi-to oauth unbind abc123
  xapi-to oauth providers
`;

// ── Commands ───────────────────────────────────────────────────────────────────

/**
 * xapi-to oauth bind [--provider twitter] [--scopes "..."]
 *
 * Initiates OAuth binding for the current API key.
 * In TTY mode, shows interactive scope selection then opens the browser.
 * In non-TTY mode, outputs the authorization URL as JSON.
 */
export async function oauthBind(args: string[], flags: Record<string, string>) {
  if (flags.provider === 'true') {
    err('--provider requires a provider name, e.g. --provider twitter');
  }
  if (flags.scopes === 'true') {
    err('--scopes requires a space-separated scope list');
  }
  const cfg = getConfig();
  requireApiKey(cfg);
  const apiKey = cfg.apiKey!;
  const providerName = (flags.provider || 'twitter').toLowerCase();

  try {
    // 1. Login to get JWT
    const session = await oauthSession(apiKey);

    // 2. Find the API key record
    const keys = await session.read(token => listKeys(token, XAPI_API_HOST));
    const keyRecord = findCurrentKeyRecord(apiKey, keys);

    // Enabling OAuth on an existing key requires a full console login.
    if (!keyRecord.oauthEnabled) {
      const consoleLocation = XAPI_API_HOST === 'api.xapi.to'
        ? 'https://www.xapi.to/console?page=keys'
        : 'the xAPI Console for ' + XAPI_API_HOST;
      throw new Error(
        'OAuth is disabled for this API key. Sign in to ' + consoleLocation + ', ' +
        'open this key under API Keys > Limits and access, and choose Enable OAuth. ' +
        `Enter the original key in the console. Verify "${cliCommand('config show')}" and repeat the original bind command with the same provider and scopes.`,
      );
    }

    // 4. Find the requested OAuth provider
    const providers = await listOAuthProviders(XAPI_API_HOST);
    if (!Array.isArray(providers) || providers.length === 0) {
      throw new Error('No OAuth providers available');
    }
    const provider = providers.find(
      (p) =>
        p.type.toLowerCase() === providerName ||
        p.name.toLowerCase().includes(providerName),
    );
    if (!provider) {
      const available = providers.map((p) => p.type).join(', ');
      throw new Error(
        `Provider "${providerName}" not found. Available: ${available}`,
      );
    }

    // 5. Resolve scopes
    let scopes: string | undefined;
    let headerPrinted = false;
    const isTTY = Boolean(
      process.stdout.isTTY &&
      process.stdin.isTTY &&
      typeof process.stdin.setRawMode === 'function',
    );

    if (flags.scopes) {
      scopes = flags.scopes;
    } else if (isTTY) {
      const defs = resolveScopeDefs(provider);
      if (defs.length > 0) {
        console.error(`\n  Provider : ${provider.name}`);
        console.error(`  API Key  : ${keyRecord.keyPreview}`);
        headerPrinted = true;
        scopes = await selectScopesInteractive(provider) || undefined;
      }
    }

    const existingBindingIds = new Set<string>();
    if (isTTY) {
      try {
        const existingBindings = await session.read(token => listOAuthBindings(token, XAPI_API_HOST));
        if (Array.isArray(existingBindings)) {
          for (const binding of existingBindings) {
            if (binding.apiKeyId === keyRecord.id && binding.providerId === provider.id) {
              existingBindingIds.add(binding.id);
            }
          }
        }
      } catch (error) {
        if (!isRetryableRequestError(error)) throw error;
        // Polling below still uses authorizationStartedAt to avoid accepting old bindings.
      }
    }

    // 6. Initiate OAuth authorization
    const authorizationStartedAt = new Date();
    const result = await initiateOAuth(keyRecord.id, provider.id, session.token, XAPI_API_HOST, scopes);
    const { authorizationUrl } = result;
    let authorizationTarget: URL;
    try {
      authorizationTarget = new URL(authorizationUrl);
    } catch {
      throw new Error('OAuth provider returned an invalid authorization URL');
    }
    const localHttp = authorizationTarget.protocol === 'http:'
      && ['localhost', '127.0.0.1', '::1'].includes(authorizationTarget.hostname);
    if (authorizationTarget.protocol !== 'https:' && !localHttp) {
      throw new Error(`OAuth provider returned an unsupported authorization URL protocol: ${authorizationTarget.protocol}`);
    }

    if (isTTY) {
      // Interactive mode: open browser + poll
      if (!headerPrinted) {
        console.error(`\n  Provider : ${provider.name}`);
        console.error(`  API Key  : ${keyRecord.keyPreview}`);
      }
      if (scopes) {
        console.error(`  Scopes   : ${scopes}`);
      }
      console.error(`\n  Authorization URL:\n  ${authorizationUrl}\n`);
      console.error('  Opening browser...');
      openBrowser(authorizationUrl);
      console.error('  Waiting for you to complete authorization in the browser...\n');

      const binding = await pollForBinding(
        keyRecord.id,
        provider.id,
        signal => session.read(token => listOAuthBindings(token, XAPI_API_HOST, signal)),
        authorizationStartedAt,
        existingBindingIds,
      );

      if (process.stdout.isTTY) process.stdout.write('\n');

      if (binding) {
        const account = (binding as any).providerAccountName || 'unknown';
        console.error(`\n  Authorization complete! Bound to @${account}\n`);
        output({ status: 'success', provider: provider.name, account, scopes }, flags.format as any);
      } else {
        err('oauth bind timed out', `Check "${cliCommand('oauth status')}" before repeating the original bind command with the same provider and scopes.`);
      }
    } else {
      // Non-interactive / agent mode: just output the URL
      output({
        status: 'pending',
        provider: provider.name,
        apiKey: keyRecord.keyPreview,
        authorizationUrl,
        scopes,
      }, flags.format as any);
    }
  } catch (e: any) {
    err('oauth bind failed', e.message);
  }
}

/**
 * xapi-to oauth status
 *
 * Lists all OAuth bindings for the current account.
 */
export async function oauthStatus(args: string[], flags: Record<string, string>) {
  const cfg = getConfig();
  requireApiKey(cfg);
  const apiKey = cfg.apiKey!;

  try {
    const session = await oauthSession(apiKey);
    const bindings = await session.read(token => listOAuthBindings(token, XAPI_API_HOST));

    if (!Array.isArray(bindings) || bindings.length === 0) {
      output({
        status: 'no_bindings',
        message: `No OAuth bindings found. Run "${cliCommand('oauth bind')}" to connect an account.`,
      }, flags.format as any);
      return;
    }

    output({
      status: 'ok',
      count: bindings.length,
      bindings: bindings.map((b) => ({
        id: b.id,
        provider: b.provider.name,
        providerType: b.provider.type,
        account: b.providerAccountName || b.providerAccountId,
        apiKeyId: b.apiKeyId,
        scopes: b.scopes,
        boundAt: b.createdAt,
      })),
    }, flags.format as any);
  } catch (e: any) {
    err('oauth status failed', e.message);
  }
}

/**
 * xapi-to oauth unbind <binding-id>
 *
 * Deletes an OAuth binding. Get the ID from `xapi-to oauth status`.
 */
export async function oauthUnbind(args: string[], flags: Record<string, string>) {
  const cfg = getConfig();
  requireApiKey(cfg);
  const apiKey = cfg.apiKey!;

  const bindingId = args[0];
  if (!bindingId) {
    err('usage: xapi-to oauth unbind <binding-id>', 'Get the binding ID from "xapi-to oauth status"');
  }

  try {
    const jwtToken = await sessionToken(apiKey, XAPI_API_HOST);
    const result = await deleteOAuthBinding(bindingId, jwtToken, XAPI_API_HOST);
    output({ success: result.success, message: 'OAuth binding removed' }, flags.format as any);
  } catch (e: any) {
    err('oauth unbind failed', e.message);
  }
}

/**
 * xapi-to oauth providers
 *
 * Lists available OAuth providers.
 */
export async function oauthProviders(args: string[], flags: Record<string, string>) {
  try {
    const providers = await listOAuthProviders(XAPI_API_HOST);
    output(providers, flags.format as any);
  } catch (e: any) {
    err('oauth providers failed', e.message);
  }
}
