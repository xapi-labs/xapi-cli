/**
 * Config management
 * Only apiKey is user-configurable. Host is built-in.
 * Resolve a named profile once per CLI process, before dispatch.
 */

import { accessSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmdirSync, chmodSync } from 'fs';
import { err } from './format.ts';
import { dirname, join, sep } from 'path';
import { configDir as CONFIG_DIR, defaultProfile, fingerprint, localFileVersion, readProfile, withProfileLock, writeLocal } from './profiles.ts';

export const XAPI_ACTION_HOST = process.env.XAPI_ACTION_HOST || 'action.xapi.to'; // action service (capabilities + APIs)
export const XAPI_API_HOST = process.env.XAPI_API_HOST || 'api.xapi.to';          // auth + agent API
export const XAPI_SANDBOX_HOST = process.env.XAPI_SANDBOX_HOST || 'sandbox.xapi.to'; // sandbox control plane

/** Returns https:// for remote hosts, http:// for localhost/loopback */
export function scheme(host: string): string {
  return isLoopbackHost(host) ? 'http' : 'https';
}

// ── Host allowlist ─────────────────────────────────────────────────────────────
// The API key is attached (as the XAPI-Key header) to every request the client
// makes. To honor the documented guarantee that the key is only ever sent to
// xapi-controlled hosts, every outbound host is checked against this allowlist
// before the key leaves the machine.
const ALLOWED_HOST_EXACT = ['xapi.to', 'xapi.xyz'];
const ALLOWED_HOST_SUFFIXES = ['.xapi.to', '.xapi.xyz'];

/**
 * Extract the hostname exactly as fetch/WHATWG URL resolves it. Hand-rolled string
 * parsing is unsafe here: WHATWG treats "\" as "/", so `evil.example\@action.xapi.to`
 * has hostname `evil.example` even though a naive suffix check sees `.xapi.to`. Using
 * the same parser fetch uses keeps the allowlist check consistent with the host the
 * request actually contacts. Returns '' for anything unparseable (→ not allowed).
 */
function hostnameOf(hostOrUrl: string): string {
  const raw = hostOrUrl.includes('://') ? hostOrUrl : `http://${hostOrUrl}`;
  try {
    return new URL(raw).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/**
 * True only for a syntactically valid IPv4 address inside 127.0.0.0/8.
 * A prefix test like /^127\./ is unsafe — it also matches domain names such as
 * `127.attacker.com` or `127.0.0.1.nip.io`, which resolve to attacker-controlled
 * IPs and would let the API key escape the allowlist.
 */
function isLoopbackIPv4(h: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return false;
  const octets = m.slice(1).map(Number);
  return octets.every((o) => o <= 255) && octets[0] === 127;
}

/** True for a localhost / loopback hostname (already normalized via hostnameOf). */
function isLoopbackHostname(h: string): boolean {
  return (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h === '::1' ||
    h === '[::1]' ||
    isLoopbackIPv4(h)
  );
}

/** True for localhost / loopback hosts, which are always permitted (local dev). */
export function isLoopbackHost(hostOrUrl: string): boolean {
  return isLoopbackHostname(hostnameOf(hostOrUrl));
}

/** True if the API key is allowed to be sent to this host. */
export function isAllowedHost(hostOrUrl: string): boolean {
  const h = hostnameOf(hostOrUrl);
  if (!h) return false;
  if (isLoopbackHostname(h)) return true;
  if (ALLOWED_HOST_EXACT.includes(h)) return true;
  return ALLOWED_HOST_SUFFIXES.some((suffix) => h.endsWith(suffix));
}

/** Throw if the API key must not be sent to this host. */
export function assertAllowedHost(hostOrUrl: string): void {
  if (!isAllowedHost(hostOrUrl)) {
    throw new Error(
      `refusing to contact untrusted host "${hostnameOf(hostOrUrl) || hostOrUrl}": ` +
      `the xapi API key may only be sent to *.xapi.to, *.xapi.xyz, or localhost`,
    );
  }
}

export interface XapiConfig {
  actionHost: string;
  sandboxHost?: string;
  apiKey?: string;
}

export type ApiKeySource = 'XAPI_KEY' | 'XAPI_API_KEY' | 'file' | 'profile' | 'none';

const CONFIG_FILE = join(CONFIG_DIR, 'config.json');
let active: (ReturnType<typeof readProfile> & { source: string }) | null | undefined;

// Pin both key and cache directory for this invocation, even if a different
// process changes the default while a request is in flight.
export function selectProfile(explicit?: string) {
  const env = process.env;
  const selected = explicit ?? env.XAPI_PROFILE;
  if (env.XAPI_KEY || env.XAPI_API_KEY) {
    if (selected !== undefined) throw new Error('Cannot combine --profile or XAPI_PROFILE with XAPI_KEY or XAPI_API_KEY. Unset both key variables first.');
    active = null;
    return;
  }
  if (selected === undefined && env.XAPI_WORKER_BUILD === '1') {
    throw new Error('Worker builds cannot use implicit account credentials. Select a profile explicitly for a nested CLI command.');
  }
  const name = selected ?? defaultProfile();
  const source = explicit !== undefined ? '--profile' : env.XAPI_PROFILE !== undefined ? 'XAPI_PROFILE' : 'default';
  const profile = name === undefined ? null : { ...readProfile(name), source };
  // The old default may have been removed and its name re-used during the read.
  if (profile && source === 'default' && defaultProfile() !== name) {
    throw new Error('Default profile changed during selection. Retry or select a profile explicitly.');
  }
  active = profile;
}

function loadFileConfig(requireReadable = false): { apiKey?: string } {
  if (!requireReadable && !existsSync(CONFIG_FILE)) return {};
  try {
    const parsed = JSON.parse(readFileSync(CONFIG_FILE, 'utf-8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    if (typeof parsed.apiKey === 'string' && parsed.apiKey.trim()) return { apiKey: parsed.apiKey };
    if (requireReadable && 'apiKey' in parsed) throw new Error();
    return {};
  } catch {
    if (requireReadable) throw new Error('Cannot read config.json. Check the existing configuration before registering.');
    return {};
  }
}

/** Only expose the validated name for follow-up commands. Never resolve a
 * default here, since local commands can run without reading credentials. */
export function selectedProfileName(): string | undefined {
  return active?.name;
}

export function selectedProfileFingerprint(): string | undefined {
  return active ? fingerprint(active.apiKey) : undefined;
}

// For follow-up instructions. Only append the already validated local name.
export function cliCommand(command: string): string {
  return `xapi-to ${command}` + (active ? ` --profile ${active.name}` : '');
}

/** Cached login session for JWT-only account routes; lives beside config.json. */
export function sessionFile(): string {
  return join(active?.dir ?? CONFIG_DIR, 'session.json');
}

/** True only for the key literally stored in config.json, never an env override. */
export function isStoredApiKey(apiKey: string): boolean {
  if (active) {
    try { return active.apiKey === apiKey && readProfile(active.name).apiKey === apiKey; }
    catch { return false; }
  }
  if (process.env.XAPI_KEY || process.env.XAPI_API_KEY) return false;
  return loadFileConfig().apiKey === apiKey;
}

export function getApiKeySource(): ApiKeySource {
  if (active) return 'profile';
  if (process.env.XAPI_KEY) return 'XAPI_KEY';
  if (process.env.XAPI_API_KEY) return 'XAPI_API_KEY';
  return loadFileConfig().apiKey ? 'file' : 'none';
}

export function getConfig(): XapiConfig {
  // The packaged SDK examples also call getConfig without the CLI router.
  if (active === undefined) selectProfile();
  return {
    actionHost: XAPI_ACTION_HOST,
    sandboxHost: XAPI_SANDBOX_HOST,
    apiKey: active?.apiKey || process.env.XAPI_KEY || process.env.XAPI_API_KEY || loadFileConfig().apiKey,
  };
}

export function requireApiKey(cfg: XapiConfig): void {
  if (!cfg.apiKey) {
    err('API key not configured', 'Run "npx xapi-to register" to create an account, or "npx xapi-to config set apiKey=<key>" to set an existing key.');
  }
}

const CONFIG_BUSY = 'Configuration file busy. Check the active writer before retrying.';

// Capture the destination before waiting for stdin or a registration response.
// Rename beside a managed file, never over the user's config.json symlink.
export function configWriteTarget(options: { registration?: boolean } = {}) {
  const entry = lstatSync(CONFIG_FILE, { throwIfNoEntry: false });
  let file = CONFIG_FILE;
  if (entry) {
    try {
      if (entry.isSymbolicLink()) {
        file = realpathSync.native(CONFIG_FILE);
        const root = realpathSync.native(CONFIG_DIR);
        if (file.startsWith(join(root, 'profiles') + sep) ||
            file === join(root, 'default-profile') || file === join(root, 'session.json')) throw new Error();
      }
      // rename can replace a read-only file in a writable directory.
      const stat = lstatSync(file);
      if (!stat.isFile() || !(stat.mode & 0o444) || !(stat.mode & 0o222)) throw new Error();
      accessSync(file, constants.R_OK | constants.W_OK);
      accessSync(dirname(file), constants.W_OK);
    } catch {
      const name = entry.isSymbolicLink() ? 'the linked config.json' : 'config.json';
      throw new Error(`Cannot safely update ${name}. Check the target file and its directory.`);
    }
    if (options.registration) loadFileConfig(true);
  }
  // Avoid creating an account when a known writer already owns the file.
  // The actual commit must still acquire the lock after the network request.
  if (options.registration && lstatSync(file + '.xapi.lock', { throwIfNoEntry: false })) {
    throw new Error(CONFIG_BUSY);
  }
  return { file, version: localFileVersion(file) };
}

// Different HOME directories may link to the same config. The sidecar stays
// stable across atomic replacements and is shared with direct-path writers.
function withConfigFileLock(file: string, commit: () => void) {
  const lock = file + '.xapi.lock';
  try {
    mkdirSync(lock, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    throw new Error(CONFIG_BUSY);
  }
  try { commit(); }
  finally { rmdirSync(lock); }
}

export function saveConfig(updates: { apiKey?: string }, expected: ReturnType<typeof configWriteTarget> & { apiKey?: string }): void {
  withProfileLock(() => withConfigFileLock(expected.file, () => {
    if (!process.env.XAPI_KEY && !process.env.XAPI_API_KEY && defaultProfile() !== undefined) {
      throw new Error('A default profile is now active. Check "xapi-to config show" before changing the file key.');
    }
    const target = configWriteTarget();
    const current = loadFileConfig('apiKey' in expected && target.version !== undefined);
    // --force applies only to the key observed before registration.
    if (target.file !== expected.file || target.version !== expected.version ||
        ('apiKey' in expected && current.apiKey !== expected.apiKey)) {
      throw new Error('The saved configuration changed. Check "xapi-to config show" before changing the file key.');
    }
    if (process.platform !== 'win32') chmodSync(CONFIG_DIR, 0o700);
    writeLocal(target.file, JSON.stringify({ ...current, ...updates }, null, 2), target.version !== undefined);
  }));
}

export function showConfig(): Record<string, unknown> {
  const cfg = getConfig();
  return {
    actionHost: cfg.actionHost,
    sandboxHost: cfg.sandboxHost,
    apiKey: cfg.apiKey ? (active || cfg.apiKey.length <= 8 ? '***' : `${cfg.apiKey.slice(0, 8)}...`) : undefined,
    ...(cfg.apiKey && { fingerprint: fingerprint(cfg.apiKey) }),
    profile: active?.name ?? null,
    source: {
      apiKey: getApiKeySource(),
      ...(active && { profile: active.source }),
    },
    configFile: active?.file ?? CONFIG_FILE,
  };
}
