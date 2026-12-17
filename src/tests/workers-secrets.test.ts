import {describe,expect,it} from 'bun:test';
import {parseWorkerSecretEnv,WORKERS_HELP} from '../commands/workers.ts';
import {
  applyWorkerSecretsWithPlan,
  buildWorkerSecretsPlan,
  CLOUDFLARE_BULK_SECRETS_SOFT_LIMIT,
  formatWorkerSecretsPlan,
  type WorkerSecretsApplyPlan,
} from '../workers-secrets-plan.ts';

describe('Workers secret input',()=>{
  it('parses local env content in memory without expanding or printing values',()=>{
    expect(parseWorkerSecretEnv("MODEL_KEY='private-value'\n# ignored\nOTHER=literal-$MODEL_KEY\n")).toEqual({MODEL_KEY:'private-value',OTHER:'literal-$MODEL_KEY'});
  });

  it('documents environment, stdin, batch apply and provider status workflows',()=>{
    expect(WORKERS_HELP).toContain('--from-env VARIABLE | --stdin | --env-file .env');
    expect(WORKERS_HELP).toContain('secrets apply');
    expect(WORKERS_HELP).toContain('secrets status');
    expect(WORKERS_HELP).not.toContain('--value VALUE');
  });
});


it('env-file input preserves provider names without prototype mutation',()=>{
  const values=parseWorkerSecretEnv('_nativeToken=synthetic\nnative-token=synthetic\n原生Token=synthetic\n'+'Native'+'X'.repeat(75)+'=synthetic\n__proto__=synthetic');
  expect(Object.keys(values)).toHaveLength(5);
  expect(values['__proto__']).toBe('synthetic');
  expect(Object.getPrototypeOf(values)).toBeNull();
});

describe('Workers secrets apply plan and confirmation gates', () => {
  const clientOptions = { apiHost: 'api.test.xapi.to', apiKey: 'test-key' };

  it('classifies ADD/UPDATE/DELETE/NOOP without ever leaking plaintext secret values', () => {
    const plan = buildWorkerSecretsPlan({
      workerId: 'worker-1',
      environment: 'production',
      existingNames: new Set(['EXISTING_KEY', 'OLD_KEY']),
      setNames: ['NEW_KEY', 'EXISTING_KEY'],
      deleteNames: ['OLD_KEY', 'MISSING_KEY'],
    });
    expect(plan.add).toEqual(['NEW_KEY']);
    expect(plan.update).toEqual(['EXISTING_KEY']);
    expect(plan.delete).toEqual(['OLD_KEY']);
    expect(plan.noopDelete).toEqual(['MISSING_KEY']);
    expect(plan.summary).toEqual({
      add: 1,
      update: 1,
      delete: 1,
      noopDelete: 1,
      totalMutations: 4,
    });
    const formatted = formatWorkerSecretsPlan(plan);
    expect(formatted).toContain('+ ADD    NEW_KEY');
    expect(formatted).toContain('~ UPDATE EXISTING_KEY');
    expect(formatted).toContain('- DELETE OLD_KEY');
    expect(formatted).toContain('. NOOP   MISSING_KEY');
  });

  it('warns upfront when a batch exceeds Cloudflare 100-mutation bulk soft limit without blocking 100', () => {
    const atLimit = buildWorkerSecretsPlan({
      workerId: 'worker-1',
      environment: 'preview',
      existingNames: new Set(),
      setNames: Array.from({ length: CLOUDFLARE_BULK_SECRETS_SOFT_LIMIT }, (_, i) => `K_${i}`),
      deleteNames: [],
    });
    expect(atLimit.warnings).toEqual([]);

    const overLimit = buildWorkerSecretsPlan({
      workerId: 'worker-1',
      environment: 'preview',
      existingNames: new Set(),
      setNames: Array.from({ length: CLOUDFLARE_BULK_SECRETS_SOFT_LIMIT + 1 }, (_, i) => `K_${i}`),
      deleteNames: [],
    });
    expect(overLimit.warnings.some((w) => w.includes('101') && w.includes('100'))).toBe(true);
    expect(formatWorkerSecretsPlan(overLimit)).toContain('WARNING:');
  });

  it('supports --dry-run, rejects declined/non-interactive without --yes, and applies with --yes without leaking values', async () => {
    const secretVal = 'super-secret-value-never-print-me';
    let applyCalls = 0;
    const plans: WorkerSecretsApplyPlan[] = [];
    const client = {
      listWorkerSecrets: async () => [{ bindingName: 'EXISTING_KEY' }, { bindingName: 'OLD_KEY' }],
      applyWorkerSecrets: async (_opts: any, _id: string, _env: string, mutations: any[]) => {
        applyCalls++;
        return { applied: mutations.length };
      },
    };

    const dry = await applyWorkerSecretsWithPlan({
      workerId: 'worker-1',
      environment: 'preview',
      values: { NEW_KEY: secretVal, EXISTING_KEY: secretVal },
      deletes: ['OLD_KEY'],
      clientOptions,
      client,
      dryRun: true,
    });
    expect(dry).toMatchObject({ dryRun: true, applied: false });
    expect(JSON.stringify(dry)).not.toContain(secretVal);
    expect(applyCalls).toBe(0);

    // Declined confirmation -> 0 writes
    await expect(
      applyWorkerSecretsWithPlan({
        workerId: 'worker-1',
        environment: 'preview',
        values: { NEW_KEY: secretVal },
        deletes: [],
        clientOptions,
        client,
        onPlan: (p) => plans.push(p),
        confirm: async () => false,
      }),
    ).rejects.toThrow(/cancelled/);
    expect(applyCalls).toBe(0);
    expect(plans).toHaveLength(1);
    expect(JSON.stringify(plans)).not.toContain(secretVal);

    // Non-interactive without --yes -> rejected with 0 writes
    await expect(
      applyWorkerSecretsWithPlan({
        workerId: 'worker-1',
        environment: 'production',
        values: { NEW_KEY: secretVal },
        deletes: ['OLD_KEY'],
        clientOptions,
        client,
        nonInteractive: true,
      }),
    ).rejects.toThrow(/without --yes/);
    expect(applyCalls).toBe(0);

    // Explicit --yes (even with --non-interactive) applies cleanly
    const applied = await applyWorkerSecretsWithPlan({
      workerId: 'worker-1',
      environment: 'production',
      values: { NEW_KEY: secretVal },
      deletes: ['OLD_KEY'],
      clientOptions,
      client,
      yes: true,
      nonInteractive: true,
      onPlan: (p) => plans.push(p),
    });
    expect(applied).toEqual({ applied: 2 });
    expect(applyCalls).toBe(1);
  });
});
