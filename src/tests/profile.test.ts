import { afterEach, beforeEach, expect, test } from 'bun:test';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, rmdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../index.ts', import.meta.url));
const keys = ['fixture-alpha-private', 'fixture-beta-private', 'fixture-legacy-private'];
let home: string;
let root: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'xapi-profiles-'));
  root = join(home, '.xapi');
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

async function run(args: string[], env: Record<string, string> = {}, input = '', exit = 0) {
  const child = Bun.spawn([process.execPath, cli, ...args], {
    cwd: home, env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, ...env },
    stdin: new Blob([input + '\n']), stdout: 'pipe', stderr: 'pipe',
  });
  const [code, out, error] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  for (const key of keys) expect(out + error).not.toContain(key);
  expect(code, error).toBe(exit);
  if (exit) expect(out).toBe('');
  if (!exit && args.includes('--format=table')) return out;
  return JSON.parse(exit ? error : out);
}

const add = (name: string, key: string) => run(['profile', 'add', name], {}, key);
const reject = (args: string[], env = {}) => run(args, env, '', 1);

test('both Skill payment examples keep the verified profile despite a different default', async () => {
  const skill = readFileSync(new URL('../../skills/xapi/SKILL.md', import.meta.url), 'utf8');
  const section = skill.split('## Account Management')[1].split('\n## ')[0];
  const profile = section.match(/^xapi-to profile show --profile (\S+)$/m)?.[1];
  if (!profile) throw new Error('Missing profile check before top-up');
  expect(section).toContain(`xapi-to balance --profile ${profile}`);
  await add('other', keys[0]);
  await add(profile, keys[1]);
  await run(['profile', 'default', 'other']);

  const methods = [];
  for (const [, args] of section.matchAll(/^xapi-to topup (.+)$/gm)) {
    // The URL intentionally contains the selected key. Keep it out of test output.
    const result = Bun.spawnSync([process.execPath, cli, 'topup', ...args.split(' ')], {
      cwd: home, env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, XAPI_PROFILE: 'other' },
    });
    expect(result.exitCode).toBe(0);
    const { searchParams } = new URL(JSON.parse(result.stdout.toString()).url);
    expect(searchParams.get('apikey') === keys[1]).toBe(true);
    methods.push(searchParams.get('method'));
  }
  expect(methods.sort()).toEqual(['stripe', 'x402']);
});

test.skipIf(process.platform === 'win32')('unreadable and read-only configs stop before registration or replacement', async () => {
  mkdirSync(root);
  const file = join(root, 'config.json');
  const original = JSON.stringify({ apiKey: keys[0] });
  writeFileSync(file, original);
  let requests = 0;
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() {
    requests++;
    return Response.json({ apiKey: keys[1], referralCode: 'test', user: { id: 'created' } });
  } });
  const env = { XAPI_API_HOST: '127.0.0.1:' + server.port };
  try {
    for (const mode of [0, 0o400]) {
      chmodSync(file, mode);
      await reject(['register'], env);
      await reject(['register', '--force'], env);
      await run(['config', 'set', 'apiKey=-'], env, keys[1], 1);
      expect(statSync(file).mode & 0o777).toBe(mode);
      chmodSync(file, 0o600);
      expect(readFileSync(file, 'utf8')).toBe(original);
    }
    writeFileSync(file, '{' + keys[0]);
    await reject(['register'], env);
    expect(readFileSync(file, 'utf8')).toBe('{' + keys[0]);
    writeFileSync(file, original);
    mkdirSync(file + '.xapi.lock');
    await reject(['register', '--force'], env);
    expect(requests).toBe(0);
  } finally { server.stop(true); }
}, 15000);

test.skipIf(process.platform === 'win32')('direct and linked writers in different homes honor the same target lock', async () => {
  const other = join(home, 'other');
  const file = join(root, 'config.json');
  const lock = file + '.xapi.lock';
  await run(['config', 'set', 'apiKey=-'], {}, keys[0]);
  mkdirSync(join(other, '.xapi'), { recursive: true });
  symlinkSync(file, join(other, '.xapi', 'config.json'));
  const env = { HOME: other, USERPROFILE: other };
  mkdirSync(lock);
  for (const source of [{}, env]) {
    const failure = await run(['config', 'set', 'apiKey=-'], source, keys[1], 1);
    expect(failure.message).toContain('Configuration file busy');
    expect(JSON.parse(readFileSync(file, 'utf8')).apiKey).toBe(keys[0]);
    expect(existsSync(lock)).toBe(true);
  }
  rmdirSync(lock);
  await run(['config', 'set', 'apiKey=-'], env, keys[1]);
  expect(JSON.parse(readFileSync(file, 'utf8')).apiKey).toBe(keys[1]);
  expect(existsSync(lock)).toBe(false);
}, 15000);

test('a pending file save detects both a new default and a competing file writer', async () => {
  await add('alpha', keys[0]);
  await run(['config', 'set', 'apiKey=-'], {}, keys[2]);
  const modulePath = fileURLToPath(new URL('../config.ts', import.meta.url));
  for (const change of ['default', 'file']) {
    const child = Bun.spawn([process.execPath, '-e', `
      import { configWriteTarget, saveConfig } from ${JSON.stringify(modulePath)};
      const target = configWriteTarget();
      console.log('waiting');
      const apiKey = await Bun.stdin.text();
      try { saveConfig({ apiKey }, target); }
      catch (error) { console.log(error.message); }
    `], { cwd: home, env: { HOME: home, USERPROFILE: home }, stdin: 'pipe', stdout: 'pipe' });
    const reader = child.stdout.getReader();
    try {
      expect(new TextDecoder().decode((await reader.read()).value)).toContain('waiting');
      if (change === 'default') await run(['profile', 'default', 'alpha']);
      else await run(['config', 'set', 'apiKey=-'], {}, keys[0]);
      child.stdin.write(keys[1]);
      child.stdin.end();
      expect(new TextDecoder().decode((await reader.read()).value)).toContain('config show');
      expect(await child.exited).toBe(0);
      expect(JSON.parse(readFileSync(join(root, 'config.json'), 'utf8')).apiKey).toBe(change === 'default' ? keys[2] : keys[0]);
      if (change === 'default') await run(['profile', 'default', '--clear']);
    } finally { if (child.exitCode === null) child.kill(); }
  }
}, 15000);

test.skipIf(process.platform === 'win32')('linked file keys follow external rotation and reject retargeting during registration', async () => {
  mkdirSync(root);
  const file = join(root, 'config.json');
  const target = join(home, 'managed.json');
  const other = join(home, 'other.json');
  symlinkSync('../managed.json', file);
  let requests = 0;
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() {
    requests++;
    rmSync(file);
    symlinkSync(other, file);
    return Response.json({ apiKey: keys[1], referralCode: 'test', user: { id: 'created' } });
  } });
  const env = { XAPI_API_HOST: '127.0.0.1:' + server.port };
  try {
    await reject(['register', '--force'], env);
    expect(requests).toBe(0);
    writeFileSync(target, '{}');
    await run(['config', 'set', 'apiKey=-'], {}, keys[0]);
    expect(lstatSync(file).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(target, 'utf8')).apiKey).toBe(keys[0]);
    expect(statSync(target).mode & 0o777).toBe(0o600);
    const before = await run(['config', 'show']);
    const rotated = JSON.stringify({ apiKey: keys[2] });
    writeFileSync(target, rotated);
    writeFileSync(other, rotated);
    expect((await run(['config', 'show'])).fingerprint).not.toBe(before.fingerprint);
    const failure = await reject(['register', '--force'], env);
    expect(requests).toBe(1);
    expect(failure.detail.reason).toContain('configuration changed');
    expect(readFileSync(target, 'utf8')).toBe(rotated);
    expect(readFileSync(other, 'utf8')).toBe(rotated);
  } finally { server.stop(true); }
}, 15000);

for (const force of [false, true]) {
  test(`late register preserves the new file key and privately recovers the account (force=${force})`, async () => {
    if (force) await run(['config', 'set', 'apiKey=-'], {}, keys[2]);
    let calls = 0;
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch() {
      calls++;
      // Only respond once the competing process has committed its key.
      await run(['config', 'set', 'apiKey=-'], {}, keys[1]);
      return Response.json({ apiKey: keys[0], referralCode: 'test', user: { id: 'created' } });
    } });
    try {
      const error = await reject(force ? ['register', '--force'] : ['register'], { XAPI_API_HOST: '127.0.0.1:' + server.port });
      expect(calls).toBe(1);
      expect(error.error).toContain('Account created');
      expect(error.detail.next).toContain('Do not register again');
      expect(JSON.parse(readFileSync(join(root, 'config.json'), 'utf8')).apiKey).toBe(keys[1]);
      const files = readdirSync(root).filter(name => name.endsWith('.key'));
      expect(files).toHaveLength(1);
      const path = join(root, files[0]);
      expect(error.detail.recovery).toContain(path);
      expect(readFileSync(path, 'utf8')).toBe(keys[0]);
      if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600);
    } finally { server.stop(true); }
  }, 10000);
}

test('local lifecycle, default selection and legacy key survive switching', async () => {
  await run(['config', 'set', 'apiKey=-'], {}, keys[2]);
  const legacy = join(root, 'config.json');
  const original = readFileSync(legacy, 'utf8');
  await Promise.all([add('alpha', keys[0]), add('beta', keys[1])]);
  expect((await run(['config', 'show'])).source.apiKey).toBe('file');
  await run(['profile', 'default', 'alpha']);
  const list = await run(['profile', 'list']);
  expect(list.map((p: any) => [p.name, p.default])).toEqual([['alpha', true], ['beta', false]]);
  expect(list[0].fingerprint).not.toBe(list[1].fingerprint);
  expect(await run(['profile', 'show'])).toMatchObject({ profile: 'alpha', source: { profile: 'default' } });
  const env = { XAPI_PROFILE: 'beta' };
  expect(await run(['config', 'show'], env)).toMatchObject({ profile: 'beta', source: { profile: 'XAPI_PROFILE' } });
  expect(await run(['--profile=alpha', 'config', 'show'], env)).toMatchObject({
    profile: 'alpha', source: { profile: '--profile' }, fingerprint: list[0].fingerprint,
  });
  await reject(['profile', 'remove', 'alpha']);
  await reject(['config', 'set', 'apiKey=-'], env);
  await run(['profile', 'default', '--clear']);
  await run(['profile', 'remove', 'alpha']);
  expect(existsSync(join(root, 'profiles', 'alpha'))).toBe(false);
  expect((await run(['config', 'show'])).source.apiKey).toBe('file');
  expect(readFileSync(legacy, 'utf8')).toBe(original);
}, 15000);

test('invalid selectors and conflicting credentials never use the default or send requests', async () => {
  let calls = 0;
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() {
    calls++;
    return Response.json({ actions: [] });
  } });
  try {
    const host = '127.0.0.1:' + server.port;
    const env = { XAPI_ACTION_HOST: host, XAPI_API_HOST: host };
    await add('alpha', keys[0]);
    await run(['profile', 'default', 'alpha']);
    for (const args of [['--profile'], ['--profile='], ['--profile', '../other'], ['--profile', 'missing'],
      ['--profile=alpha', '--profile=alpha']]) await reject(['list', ...args], env);
    await reject(['list'], { ...env, XAPI_PROFILE: 'missing' });
    await reject(['call', 'svc.op', '--input', '{}', '--Profile', 'beta'], env);
    await reject(['call', 'svc.op', '--input', '{}', '--profile-name=beta'], env);
    await reject(['register', '--force'], env);
    for (const variable of ['XAPI_KEY', 'XAPI_API_KEY']) {
      const both = { ...env, [variable]: keys[1], XAPI_PROFILE: 'alpha' };
      await reject(['list', '--profile', 'alpha'], both);
      await reject(['list'], both);
      await reject(['config', 'show'], both);
      await reject(['profile', 'show'], both);
      expect((await run(['config', 'show'], { [variable]: keys[1] })).source.apiKey).toBe(variable);
    }
    writeFileSync(join(root, 'profiles', 'alpha', 'config.json'), '{' + keys[0]);
    await reject(['list'], env);
    await reject(['profile', 'add', 'alpha', keys[1]]);
    expect(calls).toBe(0);
  } finally { server.stop(true); }
}, 15000);

test('same HOME and cwd use independent keys and sessions, including an in-flight default change', async () => {
  await Promise.all([add('alpha', keys[0]), add('beta', keys[1])]);
  await run(['profile', 'default', 'alpha']);
  const logins: number[] = [];
  let started!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { started = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === '/api/auth/login/apikey') {
      const n = keys.indexOf((await request.json() as { apiKey: string }).apiKey);
      logins.push(n);
      if (n === 0) { started(); await gate; }
      return Response.json({ accessToken: 'session-' + n });
    }
    if (path === '/api/auth/me') {
      return Response.json({ balance: request.headers.get('authorization')?.slice(-1), accountType: 'VIRTUAL' });
    }
    return Response.json({ index: keys.indexOf(request.headers.get('xapi-key')!) });
  } });
  const host = '127.0.0.1:' + server.port;
  const env = { XAPI_API_HOST: host, XAPI_ACTION_HOST: host };
  try {
    const pending = run(['balance'], env);
    await Promise.race([entered, pending.then(() => { throw new Error('Expected a login'); })]);
    await run(['profile', 'default', 'beta']);
    expect((await run(['balance'], env)).balance).toBe('1');
    release();
    expect((await pending).balance).toBe('0');
    const a = { ...env, XAPI_PROFILE: 'alpha' };
    const results = await Promise.all([run(['balance'], a), run(['balance', '--profile', 'beta'], a)]);
    expect(results.map(x => x.balance)).toEqual(['0', '1']);
    expect(logins).toEqual([0, 1]);
    const alpha = join(root, 'profiles', 'alpha');
    if (process.platform !== 'win32') {
      expect(statSync(alpha).mode & 0o777).toBe(0o700);
      for (const file of ['config.json', 'session.json']) expect(statSync(join(alpha, file)).mode & 0o777).toBe(0o600);
    }
    expect((await run(['list'], a)).index).toBe(0);
    expect((await run(['earnings', '--profile=beta'], a)).index).toBe(1);
    await run(['profile', 'add', 'alpha', '--replace'], {}, keys[2]);
    expect(existsSync(join(alpha, 'session.json'))).toBe(false);
    expect((await run(['balance'], a)).balance).toBe('2');
    expect((await run(['balance'], env)).balance).toBe('1');
    expect(logins).toEqual([0, 1, 2]);
    expect(existsSync(join(root, 'session.json'))).toBe(false);
  } finally { release(); server.stop(true); }
}, 20000);

test('cold balances share one login per profile and a late 401 reuses the refresh', async () => {
  await Promise.all([add('alpha', keys[0]), add('beta', keys[1])]);
  const logins = [0, 0];
  const cold = Promise.withResolvers<void>();
  const late = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let expired = false;
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    if (new URL(req.url).pathname.endsWith('/login/apikey')) {
      const owner = keys.indexOf((await req.json() as { apiKey: string }).apiKey);
      const version = ++logins[owner];
      // Neither login can complete unless distinct profiles make independent progress.
      if (logins.every(n => n > 0)) cold.resolve();
      await cold.promise;
      return Response.json({ accessToken: owner + '-' + version });
    }
    const token = req.headers.get('authorization')!.slice(7);
    if (expired && token === '0-1') {
      if (!held) {
        held = true;
        late.resolve();
        await release.promise;
      }
      return Response.json({ message: 'expired' }, { status: 401 });
    }
    return Response.json({ balance: token, accountType: 'VIRTUAL' });
  } });
  let held = false;
  const balance = (name: string) => run(['balance', '--profile', name], { XAPI_API_HOST: '127.0.0.1:' + server.port });
  try {
    const replies = await Promise.all(['alpha', 'alpha', 'beta', 'beta'].map(balance));
    expect(replies.map(r => r.balance)).toEqual(['0-1', '0-1', '1-1', '1-1']);
    expired = true;
    const pending = balance('alpha');
    await Promise.race([late.promise, pending.then(() => { throw new Error('Expected stale request'); })]);
    expect((await balance('alpha')).balance).toBe('0-2');
    release.resolve();
    expect((await pending).balance).toBe('0-2');
    expect(logins).toEqual([2, 1]);
  } finally { cold.resolve(); release.resolve(); server.stop(true); }
}, 15000);

test('a late login cannot overwrite a rotated session or recreate a removed profile', async () => {
  await add('alpha', keys[0]);
  await add('beta', keys[0]);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  let pending = 0;
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    if (new URL(request.url).pathname.endsWith('/login/apikey')) {
      const id = keys.indexOf((await request.json() as { apiKey: string }).apiKey);
      if (id === 0) {
        if (++pending === 2) entered();
        await gate;
      }
      return Response.json({ accessToken: 'session-' + id });
    }
    return Response.json({ balance: request.headers.get('authorization')?.slice(-1), accountType: 'VIRTUAL' });
  } });
  const balance = (name: string) => run(['balance', '--profile', name], { XAPI_API_HOST: '127.0.0.1:' + server.port });
  try {
    const old = Promise.all([balance('alpha'), balance('beta')]);
    await Promise.race([started, old.then(() => { throw new Error('Expected pending logins'); })]);
    await run(['profile', 'add', 'alpha', '--replace'], {}, keys[1]);
    await run(['profile', 'remove', 'beta']);
    expect((await balance('alpha')).balance).toBe('1');
    const file = join(root, 'profiles', 'alpha', 'session.json');
    const fresh = readFileSync(file, 'utf8');
    release();
    expect((await old).map(r => r.balance)).toEqual(['0', '0']);
    expect(readFileSync(file, 'utf8')).toBe(fresh);
    expect(existsSync(join(root, 'profiles', 'beta'))).toBe(false);
    expect((await balance('alpha')).balance).toBe('1');
  } finally { release(); server.stop(true); }
}, 15000);

test('two competing profile additions cannot overwrite one another', async () => {
  const results = await Promise.allSettled([add('same', keys[0]), add('same', keys[1])]);
  expect(results.filter(x => x.status === 'fulfilled')).toHaveLength(1);
  const saved = JSON.parse(readFileSync(join(root, 'profiles', 'same', 'config.json'), 'utf8'));
  expect(saved.apiKey).toBe(keys[results.findIndex(x => x.status === 'fulfilled')]);
  await run(['profile', 'add', 'same'], {}, keys[2], 1);
  await run(['profile', 'add', '../bad'], {}, keys[0], 1);
  await run(['profile', 'add', 'bad'], {}, ' ', 1);
});

test('all profile writers respect the same lock and never steal it', async () => {
  await add('alpha', keys[0]);
  await add('beta', keys[1]);
  await run(['profile', 'default', 'alpha']);
  const before = await run(['profile', 'list']);
  const lock = join(root, '.profiles.lock');
  mkdirSync(lock);
  const results = await Promise.all([
    reject(['profile', 'remove', 'beta']),
    reject(['profile', 'default', 'beta']),
    reject(['profile', 'default', '--clear']),
    run(['profile', 'add', 'beta', '--replace'], {}, keys[2], 1),
    run(['profile', 'add', 'gamma'], {}, keys[2], 1),
  ]);
  for (const result of results) expect(result.error).toContain('Profile update busy');
  expect(await run(['profile', 'list'])).toEqual(before);
  rmdirSync(lock);
  await run(['profile', 'default', 'beta']);
  await reject(['profile', 'remove', 'beta']);
  await run(['profile', 'remove', 'alpha']);
  await reject(['profile', 'default', 'alpha']);
  expect(await run(['profile', 'default'])).toEqual({ default: 'beta' });
}, 15000);

test('a rotation waiting for input cannot overwrite a recreated name', async () => {
  await add('alpha', keys[0]);
  const modulePath = fileURLToPath(new URL('../profiles.ts', import.meta.url));
  const child = Bun.spawn([process.execPath, '-e', `
    import { saveProfile } from ${JSON.stringify(modulePath)};
    try {
      await saveProfile('alpha', true, async () => {
        console.log('waiting');
        return (await Bun.stdin.text()).trim();
      });
    } catch (error) { console.log(error.message); }
  `], { cwd: home, env: { HOME: home, USERPROFILE: home }, stdin: 'pipe', stdout: 'pipe' });
  const reader = child.stdout.getReader();
  try {
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('waiting');
    await run(['profile', 'remove', 'alpha']);
    await add('alpha', keys[1]);
    const before = await run(['profile', 'list']);
    child.stdin.write(keys[2]);
    child.stdin.end();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('Profile changed');
    expect(await child.exited).toBe(0);
    expect(await run(['profile', 'list'])).toEqual(before);
  } finally { if (child.exitCode === null) child.kill(); }
});

test('receipt corrections and provider reconciliation keep the intended account', async () => {
  await add('alpha', keys[0]);
  await add('beta', keys[1]);
  await run(['profile', 'default', 'alpha']);
  const seen: string[] = [];
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(req) {
    const owner = keys.indexOf(req.headers.get('xapi-key')!);
    seen.push(req.method + ':' + owner);
    const path = new URL(req.url).pathname;
    if (path.endsWith('/register-api-service')) return Response.json({ unexpected: true });
    if (req.method !== 'GET') return Response.json({}, { status: req.method === 'PATCH' ? 403 : 503 });
    return Response.json({ ok: true });
  } });
  const env = { XAPI_API_HOST: '127.0.0.1:' + server.port, XAPI_PROFILE: 'alpha' };
  writeFileSync(join(home, 'input.json'), '{}');
  try {
    for (const command of ['usage', 'usage wait']) {
      const { detail } = await reject([...command.split(' '), '--profile', 'beta'], env);
      expect(detail).toBe(`Run: xapi-to ${command} <request-id> --profile beta`);
      await run(detail.replace('<request-id>', 'req').split(' ').slice(2), env);
    }
    for (const [command, reads] of [
      ['import --file input.json', ['list']],
      ['update svc --revision rev --file input.json', ['get', 'review']],
      ['submit svc --revision rev', ['review']],
    ] as const) {
      const { detail } = await reject(['provider', ...command.split(' '), '--profile', 'beta'], env);
      const hints = Array.from((detail as string).matchAll(/"xapi-to provider ([^"]+)"/g), m => m[1]);
      expect(hints.map(h => h.split(' ')[0])).toEqual([...reads]);
      for (const hint of hints) {
        expect(hint).toEndWith('--profile beta');
        await run(['provider', ...hint.replace('<service-id>', 'svc').replace('<revision-id>', 'rev').split(' ')], env);
      }
    }
    expect(seen).toEqual(['GET:1', 'GET:1', 'POST:1', 'GET:1', 'PATCH:1', 'GET:1', 'GET:1', 'POST:1', 'GET:1']);
  } finally { server.stop(true); }
}, 20000);

test('standalone snippets pin the selected fingerprint and refuse a different runtime key', async () => {
  await add('alpha', keys[0]);
  await add('beta', keys[1]);
  const { fingerprint } = await run(['profile', 'show', '--profile', 'beta']);
  const seen: number[] = [];
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(req) {
    seen.push(keys.indexOf(req.headers.get('xapi-key')!));
    return Response.json({ actions: [{ method: 'GET', input: {} }], missing_ids: [] });
  } });
  const env = { XAPI_ACTION_HOST: '127.0.0.1:' + server.port, XAPI_PROFILE: 'alpha' };
  try {
    for (const command of ['get', 'call']) {
      const { code } = await run([command, 'svc.op', '--code', 'js', '--profile', 'beta'], env);
      expect(code).toContain(fingerprint);
      expect(code).not.toContain('beta');
      const file = join(home, 'example.mjs');
      writeFileSync(file, code);
      for (const key of ['', keys[0], keys[1]]) {
        const child = Bun.spawn([process.execPath, file], {
          cwd: home, env: { HOME: home, XAPI_KEY: key }, stdout: 'ignore', stderr: 'ignore',
        });
        expect(await child.exited).toBe(key === keys[1] ? 0 : 1);
      }
    }
    // One schema lookup and two successful standalone calls.
    expect(seen).toEqual([1, 1, 1]);
  } finally { server.stop(true); }
}, 15000);

test('a missing default blocks requests but not offline code generation', async () => {
  await add('alpha', keys[0]);
  writeFileSync(join(root, 'default-profile'), 'missing\n');
  const cmd = ['call', 'svc.op', '--input', '{}', '--code', 'js'];
  expect(JSON.stringify(await run(cmd))).toContain('XAPI_KEY');
  await reject([...cmd, '--profile', 'missing']);
  await reject(['list']);
});

test('failed cache cleanup preserves the key on both replace and remove', async () => {
  await add('alpha', keys[0]);
  const cache = join(root, 'profiles', 'alpha', 'session.json');
  mkdirSync(cache);
  const before = await run(['profile', 'show', '--profile', 'alpha']);
  await run(['profile', 'add', 'alpha', '--replace'], {}, keys[1], 1);
  expect(await run(['profile', 'show', '--profile', 'alpha'])).toEqual(before);
  await reject(['profile', 'remove', 'alpha']);
  expect(await run(['profile', 'show', '--profile', 'alpha'])).toEqual(before);
  rmdirSync(cache);
  await run(['profile', 'add', 'alpha', '--replace'], {}, keys[1]);
  expect((await run(['profile', 'show', '--profile', 'alpha'])).fingerprint).not.toBe(before.fingerprint);
  await run(['profile', 'remove', 'alpha']);
  expect(await run(['profile', 'list'])).toEqual([]);
}, 10000);

test('mixed profile tables retain errors and fingerprints in either order', async () => {
  await add('beta', keys[0]);
  const [good] = await run(['profile', 'list']);
  for (const name of ['alpha', 'gamma']) {
    await add(name, keys[1]);
    writeFileSync(join(root, 'profiles', name, 'config.json'), '{}');
    const table = await run(['profile', 'list', '--format=table']);
    expect(table).toContain(good.fingerprint);
    expect(table).toContain('Unreadable profile');
    expect(await run(['profile', 'list'])).toContainEqual(good);
    await run(['profile', 'remove', name]);
  }
}, 10000);

test('removal ignores leftover folders without hiding damaged configurations', async () => {
  await add('alpha', keys[0]);
  await add('beta', keys[1]);
  const unrelated = join(root, 'profiles', 'alpha', '.DS_Store');
  writeFileSync(unrelated, 'keep');
  writeFileSync(join(root, 'profiles', 'beta', 'config.json'), '{}');
  await run(['profile', 'remove', 'alpha']);
  expect(readFileSync(unrelated, 'utf8')).toBe('keep');
  expect(await run(['profile', 'list'])).toEqual([{ name: 'beta', default: false, error: 'Unreadable profile' }]);
  await add('alpha', keys[2]);
  expect((await run(['profile', 'show', '--profile', 'alpha'])).profile).toBe('alpha');
});

test('local Worker commands ignore a broken implicit default but validate explicit profiles', async () => {
  await add('alpha', keys[0]);
  await run(['profile', 'default', 'alpha']);
  writeFileSync(join(root, 'profiles', 'alpha', 'config.json'), '{}');
  await run(['workers', 'templates']);
  await run(['workers', 'init', 'local', '--template', 'worker']);
  const config = join(home, 'local', 'xapi.worker.json');
  const project = JSON.parse(readFileSync(config, 'utf8'));
  project.build = { command: 'node --version', output: 'dist/worker.mjs' };
  mkdirSync(join(home, 'local', 'dist'), { recursive: true });
  writeFileSync(join(home, 'local', project.build.output), 'export default { fetch() { return new Response("ok") } }');
  writeFileSync(config, JSON.stringify(project));
  await run(['workers', 'plan', '--env', 'preview', '--local', '--config', config]);
  const resource = ['--env', 'preview', '--binding', 'TEST_DB', '--config', config];
  await run(['workers', 'resources', 'add', ...resource, '--type', 'd1']);
  await run(['workers', 'resources', 'update', ...resource, '--type', 'd1', '--location', 'apac']);
  await reject(['workers', 'resources', 'remove', ...resource, '--profile', 'missing']);
  await run(['workers', 'resources', 'remove', ...resource]);
  expect((await reject(['workers', 'resources', 'pull', '--env', 'preview'])).error).toContain('Invalid profile key');
  await reject(['workers', 'templates', '--profile', 'missing']);
  await reject(['workers', 'init', 'bad'], { XAPI_PROFILE: 'alpha' });
  await reject(['workers', 'list']);
}, 15000);

test('generated Worker steps keep the override without writing it into the project', async () => {
  await add('alpha', keys[0]);
  await add('beta', keys[1]);
  const env = { XAPI_PROFILE: 'alpha' };
  const project = await run(['workers', 'init', 'demo', '--template', 'agent', '--profile', 'beta'], env);
  const steps = project.nextSteps.filter((step: string) => step.includes(' workers '));
  for (const command of ['plan', 'create', 'secrets set', 'push']) {
    expect(steps.some((step: string) => step.includes('workers ' + command + ' '))).toBe(true);
  }
  for (const step of steps) expect(step).toContain('--profile beta');
  expect(readFileSync(project.configPath, 'utf8')).not.toContain('beta');
  expect(readFileSync(join(home, 'demo', 'TEMPLATE.md'), 'utf8')).toContain('separate project copies for parallel builds');
  const create = steps.find((step: string) => step.includes(' workers create '));
  const owners: number[] = [];
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    owners.push(keys.indexOf(req.headers.get('xapi-key')!));
    if (req.method === 'GET') return Response.json([]);
    return Response.json({ ...await req.json() as object, id: '22222222-2222-4222-8222-222222222222' });
  } });
  try {
    const args = create.slice(create.indexOf('workers ')).split(' ');
    args[args.indexOf('--config') + 1] = project.configPath;
    const result = await run(args, { ...env, XAPI_API_HOST: '127.0.0.1:' + server.port });
    expect(owners).toEqual([1, 1]);
    expect(result.next).toContain('workers secrets apply --profile beta');
  } finally { server.stop(true); }
}, 12000);

test('OAuth and Provider follow-ups keep the override and concurrent OAuth reads share a refresh', async () => {
  await add('alpha', keys[0]);
  await add('beta', keys[1]);
  await run(['profile', 'default', 'alpha']);
  const rejected = Promise.withResolvers<void>();
  const seen: number[] = [];
  let logins = 0, staleReads = 0;
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path.endsWith('/login/apikey')) {
      seen.push(keys.indexOf((await req.json() as { apiKey: string }).apiKey));
      return Response.json({ accessToken: 'session-' + ++logins });
    }
    if (path.endsWith('/bindings')) {
      if (req.headers.get('authorization') === 'Bearer session-1') {
        if (++staleReads === 2) rejected.resolve();
        await rejected.promise;
        return Response.json({}, { status: 401 });
      }
      return Response.json([]);
    }
    seen.push(keys.indexOf(req.headers.get('xapi-key')!));
    if (path.endsWith('/deprecated')) return Response.json({
      code: 'DEFAULT_MAJOR_HAS_LIVE_MAJORS', liveMajors: ['v2'],
    }, { status: 409 });
    return Response.json({ ok: true });
  } });
  const env = { XAPI_API_HOST: '127.0.0.1:' + server.port, XAPI_PROFILE: 'alpha' };
  try {
    const read = () => run(['oauth', 'status', '--profile', 'beta'], env);
    const results = await Promise.all([read(), read()]);
    expect(staleReads).toBe(2);
    expect(logins).toBe(2);
    for (const result of results) expect(result.message).toContain('"xapi-to oauth bind --profile beta"');
    const failure = await reject(['provider', 'deprecate', 'svc', '1', '--profile', 'beta'], env);
    const command = failure.detail.match(/xapi-to provider default-major [^,]+/)[0];
    expect(command).toContain('--profile beta');
    await run(command.replace('<service-id>', 'svc').split(' ').slice(1), env);
    expect(seen).toEqual([1, 1, 1, 1]);
  } finally { rejected.resolve(); server.stop(true); }
}, 15000);

test('401 diagnostics and Sandbox recovery commands reuse the original selection', async () => {
  await add('alpha', keys[0]);
  await add('beta', keys[1]);
  const seen: number[] = [];
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(req) {
    seen.push(keys.indexOf(req.headers.get('xapi-key')!));
    const path = new URL(req.url).pathname;
    if (path === '/v1/sandboxes') return Response.json({ id: 'box-1' });
    if (path === '/v1/sandboxes/box-1') return Response.json({ observedState: 'FAILED' });
    return Response.json({ message: 'expired' }, { status: 401 });
  } });
  const host = '127.0.0.1:' + server.port;
  const env = { XAPI_API_HOST: host, XAPI_PROFILE: 'alpha' };
  try {
    for (const cmd of [['workers', 'list'], ['provider', 'list'], ['skill', 'spec']]) {
      const failure = await reject([...cmd, '--profile', 'beta'], env);
      expect(failure.detail).toContain('config show --profile beta');
    }
    const failure = await reject(['sandbox', 'create', '--quote-id', 'test', '--wait',
      '--host', host, '--profile', 'beta', '--wait-timeout', '1s'], env);
    const { inspect, terminate } = failure.detail.recovery;
    for (const command of [inspect, terminate]) {
      expect(command).toContain('--profile beta');
      expect(command).toContain('--host http://' + host);
      await run(command.split(' ').slice(1), env);
    }
    expect(seen.length).toBeGreaterThanOrEqual(7);
    expect(new Set(seen)).toEqual(new Set([1]));
  } finally { server.stop(true); }
}, 15000);

test('a Worker build cannot implicitly select a default or legacy key', async () => {
  await run(['config', 'set', 'apiKey=-'], {}, keys[2]);
  await add('alpha', keys[0]);
  await add('beta', keys[1]);
  await run(['profile', 'default', 'alpha']);
  const env = { XAPI_WORKER_BUILD: '1' };
  await reject(['list'], env);
  await run(['profile', 'default', '--clear']);
  await reject(['list'], env);
  expect((await run(['profile', 'show', '--profile', 'beta'], env)).profile).toBe('beta');
});
