import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL('../index.ts', import.meta.url));
const apiKey = 'xapi_scope_fixture_only';
const privateBody = `sensitive response data for ${apiKey}`;
const workerId = '22222222-2222-4222-8222-222222222222';

async function runCommand(args: string[], respond: (request: Request) => Response | Promise<Response>) {
  const cwd = await mkdtemp(join(tmpdir(), 'xapi-scope-command-'));
  const requests: string[] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      expect(request.headers.get('xapi-key')).toBe(apiKey);
      requests.push(`${request.method} ${new URL(request.url).pathname}`);
      return respond(request);
    },
  });
  try {
    const child = Bun.spawn([process.execPath, entry, ...args, '--format', 'json'], {
      cwd,
      env: {
        PATH: process.env.PATH, HOME: cwd, XAPI_KEY: apiKey,
        XAPI_API_HOST: `127.0.0.1:${server.port}`, XAPI_ACTION_HOST: `127.0.0.1:${server.port}`,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(stderr).not.toContain(apiKey);
    expect(stderr).not.toContain('sensitive response data');
    return { exitCode, stdout, stderr, requests };
  } finally {
    server.stop(true);
    await rm(cwd, { recursive: true, force: true });
  }
}

const scopeDenied = (requiredPermission: string) => Response.json({
  code: 'API_KEY_SCOPE_MISSING',
  requiredPermission,
  message: privateBody,
  grantedBy: [privateBody],
}, { status: 403 });

const transfer = ['earnings', 'transfer', '1'];
const call = ['call', 'svc.op', '--input', '{}'];

for (const args of [
  [...transfer, '--idempotency-key', 'retry-1', '--agent', 'child-a'],
  [...transfer, '--idempotency-key', 'retry-1', '--preview'],
  [...call, '--agent-id=child-a'],
  ['topup', '--subaccount-id', 'child-a'],
  ['provider', 'list', '--accountId', 'child-a'],
  [...call, '--preview=typo'],
  [...call, '--preview=', '--code', 'curl'],
  [...call, '--preview', '--preview=false'],
  [...transfer, '--idempotency-key'],
  [...transfer, '--idempotencyKey=   '],
  [...transfer, '--idempotency-key=one', '--idempotencyKey=two'],
]) {
  test(`rejects ${args.join(' ')} before sending a request`, async () => {
    const result = await runCommand(args, () => Response.json({ success: true }));
    expect(result.requests).toEqual([]);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe('');
    expect(JSON.parse(result.stderr).error).toMatch(/account|preview|idempotency/i);
    expect(result.stderr).not.toContain('child-a');
  });
}

test('preserves an explicitly supplied idempotency key even when it looks like a boolean', async () => {
  const result = await runCommand([...transfer, '--idempotency-key=true'], async request =>
    Response.json(await request.json()));
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({ amount: 1, idempotencyKey: 'true' });
});

const cases = [
  { args: ['provider', 'submit', 'svc', '--revision', 'rev'], permission: 'service:publish',
    path: '/services/svc/revisions/rev/submit', hint: 'Submit API services for review' },
  { args: ['provider', 'list'], permission: 'service:read',
    path: '/api-services/agent/services', hint: 'enable service:read' },
  { args: ['workers', 'inspect', workerId, '--env', 'preview'], permission: 'workers:read',
    path: `/workers/${workerId}`, hint: 'enable workers:read' },
  { args: ['skill', 'submit', '--github', 'https://github.com/example/skill'], permission: 'skill:submit',
    path: '/submissions/github', hint: 'enable skill:submit' },
  { args: ['earnings', 'transfer', '1', '--idempotency-key', 'test-operation'], permission: 'earnings:transfer',
    path: '/earnings/transfer', hint: 'enable earnings:transfer' },
];

for (const { args, permission, path, hint } of cases) {
  test(`${args.slice(0, 2).join(' ')} reports the permission supplied by the server`, async () => {
    const result = await runCommand(args, () => scopeDenied(permission));
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.requests).toHaveLength(1);
    expect(result.requests[0]).toEndWith(path);
    expect(JSON.parse(result.stderr)).toMatchObject({
      code: 'API_KEY_SCOPE_MISSING',
      requiredPermission: permission,
      detail: expect.stringContaining(hint),
    });
  });
}

test('Worker data export explains both ways to grant export while retaining partial export details', async () => {
  const result = await runCommand([
    'workers', 'd1', 'export', workerId, '--env', 'preview', '--binding', 'DB', '--output', 'backup.sql',
  ], request => new URL(request.url).pathname.endsWith('/resources')
    ? Response.json([{ id: 'r', type: 'D1_DATABASE', bindingName: 'DB', status: 'ACTIVE' }])
    : scopeDenied('workers:data:read'));

  expect(result.exitCode).toBe(1);
  expect(result.requests).toHaveLength(2);
  expect(JSON.parse(result.stderr)).toMatchObject({
    code: 'API_KEY_SCOPE_MISSING',
    requiredPermission: 'workers:data:read',
    detail: {
      httpStatus: 403,
      hint: expect.stringContaining('enable Manage Worker (workers:write), or Export Worker data (workers:data:read) for a read-only backup key'),
    },
  });
});

test('generic 403 does not infer a missing scope from the route or message', async () => {
  const result = await runCommand(['provider', 'submit', 'svc', '--revision', 'rev'], () =>
    Response.json({ message: `${privateBody} service:publish` }, { status: 403 }));
  expect(result.exitCode).toBe(1);
  expect(JSON.parse(result.stderr)).toEqual({
    error: 'provider submit failed',
    detail: expect.stringContaining('resource ownership and scope'),
  });
  expect(result.stderr).not.toContain('service:publish');
});

test('unknown permission values in a structured error are omitted from output', async () => {
  const result = await runCommand(['earnings', 'summary'], () => scopeDenied(`secret:${apiKey}`));
  expect(result.exitCode).toBe(1);
  expect(JSON.parse(result.stderr)).toEqual({
    error: 'earnings request failed',
    code: 'API_KEY_SCOPE_MISSING',
    detail: expect.stringContaining('Check the active API key permissions'),
  });
});

test('Worker lookup distinguishes IP denial, invalid key, and an inaccessible resource', async () => {
  const args = ['workers', 'get', workerId];
  const ip = await runCommand(args, () =>
    Response.json({ code: 'API_KEY_IP_NOT_ALLOWED', message: privateBody }, { status: 403 }));
  const unauthorized = await runCommand(args, () => new Response(privateBody, { status: 401 }));
  const hidden = await runCommand(args, () => new Response(privateBody, { status: 404 }));
  expect([ip.exitCode, unauthorized.exitCode, hidden.exitCode]).toEqual([1, 1, 1]);
  expect(JSON.parse(ip.stderr)).toMatchObject({
    code: 'API_KEY_IP_NOT_ALLOWED',
    detail: expect.stringContaining('IP allowlist'),
  });
  expect(JSON.parse(unauthorized.stderr).detail).toContain('valid or expired');
  expect(JSON.parse(hidden.stderr).detail).toContain('not found or the active API key cannot access it');
});

test('the same Worker list command still returns its JSON data on success', async () => {
  const workers = [{ id: workerId, slug: 'fixture' }];
  const result = await runCommand(['workers', 'list'], () => Response.json(workers));
  expect(result.exitCode).toBe(0);
  expect(result.stderr).toBe('');
  expect(JSON.parse(result.stdout)).toEqual(workers);
});
