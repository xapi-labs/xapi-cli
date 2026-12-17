import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const configDir = join(homedir(), '.xapi');
const profilesDir = join(configDir, 'profiles');
const defaultFile = join(configDir, 'default-profile');
const lockDir = join(configDir, '.profiles.lock');

// Exclusive mkdir works across CLI processes. Only hold this for synchronous
// local operations, never while waiting for input or a network response.
export function withProfileLock<T>(update: () => T): T {
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const deadline = performance.now() + 2000;
  const wait = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try {
      mkdirSync(lockDir, { mode: 0o700 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      // Never steal a lock from a paused writer.
      if (performance.now() >= deadline) {
        throw new Error('Profile update busy. Retry later. If a writer crashed, check ~/.xapi/.profiles.lock before recovery.');
      }
      Atomics.wait(wait, 0, 0, 20);
    }
  }
  try { return update(); }
  finally { rmdirSync(lockDir); }
}

function profileDir(name: string): string {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(name) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(name)) {
    throw new Error('Invalid profile name. Use 1–64 lowercase letters, digits, _ or -, starting with a letter or digit.');
  }
  return join(profilesDir, name);
}

function checkDirectory(dir: string, create = false) {
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new Error('Expected a local profile directory.');
  if (create) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') chmodSync(dir, 0o700);
  }
}

function readLocal(file: string): string | undefined {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile()) throw new Error('Expected a regular profile file.');
  return readFileSync(file, 'utf8');
}

// Publish a whole file. A concurrent add must not replace another caller's key.
export function writeLocal(file: string, text: string, replace: boolean) {
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(tmp, text, { flag: 'wx', mode: 0o600 });
    if (replace) renameSync(tmp, file);
    else linkSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
}

export function defaultProfile(): string | undefined {
  const name = readLocal(defaultFile)?.trim();
  if (name !== undefined) profileDir(name);
  return name;
}

export function readProfile(name: string) {
  const dir = profileDir(name);
  checkDirectory(profilesDir);
  checkDirectory(dir);
  const file = join(dir, 'config.json');
  const raw = readLocal(file);
  if (raw === undefined) throw new Error('Profile not found. Run "xapi-to profile list" to check saved names.');
  let key: unknown;
  try { key = JSON.parse(raw)?.apiKey; } catch { /* Do not include file contents in errors. */ }
  if (typeof key !== 'string' || !key || /\s/.test(key)) throw new Error('Invalid profile key. Replace it with "profile add <name> --replace".');
  return { name, dir, file, apiKey: key };
}

export function fingerprint(key: string) {
  return 'sha256:' + createHash('sha256').update(key).digest('hex').slice(0, 12);
}

export function listProfiles() {
  checkDirectory(profilesDir);
  const current = defaultProfile();
  if (!lstatSync(profilesDir, { throwIfNoEntry: false })) return [];
  return readdirSync(profilesDir, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name).sort()
    .map(name => {
      try {
        // Removal leaves unrelated files alone. A directory without a config
        // is not a profile, but a broken config must stay visible for repair.
        if (!lstatSync(join(profilesDir, name, 'config.json'), { throwIfNoEntry: false })) return undefined;
        return { name, default: current === name, fingerprint: fingerprint(readProfile(name).apiKey) };
      } catch {
        return { name, default: current === name, error: 'Unreadable profile' };
      }
    }).filter(row => row !== undefined);
}

export function setDefaultProfile(name?: string) {
  return withProfileLock(() => {
    if (name === undefined) rmSync(defaultFile, { force: true });
    else {
      readProfile(name);
      writeLocal(defaultFile, name + '\n', true);
    }
    return name ?? null;
  });
}

export function localFileVersion(file: string) {
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  return stat && `${stat.dev}:${stat.ino}:${stat.ctimeNs}`;
}

export async function saveProfile(name: string, replace: boolean, input: () => Promise<string>) {
  const dir = profileDir(name);
  const file = join(dir, 'config.json');
  // A rotation may sit at a prompt while someone removes and recreates the name.
  const original = replace ? localFileVersion(file) : undefined;
  if (replace && !original) throw new Error('Cannot replace a missing profile.');
  const key = await input();
  if (!key || /\s/.test(key)) throw new Error('Enter one non-empty API key.');
  withProfileLock(() => {
    checkDirectory(profilesDir, !replace);
    checkDirectory(dir, !replace);
    const current = localFileVersion(file);
    if (current && !replace) throw new Error('Profile already exists. Use --replace to rotate its key.');
    if (current !== original) throw new Error('Profile changed during key entry. Check the profile and retry.');
    // Invalidate first under the same lock as session writers. A failed
    // cache cleanup must leave the original key in place.
    if (replace) rmSync(join(dir, 'session.json'), { force: true });
    writeLocal(file, JSON.stringify({ apiKey: key }) + '\n', replace);
  });
}

export function removeProfile(name: string) {
  const dir = profileDir(name);
  withProfileLock(() => {
    checkDirectory(profilesDir);
    checkDirectory(dir);
    if (defaultProfile() === name) throw new Error('Change the default first or run "xapi-to profile default --clear".');
    const file = join(dir, 'config.json');
    if (!lstatSync(file, { throwIfNoEntry: false })) throw new Error('Profile not found.');
    rmSync(join(dir, 'session.json'), { force: true });
    rmSync(file);
    // The key removal has committed. An empty directory is only housekeeping.
    try { rmdirSync(dir); } catch { /* Leave unrelated files alone. */ }
  });
}
