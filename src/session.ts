/**
 * Login session reuse for the JWT-only account routes (balance, oauth).
 *
 * Exchanging the API key on every command trips the auth throttle: a few quick
 * `balance` checks in a row fail with HTTP 429. A key stored in
 * ~/.xapi/config.json may keep its short-lived session beside it (same 0700
 * directory, 0600 file) until shortly before the JWT expires. A key supplied
 * through XAPI_KEY / XAPI_API_KEY was deliberately kept off disk, so nothing
 * derived from it is written either; those processes log in as before.
 */

import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { loginWithApiKey } from './client.ts';
import { getApiKeySource, isStoredApiKey, selectedProfileName, sessionFile } from './config.ts';
import { withProfileLock, writeLocal } from './profiles.ts';

const RENEW_BEFORE_MS = 60_000;
const FALLBACK_TTL_MS = 5 * 60_000;

interface StoredSession { id: string; token: string; expiresAt: number }

function sessionId(apiKey: string, apiHost: string): string {
  return createHash('sha256').update(`${apiHost}\0${apiKey}`).digest('hex').slice(0, 32);
}

function tokenExpiry(token: string): number {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'));
    if (typeof payload?.exp === 'number') return payload.exp * 1000;
  } catch { /* not a JWT we can read: fall back to a short lifetime */ }
  return Date.now() + FALLBACK_TTL_MS;
}

function readSession(id: string): StoredSession | undefined {
  try {
    const value = JSON.parse(readFileSync(sessionFile(), 'utf8'));
    if (value?.id === id && typeof value.token === 'string' && typeof value.expiresAt === 'number') return value;
  } catch { /* missing or unreadable cache: log in */ }
  return undefined;
}

function writeSession(session: StoredSession): void {
  const file = sessionFile();
  try {
    const dir = dirname(file);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(session), { mode: 0o600 });
    if (process.platform !== 'win32') chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  } catch { /* a cache that cannot be written only costs one more login */ }
}

// Recheck after login under the same lock as rotation/removal. A late
// response must not recreate a removed profile or replace its new session.
function updateSession(apiKey: string, update: () => void) {
  const apply = () => { if (isStoredApiKey(apiKey)) update(); };
  try {
    if (getApiKeySource() === 'profile') withProfileLock(apply);
    else apply();
  } catch { /* Session caching is best effort. */ }
}

async function login(apiKey: string, apiHost: string): Promise<string> {
  const result = await loginWithApiKey(apiKey, apiHost);
  if (typeof result?.accessToken !== 'string' || !result.accessToken) {
    throw new Error('Login failed: no access token returned');
  }
  return result.accessToken;
}

// The owner holds only this cache's login slot during network I/O. Put it
// outside the profile so a concurrent removal can still remove the directory.
function loginSlot(id: string): string {
  const dir = dirname(sessionFile());
  const name = selectedProfileName();
  return join(name ? dirname(dir) : dir, `.login-${name ?? 'legacy'}-${id}`);
}

function recoverAbandonedSlot(file: string) {
  try {
    const owner = readFileSync(file, 'utf8');
    const pid = Number(owner);
    if (!Number.isSafeInteger(pid) || pid <= 0) return;
    try { process.kill(pid, 0); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return;
      // Serialize competing reapers and never remove a successor's slot.
      withProfileLock(() => {
        if (readFileSync(file, 'utf8') === owner) rmSync(file);
      });
    }
  } catch { /* The owner or another waiter may already have removed it. */ }
}

/** Reuse a concurrent refresh, even if a late 401 rejected the previous token. */
export async function sessionToken(apiKey: string, apiHost: string, rejected?: string): Promise<string> {
  if (!isStoredApiKey(apiKey)) return login(apiKey, apiHost);
  const id = sessionId(apiKey, apiHost);
  const slot = loginSlot(id);
  const fresh = () => {
    const cached = readSession(id);
    return cached && cached.token !== rejected && cached.expiresAt - RENEW_BEFORE_MS > Date.now()
      ? cached.token : undefined;
  };
  const deadline = performance.now() + 30_000;
  for (;;) {
    const cached = fresh();
    if (cached) return cached;
    if (!existsSync(slot)) {
      try {
        // Publish the PID atomically so a crash cannot leave an empty slot.
        writeLocal(slot, String(process.pid), false);
        break;
      } catch (error) {
        // Preserve uncached operation on read-only filesystems.
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return login(apiKey, apiHost);
      }
    }
    if (performance.now() >= deadline) throw new Error('Timed out waiting for another login. Retry later.');
    recoverAbandonedSlot(slot);
    await pause(50);
  }
  try {
    // Another writer may have published between our first read and acquisition.
    const cached = fresh();
    if (cached) return cached;
    if (rejected) updateSession(apiKey, () => {
      if (readSession(id)?.token === rejected) rmSync(sessionFile(), { force: true });
    });
    const token = await login(apiKey, apiHost);
    updateSession(apiKey, () => writeSession({ id, token, expiresAt: tokenExpiry(token) }));
    return token;
  } finally {
    try { rmSync(slot); } catch { /* Best effort, like the cache itself. */ }
  }
}
