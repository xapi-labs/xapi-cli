import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HttpError } from '../client.ts';
import * as config from '../config.ts';
import * as format from '../format.ts';
import * as sandboxClient from '../sandbox-client.ts';
import {
  SANDBOX_HELP,
  commandFrom,
  requirementsFromFlags,
  sandboxAudit,
  sandboxCreate,
  sandboxExec,
  sandboxExtension,
  sandboxFile,
  sandboxHistory,
  sandboxLogs,
  sandboxOptions,
  sandboxResultExitCode,
  sandboxRun,
  sandboxSnapshot,
  sandboxTableRows,
  sandboxWait,
  shellQuoteToken,
} from '../commands/sandbox.ts';

describe('sandbox commands', () => {
  let cfgSpy: ReturnType<typeof spyOn>;
  let outputSpy: ReturnType<typeof spyOn>;
  let errSpy: ReturnType<typeof spyOn>;
  const spies: Array<ReturnType<typeof spyOn>> = [];

  beforeEach(() => {
    cfgSpy = spyOn(config, 'getConfig').mockReturnValue({
      actionHost: 'action.xapi.to',
      sandboxHost: 'sandbox.test.xapi.to',
      apiKey: 'sk-test',
    });
    outputSpy = spyOn(format, 'output').mockImplementation(() => {});
    errSpy = spyOn(format, 'err').mockImplementation((() => { throw new Error('err called'); }) as any);
  });

  afterEach(() => {
    cfgSpy.mockRestore();
    outputSpy.mockRestore();
    errSpy.mockRestore();
    while (spies.length) spies.pop()!.mockRestore();
  });

  it('advertises only shipped providers in the top-level help', () => {
    for (const provider of [
      'daytona', 'cf-edge', 'e2b', 'runpod', 'modal', 'vc-sandbox',
    ]) {
      expect(SANDBOX_HELP).toContain(provider);
    }
    for (const unshipped of ['fly', 'blaxel', 'cubesandbox']) {
      expect(SANDBOX_HELP).not.toContain(unshipped);
    }
    expect(SANDBOX_HELP).toContain('snapshot <id>');
  });

  it('maps resource and provider flags to safe client options and requirements', () => {
    expect(sandboxOptions({ provider: 'cf-edge' })).toEqual({
      sandboxHost: 'sandbox.test.xapi.to', apiKey: 'sk-test', provider: 'cf-edge',
    });
    expect(requirementsFromFlags({
      capabilities: 'exec, files', cpu: '2', memory: '4', 'gpu-count': '1', 'gpu-model': 'L4', regions: 'us,eu',
      'min-runtime': '24h',
    })).toEqual({
      capabilities: ['exec', 'files'],
      cpu: { min: 2 },
      memoryGiB: { min: 4 },
      gpu: { count: 1, model: 'L4' },
      regions: ['us', 'eu'],
      minContinuousRuntimeSeconds: 86400,
    });
    expect(requirementsFromFlags({
      requirements: '{"capabilities":["exec","files"],"cpu":{"min":4}}',
    }, ['exec'])).toEqual({ capabilities: ['exec', 'files'], cpu: { min: 4 } });
  });

  it('rejects a GPU model without a GPU count before quoting', () => {
    expect(() => requirementsFromFlags({ 'gpu-model': 'L4' })).toThrow('err called');
    expect(errSpy).toHaveBeenCalledWith('--gpu-model requires --gpu-count (or requirements.gpu.count)');
  });

  it('keeps the selected profile, gateway and provider when creation returns no ID', async () => {
    const profileSpy = spyOn(config, 'selectedProfileName').mockReturnValue('beta');
    const createSpy = spyOn(sandboxClient, 'sandboxCreate').mockRejectedValue(new Error('timeout'));
    spies.push(profileSpy, createSpy);
    await expect(sandboxCreate([], { provider: 'daytona', 'quote-id': 'q' })).rejects.toThrow('err called');
    expect(errSpy.mock.calls[0]?.[1]?.recovery?.reconcile).toBe(
      'xapi-to sandbox history --state ACTIVE --page-size 100 --profile beta --host https://sandbox.test.xapi.to --provider daytona',
    );
  });

  it('create sends requirements and price ceiling, so the gateway can fail over', async () => {
    const quoteSpy = spyOn(sandboxClient, 'sandboxQuote').mockResolvedValue({ quoteId: 'must-not-quote' });
    const createSpy = spyOn(sandboxClient, 'sandboxCreate').mockResolvedValue({
      id: 'box-capped', observedState: 'PROVISIONING',
    });
    spies.push(quoteSpy, createSpy);
    await sandboxCreate([], { 'max-hourly-usd': '0.10', capabilities: 'exec,files' });
    expect(quoteSpy).not.toHaveBeenCalled();
    expect(createSpy).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        selection: {
          requirements: { capabilities: ['exec', 'files'] },
          maxEstimatedHourlyUsd: '0.10000000',
        },
      }),
    );
  });

  it('rejects a price ceiling that would be ignored by an exact offering selection', async () => {
    const createSpy = spyOn(sandboxClient, 'sandboxCreate').mockResolvedValue({
      id: 'must-not-create', observedState: 'PROVISIONING',
    });
    spies.push(createSpy);
    await expect(sandboxCreate([], {
      'offering-id': 'offering-1', 'max-hourly-usd': '0.10',
    })).rejects.toThrow('err called');
    expect(createSpy).not.toHaveBeenCalled();
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('cannot be combined with --offering-id'));
  });

  it('returns recovery data when create succeeds but --wait fails', async () => {
    const createSpy = spyOn(sandboxClient, 'sandboxCreate').mockResolvedValue({
      id: 'box-recover', observedState: 'PROVISIONING',
    });
    const waitSpy = spyOn(sandboxClient, 'sandboxWait').mockRejectedValue(new Error('wait timed out'));
    const getSpy = spyOn(sandboxClient, 'sandboxGet').mockResolvedValue({
      id: 'box-recover', observedState: 'RUNNING',
    });
    spies.push(createSpy, waitSpy, getSpy);
    await expect(sandboxCreate([], {
      wait: 'true', 'idempotency-key': 'stable-create-key',
    })).rejects.toThrow('err called');
    expect(errSpy).toHaveBeenCalledWith('sandbox create failed', expect.objectContaining({
      instanceId: 'box-recover',
      observedState: 'RUNNING',
      clientIdempotencyKey: 'stable-create-key',
      recovery: expect.objectContaining({
        inspect: 'xapi-to sandbox get box-recover --host https://sandbox.test.xapi.to',
        terminate: 'xapi-to sandbox terminate box-recover --host https://sandbox.test.xapi.to',
      }),
    }));
  });

  it('rejects unknown Sandbox flags before making a request', async () => {
    const quoteSpy = spyOn(sandboxClient, 'sandboxQuote').mockResolvedValue({ quoteId: 'must-not-quote' });
    spies.push(quoteSpy);
    await expect(sandboxCreate([], { 'max-hourly-usd-value': '0.10' })).rejects.toThrow('err called');
    expect(quoteSpy).not.toHaveBeenCalled();
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining('--max-hourly-usd-value'),
      expect.objectContaining({ hint: 'run xapi-to sandbox create --help' }),
    );
  });

  it('rejects ambiguous values for boolean safety flags', async () => {
    const createSpy = spyOn(sandboxClient, 'sandboxCreate').mockResolvedValue({
      id: 'must-not-create', observedState: 'PROVISIONING',
    });
    spies.push(createSpy);
    await expect(sandboxCreate([], { wait: 'maybe' })).rejects.toThrow('err called');
    expect(createSpy).not.toHaveBeenCalled();
    expect(errSpy).toHaveBeenCalledWith('--wait must be a boolean flag or --wait=true|false');
  });

  it('does not force exec onto a managed RunPod GPU create', async () => {
    const createSpy = spyOn(sandboxClient, 'sandboxCreate').mockResolvedValue({
      id: 'gpu-1', observedState: 'PROVISIONING',
    });
    spies.push(createSpy);
    await sandboxCreate([], { provider: 'runpod', 'gpu-count': '1', 'max-hourly-usd': '1.00' });
    expect(createSpy).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({
      selection: { requirements: { gpu: { count: 1 } }, maxEstimatedHourlyUsd: '1.00000000' },
    }));
  });

  it('supports positional command shorthand for exec', async () => {
    const execSpy = spyOn(sandboxClient, 'sandboxExec').mockResolvedValue({ exitCode: 0, stdout: 'ok' });
    spies.push(execSpy);
    await sandboxExec(['box-1', 'npm', 'test'], {});
    expect(execSpy).toHaveBeenCalledWith(
      expect.objectContaining({ sandboxHost: 'sandbox.test.xapi.to' }),
      'box-1',
      { command: 'npm test', timeoutSeconds: 60 },
    );
  });

  it('POSIX single-quotes multi-token positional commands while keeping --command and single-token scripts verbatim', async () => {
    expect(shellQuoteToken('python3')).toBe('python3');
    expect(shellQuoteToken('print(6 * 7)')).toBe("'print(6 * 7)'");
    expect(shellQuoteToken("it's ok")).toBe("'it'\\''s ok'");
    expect(shellQuoteToken('')).toBe("''");

    expect(commandFrom(['python3', '-c', 'print(6 * 7)'], {}, 'usage'))
      .toBe("python3 -c 'print(6 * 7)'");
    expect(commandFrom(['echo', 'hello world', "a'b", ''], {}, 'usage'))
      .toBe("echo 'hello world' 'a'\\''b' ''");
    expect(commandFrom(['echo a && echo b'], {}, 'usage'))
      .toBe('echo a && echo b');
    expect(commandFrom(['ignored'], { command: 'echo "raw" && pwd' }, 'usage'))
      .toBe('echo "raw" && pwd');

    const execSpy = spyOn(sandboxClient, 'sandboxExec').mockResolvedValue({ exitCode: 0, stdout: '42\n' });
    spies.push(execSpy);
    await sandboxExec(['box-1', 'python3', '-c', 'print(6 * 7)'], {});
    expect(execSpy).toHaveBeenCalledWith(
      expect.any(Object),
      'box-1',
      { command: "python3 -c 'print(6 * 7)'", timeoutSeconds: 60 },
    );

    await sandboxExec(['box-1', 'echo a && echo b'], {});
    expect(execSpy).toHaveBeenLastCalledWith(
      expect.any(Object),
      'box-1',
      { command: 'echo a && echo b', timeoutSeconds: 60 },
    );
  });

  it('forwards cwd and explicit background execution', async () => {
    const execSpy = spyOn(sandboxClient, 'sandboxExec').mockResolvedValue({
      exitCode: 0,
      background: { commandId: 'cmd_000000000001' },
    });
    spies.push(execSpy);
    await sandboxExec(['box-1'], {
      command: 'python3 -m http.server 25319 --bind 0.0.0.0',
      cwd: '/workspace',
      env: '{"PORT":25319}',
      background: 'true',
    });
    expect(execSpy).toHaveBeenCalledWith(
      expect.any(Object),
      'box-1',
      {
        command: 'python3 -m http.server 25319 --bind 0.0.0.0',
        // no implicit 60s limit: that would kill a background server
        cwd: '/workspace',
        env: { PORT: '25319' },
        background: true,
      },
    );
  });

  it('rejects an invalid environment variable name before running anything', async () => {
    const execSpy = spyOn(sandboxClient, 'sandboxExec').mockResolvedValue({ exitCode: 0 });
    spies.push(execSpy);
    await expect(sandboxExec(['box-1'], { command: 'true', env: '{"A B":"1"}' })).rejects.toThrow('err called');
    expect(execSpy).not.toHaveBeenCalled();
  });

  it('logs --wait polls until the background command ends and mirrors its exit code', async () => {
    const base = { commandId: 'cmd_000000000001', startedAt: null, stdout: 'x', stderr: '' };
    const commandSpy = spyOn(sandboxClient, 'sandboxCommand')
      .mockResolvedValueOnce({ ...base, status: 'RUNNING', exitCode: null })
      .mockResolvedValueOnce({ ...base, status: 'EXITED', exitCode: 3 });
    spies.push(commandSpy);
    const before = process.exitCode;
    try {
      await sandboxLogs(['box-1', 'cmd_000000000001'], { wait: 'true', interval: '1ms' });
      expect(commandSpy).toHaveBeenCalledTimes(2);
      expect(process.exitCode).toBe(3);
    } finally { process.exitCode = before ?? 0; }
  });

  it('invokes provider extensions with parsed JSON and an idempotency key', async () => {
    const extensionSpy = spyOn(sandboxClient, 'sandboxExtension').mockResolvedValue({
      result: { connectionReady: true },
    });
    spies.push(extensionSpy);
    await sandboxExtension(['box-1', 'runpod.connection_info'], {
      provider: 'runpod', input: '{"includePorts":true}', 'idempotency-key': 'extension-key-1',
    });
    expect(extensionSpy).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'runpod' }),
      'box-1',
      'runpod.connection_info',
      { input: { includePorts: true }, idempotencyKey: 'extension-key-1' },
    );
  });

  it('lists extensions without an ID and never invokes one', async () => {
    const listSpy = spyOn(sandboxClient, 'sandboxExtensions').mockResolvedValue({ extensions: [] });
    const extensionSpy = spyOn(sandboxClient, 'sandboxExtension').mockResolvedValue({});
    spies.push(listSpy, extensionSpy);
    await sandboxExtension(['box-1'], {});
    expect(listSpy).toHaveBeenCalledWith(expect.any(Object), 'box-1');
    expect(extensionSpy).not.toHaveBeenCalled();
  });

  it('downloads binary files using base64 without UTF-8 corruption', async () => {
    const readSpy = spyOn(sandboxClient, 'sandboxFileRead').mockResolvedValue({
      path: 'artifact.bin', content: 'AP+A', encoding: 'base64',
    });
    spies.push(readSpy);
    const directory = await mkdtemp(join(tmpdir(), 'xapi-cli-file-'));
    const target = join(directory, 'artifact.bin');
    try {
      await sandboxFile(['read', 'box-1', 'artifact.bin'], { output: target });
      expect(readSpy).toHaveBeenCalledWith(expect.any(Object), 'box-1', 'artifact.bin', 'base64');
      expect([...await readFile(target)]).toEqual([0, 255, 128]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('queries the dedicated history endpoint with normalized filters', async () => {
    const historySpy = spyOn(sandboxClient, 'sandboxHistory').mockResolvedValue({ items: [] });
    spies.push(historySpy);
    await sandboxHistory([], { state: 'history', search: 'agent run', page: '2', 'page-size': '25' });
    expect(historySpy).toHaveBeenCalledWith(expect.any(Object), {
      state: 'HISTORY', search: 'agent run', page: 2, pageSize: 25,
    });
  });

  it('normalizes and validates wait states before polling', async () => {
    const waitSpy = spyOn(sandboxClient, 'sandboxWait').mockResolvedValue({
      id: 'box-1', observedState: 'RUNNING',
    });
    spies.push(waitSpy);
    await sandboxWait(['box-1'], { state: 'running,failed' });
    expect(waitSpy).toHaveBeenCalledWith(
      expect.any(Object), 'box-1', ['RUNNING', 'FAILED'], 300_000, 2_000,
    );
  });

  it('enforces the audit page-size contract', async () => {
    const auditSpy = spyOn(sandboxClient, 'sandboxAudit').mockResolvedValue({ items: [] });
    spies.push(auditSpy);
    await expect(sandboxAudit(['box-1'], { 'page-size': '101' })).rejects.toThrow('err called');
    expect(auditSpy).not.toHaveBeenCalled();
  });

  it('projects offerings into a sorted Sandbox-specific table with provider and snapshot columns', () => {
    expect(sandboxTableRows('offerings', [
      {
        id: 'offering-gpu',
        name: 'RunPod RTX 4090',
        provider: { name: 'RunPod' },
        resources: { cpu: 8, memoryGiB: 32, volumeGiB: 50, gpu: [{ count: 1, model: 'RTX 4090' }] },
        capabilities: { exec: true, backgroundExec: true, files: true, ports: true, publicPorts: true, snapshot: false },
        lifecycle: { suspension: { supported: true } },
        billing: { estimatedHourlyUsdByState: { RUNNING: '0.85100004' } },
      },
      {
        id: 'offering-unpriced',
        name: 'Custom',
        capabilities: { exec: true },
        lifecycle: { suspension: { supported: false } },
      },
      {
        id: 'offering-1',
        name: 'Daytona Small',
        provider: { name: 'Daytona' },
        resources: { cpu: 1, memoryGiB: 1, volumeGiB: 3 },
        capabilities: {
          exec: true, backgroundExec: true, files: true, ports: true, snapshot: true,
          extensionIds: ['daytona.configure_idle'],
        },
        lifecycle: { suspension: { supported: true } },
        billing: { estimatedHourlyUsdByState: { RUNNING: '0.07693488' } },
      },
    ])).toEqual([
      {
        id: 'offering-1',
        name: 'Daytona Small',
        provider: 'Daytona',
        cpu: 1,
        memoryGiB: 1,
        volumeGiB: 3,
        gpu: '',
        exec: 'yes',
        background: 'yes',
        files: 'yes',
        ports: 'yes',
        snapshot: 'yes',
        suspend: 'yes',
        hourlyUsd: '0.07693488',
        extensions: 'daytona.configure_idle',
      },
      {
        id: 'offering-gpu',
        name: 'RunPod RTX 4090',
        provider: 'RunPod',
        cpu: 8,
        memoryGiB: 32,
        volumeGiB: 50,
        gpu: '1x RTX 4090',
        exec: 'yes',
        background: 'yes',
        files: 'yes',
        ports: 'public',
        snapshot: 'no',
        suspend: 'yes',
        hourlyUsd: '0.85100004',
        extensions: '',
      },
      {
        id: 'offering-unpriced',
        name: 'Custom',
        provider: '',
        cpu: undefined,
        memoryGiB: undefined,
        volumeGiB: undefined,
        gpu: '',
        exec: 'yes',
        background: '',
        files: '',
        ports: '',
        snapshot: '',
        suspend: 'no',
        hourlyUsd: undefined,
        extensions: '',
      },
    ]);
  });

  it('shows the backend termination reason in instance and run table output', () => {
    for (const view of ['instances', 'detail', 'run'] as const) {
      expect(sandboxTableRows(view, { id: 'box-1', instanceId: 'box-1', observedState: 'TERMINATED',
        finalState: 'TERMINATED', terminationReason: 'MAX_TOTAL_USD_EXCEEDED' })[0]).toMatchObject({
        terminationReason: 'MAX_TOTAL_USD_EXCEEDED',
      });
    }
    expect(sandboxTableRows('detail', { id: 'legacy', observedState: 'TERMINATED' })[0]?.terminationReason).toBeUndefined();
  });

  function mockSuccessfulRun() {
    const quoteSpy = spyOn(sandboxClient, 'sandboxQuote').mockResolvedValue({
      quoteId: 'quote-1', offering: { name: 'Cloudflare Sandbox' },
    });
    const createSpy = spyOn(sandboxClient, 'sandboxCreate').mockResolvedValue({
      id: 'box-1', observedState: 'PROVISIONING',
    });
    const waitSpy = spyOn(sandboxClient, 'sandboxWait')
      .mockResolvedValueOnce({ id: 'box-1', observedState: 'RUNNING' })
      .mockResolvedValueOnce({ id: 'box-1', observedState: 'TERMINATED', totalCost: '0.001' });
    const execSpy = spyOn(sandboxClient, 'sandboxExec').mockResolvedValue({ exitCode: 0, stdout: '42\n' });
    const getSpy = spyOn(sandboxClient, 'sandboxGet')
      .mockResolvedValueOnce({ id: 'box-1', observedState: 'RUNNING' })
      .mockResolvedValueOnce({
        id: 'box-1', observedState: 'TERMINATED', totalCost: '0.001', offering: { name: 'Cloudflare Sandbox' },
      });
    const stateSpy = spyOn(sandboxClient, 'sandboxStateAction').mockResolvedValue({ status: 'RUNNING' });
    spies.push(quoteSpy, createSpy, waitSpy, execSpy, getSpy, stateSpy);
    return { quoteSpy, createSpy, waitSpy, execSpy, getSpy, stateSpy };
  }

  it('run creates from requirements, waits, executes, and always terminates', async () => {
    const mocked = mockSuccessfulRun();
    await sandboxRun([], {
      command: 'python3 -c "print(42)"', provider: 'cf-edge',
      metadata: '{"e2eRun":"run-42","client":"must-not-override"}',
    });
    expect(mocked.quoteSpy).not.toHaveBeenCalled();
    expect(mocked.createSpy).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'cf-edge' }),
      expect.objectContaining({
        selection: { requirements: { capabilities: ['exec'] }, maxEstimatedHourlyUsd: '0.20000000' },
      }),
    );
    expect(mocked.execSpy).toHaveBeenCalledWith(
      expect.any(Object),
      'box-1',
      expect.objectContaining({ command: 'python3 -c "print(42)"' }),
      expect.any(Object),
    );
    expect(mocked.stateSpy).toHaveBeenCalledWith(
      expect.any(Object), 'box-1', 'terminate', expect.objectContaining({ idempotencyKey: expect.any(String) }),
    );
    expect(mocked.createSpy).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        metadata: { e2eRun: 'run-42', client: 'xapi-cli', command: 'sandbox run' },
      }),
    );
    expect(outputSpy).toHaveBeenCalledWith(expect.objectContaining({
      instanceId: 'box-1', finalState: 'TERMINATED', totalCost: '0.001',
      result: { exitCode: 0, stdout: '42\n' },
      // the offering's name only, and the server-side lifetime it ran under
      offering: 'Cloudflare Sandbox',
      limits: { maxLifetimeSeconds: 2 * (300 + 60) + 600 },
    }), undefined);
    expect(mocked.createSpy).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        policy: { resumeOnAccess: false, maxLifetimeSeconds: 1320 },
      }),
    );
  });

  it('run passes explicit limits and shows the full offering with --verbose', async () => {
    const mocked = mockSuccessfulRun();
    await sandboxRun([], {
      command: 'echo ok', 'max-lifetime': '10m', 'max-total-usd': '0.05', verbose: 'true',
    });
    expect(mocked.createSpy).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        policy: { resumeOnAccess: false, maxLifetimeSeconds: 600, maxTotalUsd: '0.05000000' },
      }),
    );
    expect(outputSpy).toHaveBeenCalledWith(expect.objectContaining({
      offering: { name: 'Cloudflare Sandbox' },
      limits: { maxLifetimeSeconds: 600, maxTotalUsd: '0.05000000' },
    }), undefined);
  });

  it('rejects a lifetime under a minute before any billable request', async () => {
    const mocked = mockSuccessfulRun();
    await expect(sandboxRun([], { command: 'echo ok', 'max-lifetime': '30s' })).rejects.toThrow('err called');
    expect(errSpy).toHaveBeenCalledWith('--max-lifetime must be at least 60s');
    expect(mocked.createSpy).not.toHaveBeenCalled();
  });

  it('run cleans up when command execution fails', async () => {
    const mocked = mockSuccessfulRun();
    mocked.execSpy.mockRejectedValue(new Error('command exploded'));
    await expect(sandboxRun([], { command: 'false' })).rejects.toThrow('err called');
    expect(mocked.stateSpy).toHaveBeenCalled();
    expect(errSpy).toHaveBeenCalledWith('sandbox run failed', expect.objectContaining({
      message: 'command exploded',
      instanceId: 'box-1',
      cleanup: expect.objectContaining({ state: 'TERMINATED' }),
    }));
  });

  it('reconciles cleanup through the aggregate route after a provider read 404', async () => {
    const mocked = mockSuccessfulRun();
    mocked.waitSpy.mockReset();
    mocked.waitSpy
      .mockResolvedValueOnce({ id: 'box-1', observedState: 'RUNNING' })
      .mockRejectedValueOnce(new HttpError(404, 'not found'))
      .mockResolvedValueOnce({ id: 'box-1', observedState: 'TERMINATED', totalCost: '0.001' });

    await sandboxRun([], { command: 'echo ok', provider: 'daytona' });

    expect(mocked.waitSpy).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({ provider: undefined }),
      'box-1',
      ['TERMINATED', 'FAILED'],
      expect.any(Number),
      expect.any(Number),
    );
    expect(outputSpy).toHaveBeenCalledWith(expect.objectContaining({
      instanceId: 'box-1', finalState: 'TERMINATED', totalCost: '0.001',
    }), undefined);
  });

  it('run keeps an instance only with explicit --keep', async () => {
    const quoteSpy = spyOn(sandboxClient, 'sandboxQuote').mockResolvedValue({ quoteId: 'quote-1' });
    const createSpy = spyOn(sandboxClient, 'sandboxCreate').mockResolvedValue({ id: 'box-1', observedState: 'PROVISIONING' });
    const waitSpy = spyOn(sandboxClient, 'sandboxWait').mockResolvedValue({ id: 'box-1', observedState: 'RUNNING' });
    const execSpy = spyOn(sandboxClient, 'sandboxExec').mockResolvedValue({ exitCode: 0 });
    const getSpy = spyOn(sandboxClient, 'sandboxGet').mockResolvedValue({ id: 'box-1', observedState: 'RUNNING', totalCost: '0.0001' });
    const stateSpy = spyOn(sandboxClient, 'sandboxStateAction').mockResolvedValue({});
    spies.push(quoteSpy, createSpy, waitSpy, execSpy, getSpy, stateSpy);
    await sandboxRun([], { command: 'echo ok', keep: 'true' });
    expect(stateSpy).not.toHaveBeenCalled();
    // a kept instance gets no server-side lifetime unless asked for
    expect(createSpy).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ policy: { resumeOnAccess: false } }),
    );
    expect(outputSpy).toHaveBeenCalledWith(expect.objectContaining({
      finalState: 'RUNNING',
      cleanup: expect.objectContaining({ kept: true }),
    }), undefined);
  });

  it('run omits the 0.20 CPU price ceiling when requesting a GPU unless --max-hourly-usd is explicit', async () => {
    const mocked = mockSuccessfulRun();
    await sandboxRun([], { 'gpu-count': '1', command: 'nvidia-smi' });
    const selectionWithoutCap = mocked.createSpy.mock.calls[0]?.[1]?.selection as Record<string, unknown>;
    expect(selectionWithoutCap).toEqual({
      requirements: { capabilities: ['exec'], gpu: { count: 1 } },
    });
    expect('maxEstimatedHourlyUsd' in selectionWithoutCap).toBe(false);

    mocked.createSpy.mockClear();
    mocked.waitSpy
      .mockResolvedValueOnce({ id: 'box-1', observedState: 'RUNNING' })
      .mockResolvedValueOnce({ id: 'box-1', observedState: 'TERMINATED', totalCost: '0.001' });
    mocked.getSpy
      .mockResolvedValueOnce({ id: 'box-1', observedState: 'RUNNING' })
      .mockResolvedValueOnce({ id: 'box-1', observedState: 'TERMINATED', totalCost: '0.001' });
    await sandboxRun([], { capabilities: 'exec,gpu', command: 'nvidia-smi' });
    expect(mocked.createSpy.mock.calls[0]?.[1]?.selection).toEqual({
      requirements: { capabilities: ['exec', 'gpu'] },
    });

    mocked.createSpy.mockClear();
    mocked.waitSpy
      .mockResolvedValueOnce({ id: 'box-1', observedState: 'RUNNING' })
      .mockResolvedValueOnce({ id: 'box-1', observedState: 'TERMINATED', totalCost: '0.001' });
    mocked.getSpy
      .mockResolvedValueOnce({ id: 'box-1', observedState: 'RUNNING' })
      .mockResolvedValueOnce({ id: 'box-1', observedState: 'TERMINATED', totalCost: '0.001' });
    await sandboxRun([], { 'gpu-count': '1', 'max-hourly-usd': '1.50', command: 'nvidia-smi' });
    expect(mocked.createSpy.mock.calls[0]?.[1]?.selection).toEqual({
      requirements: { capabilities: ['exec'], gpu: { count: 1 } },
      maxEstimatedHourlyUsd: '1.50000000',
    });
  });

  it('run resolves provider name instead of auto in JSON output', async () => {
    const mocked = mockSuccessfulRun();
    mocked.getSpy.mockReset();
    mocked.getSpy
      .mockResolvedValueOnce({ id: 'box-1', observedState: 'RUNNING' })
      .mockResolvedValueOnce({
        id: 'box-1',
        observedState: 'TERMINATED',
        totalCost: '0.001',
        offering: { name: 'Daytona Small', provider: { name: 'Daytona' } },
      });
    await sandboxRun([], { command: 'echo ok' });
    expect(outputSpy).toHaveBeenCalledWith(expect.objectContaining({
      instanceId: 'box-1',
      provider: 'Daytona',
      offering: 'Daytona Small',
    }), undefined);
  });

  it('run forwards --env, quotes positional commands, resolves provider name, and prints stdout/stderr in table mode', async () => {
    const createSpy = spyOn(sandboxClient, 'sandboxCreate').mockResolvedValue({
      id: 'box-run-1', observedState: 'PROVISIONING',
    });
    const waitSpy = spyOn(sandboxClient, 'sandboxWait')
      .mockResolvedValueOnce({
        id: 'box-run-1',
        observedState: 'RUNNING',
        offering: { name: 'Daytona Small', provider: { name: 'Daytona' } },
      })
      .mockResolvedValueOnce({
        id: 'box-run-1',
        observedState: 'TERMINATED',
        terminationReason: 'USER_REQUESTED',
        totalCost: '0.0002',
      });
    const execSpy = spyOn(sandboxClient, 'sandboxExec').mockResolvedValue({
      exitCode: 0, stdout: '42\n', stderr: 'warn line',
    });
    const getSpy = spyOn(sandboxClient, 'sandboxGet')
      .mockResolvedValueOnce({ id: 'box-run-1', observedState: 'RUNNING' })
      .mockResolvedValueOnce({
        id: 'box-run-1',
        observedState: 'TERMINATED',
        terminationReason: 'USER_REQUESTED',
        totalCost: '0.0002',
        offering: { name: 'Daytona Small', provider: { name: 'Daytona' } },
      });
    const stateSpy = spyOn(sandboxClient, 'sandboxStateAction').mockResolvedValue({ status: 'RUNNING' });
    const stdoutSpy = spyOn(process.stdout, 'write').mockImplementation((() => true) as any);
    spies.push(createSpy, waitSpy, execSpy, getSpy, stateSpy, stdoutSpy);

    await sandboxRun(['python3', '-c', 'print(6 * 7)'], {
      env: '{"ANSWER":42,"GREETING":"hi there"}',
      format: 'table',
    });

    expect(execSpy).toHaveBeenCalledWith(
      expect.any(Object),
      'box-run-1',
      expect.objectContaining({
        command: "python3 -c 'print(6 * 7)'",
        env: { ANSWER: '42', GREETING: 'hi there' },
      }),
      expect.any(Object),
    );
    expect(outputSpy).toHaveBeenCalledWith(
      [expect.objectContaining({
        instanceId: 'box-run-1',
        provider: 'Daytona',
        offering: 'Daytona Small',
        exitCode: 0,
      })],
      'table',
    );
    const written = stdoutSpy.mock.calls.map((call: any[]) => String(call[0])).join('');
    expect(written).toContain('\nstdout:\n42\n');
    expect(written).toContain('\nstderr:\nwarn line\n');
  });

  it('run rejects invalid --env names before creating a billable sandbox', async () => {
    const createSpy = spyOn(sandboxClient, 'sandboxCreate').mockResolvedValue({ id: 'never' });
    spies.push(createSpy);
    await expect(sandboxRun([], { command: 'true', env: '{"BAD KEY":"1"}' })).rejects.toThrow('err called');
    expect(createSpy).not.toHaveBeenCalled();
  });

  it('creates snapshots and formats both JSON and table outputs', async () => {
    const snapSpy = spyOn(sandboxClient, 'sandboxSnapshot').mockResolvedValue({
      id: 'op-snap-1',
      type: 'EXTENSION',
      status: 'SUCCEEDED',
      result: { snapshotId: 'snap-abc', name: 'snap-daytona-1' },
      completedAt: '2026-12-25T12:00:00.000Z',
    });
    spies.push(snapSpy);

    await sandboxSnapshot(['box-1'], { 'idempotency-key': 'snap-key-1' });
    expect(snapSpy).toHaveBeenCalledWith(
      expect.objectContaining({ sandboxHost: 'sandbox.test.xapi.to' }),
      'box-1',
      { idempotencyKey: 'snap-key-1' },
    );
    expect(outputSpy).toHaveBeenCalledWith(expect.objectContaining({
      id: 'op-snap-1',
      status: 'SUCCEEDED',
      result: { snapshotId: 'snap-abc', name: 'snap-daytona-1' },
      clientIdempotencyKey: 'snap-key-1',
    }), undefined);

    outputSpy.mockClear();
    await sandboxSnapshot(['box-1'], { 'idempotency-key': 'snap-key-2', format: 'table' });
    expect(outputSpy).toHaveBeenCalledWith([{
      operationId: 'op-snap-1',
      status: 'SUCCEEDED',
      snapshotId: 'snap-abc',
      name: 'snap-daytona-1',
      completedAt: '2026-12-25T12:00:00.000Z',
    }], 'table');
  });

  it('normalizes remote non-zero exit codes for the local process', () => {
    expect(sandboxResultExitCode({ exitCode: 0 })).toBeUndefined();
    expect(sandboxResultExitCode({ exitCode: 7 })).toBe(7);
    expect(sandboxResultExitCode({ exitCode: 999 })).toBe(255);
  });

  it('shows public/auth port access in offerings table and nested provider names in instance rows', () => {
    const rows = sandboxTableRows('offerings', [
      { id: 'e2b', name: 'E2B', capabilities: { ports: true, publicPorts: true } },
      { id: 'daytona', name: 'Daytona', capabilities: { ports: true, publicPorts: false } },
    ]);
    expect(rows.map((r) => r.ports)).toEqual(['public', 'auth']);
    expect(sandboxTableRows('instances', [{
      id: 'box-1',
      observedState: 'RUNNING',
      offering: { name: 'E2B Base', provider: { name: 'E2B Cloud Sandbox' } },
    }])[0]?.provider).toBe('E2B Cloud Sandbox');
  });

  it('refuses to overwrite on file read --output without --force and overwrites with --force', async () => {
    const { mkdtempSync, writeFileSync, readFileSync, rmSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const dir = mkdtempSync(join(tmpdir(), 'xapi-sbx-file-'));
    const target = join(dir, 'out.txt');
    writeFileSync(target, 'old');
    const readSpy = spyOn(sandboxClient, 'sandboxFileRead').mockResolvedValue({
      encoding: 'base64',
      content: Buffer.from('updated').toString('base64'),
    });
    spies.push(readSpy);
    try {
      await expect(sandboxFile(['read', 'box-1', 'out.txt'], { output: target })).rejects.toThrow('err called');
      expect(errSpy).toHaveBeenCalledWith('sandbox file read failed', expect.stringContaining('--force'));
      expect(readFileSync(target, 'utf8')).toBe('old');

      await sandboxFile(['read', 'box-1', 'out.txt'], { output: target, force: 'true' });
      expect(readFileSync(target, 'utf8')).toBe('updated');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
